"""aiohttp server: serves the Mini App and its JSON API (user + admin endpoints)."""

from __future__ import annotations

import hmac
import html
import json
import logging
import os
import time
from collections import OrderedDict, defaultdict, deque
from pathlib import Path
from urllib.parse import unquote

from aiogram import Bot
from aiogram.exceptions import TelegramAPIError, TelegramForbiddenError
from aiogram.types import BufferedInputFile
from aiohttp import web

from ..backup import LAST_BACKUP_KEY, send_backup
from ..config import Config
from ..db import Database
from .. import links
from ..delivery import send_songs
from ..handlers.user import START_MESSAGE_KEY, default_start_message, start_message_key, start_template
from ..i18n import LANGS, detect, set_lang, t
from .auth import ExpiredInitData, InvalidInitData, sign_path, validate_init_data

log = logging.getLogger(__name__)

WEBAPP_DIR = Path(__file__).resolve().parent.parent.parent / "webapp"
MAX_UPLOAD = 50 * 1024 * 1024  # Bot API upload limit
MAX_SONGS_PER_REQUEST = 200
MAX_JSON_BODY = 64 * 1024  # listener requests are tiny; only admin uploads may be large

CSP = "; ".join([
    "default-src 'self'",
    "script-src 'self' https://telegram.org",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    # Telegram Web (web.telegram.org) shows Mini Apps in an iframe; nobody else may frame us.
    "frame-ancestors https://web.telegram.org https://*.telegram.org",
])
SECURITY_HEADERS = {
    "Content-Security-Policy": CSP,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
    "Strict-Transport-Security": "max-age=31536000",  # ignored by browsers over plain HTTP
    "Cross-Origin-Opener-Policy": "same-origin",
}

CONFIG = web.AppKey("config", Config)
DB = web.AppKey("db", Database)
BOT = web.AppKey("bot", Bot)
COVER_CACHE = web.AppKey("cover_cache", OrderedDict)
LIMITER = web.AppKey("limiter", object)
USER = web.RequestKey("user", dict)
IS_ADMIN = web.RequestKey("is_admin", bool)


def _json_error(status: int, message: str) -> web.Response:
    return web.json_response({"error": message}, status=status)


class RateLimiter:
    """Sliding-window limiter kept in memory (one process, so that's enough)."""

    def __init__(self) -> None:
        self.hits: dict[tuple, deque] = defaultdict(deque)

    def allow(self, key: tuple, limit: int, window: float = 60.0) -> bool:
        now = time.monotonic()
        q = self.hits[key]
        while q and now - q[0] > window:
            q.popleft()
        if len(q) >= limit:
            return False
        q.append(now)
        if len(self.hits) > 50_000:  # drop idle keys
            for k in [k for k, v in self.hits.items() if not v or now - v[-1] > window]:
                del self.hits[k]
        return True


async def _add_security_headers(request: web.Request, response: web.StreamResponse) -> None:
    for k, v in SECURITY_HEADERS.items():
        response.headers.setdefault(k, v)
    if request.path.startswith("/api/") and not request.path.startswith("/api/cover/"):
        response.headers["Cache-Control"] = "no-store"
    elif request.path.startswith("/app/static/fonts/") and response.status < 400:  # never change under the same name
        response.headers["Cache-Control"] = "public, max-age=31536000, immutable"


@web.middleware
async def auth_middleware(request: web.Request, handler):
    path = request.path
    if not path.startswith("/api/") or path.startswith(("/api/cover/", "/api/public/")):
        return await handler(request)
    config: Config = request.app[CONFIG]
    is_admin_path = path.startswith("/api/admin/")
    if not is_admin_path and (request.content_length or 0) > MAX_JSON_BODY:
        return _json_error(413, "Request too large")
    if not is_admin_path and request.content_length is None and request.body_exists:
        return _json_error(411, "Content-Length is required")
    init_data = request.headers.get("X-Telegram-Init-Data", "")
    if not init_data and config.dev_user_id:
        user = {"id": config.dev_user_id, "first_name": "Dev"}
    else:
        try:
            user = validate_init_data(init_data, config.bot_token, config.init_data_max_age)
        except ExpiredInitData:
            return web.json_response({"error": "Your session has expired. Close the app and open it again from the bot.",
                                      "code": "expired"}, status=401)
        except InvalidInitData as e:
            log.info("Rejected Mini App request from %s: %s", request.remote, e)
            return web.json_response({"error": "Unauthorized. Open this app from the Telegram bot.",
                                      "code": "unauthorized"}, status=401)
    user_id = int(user["id"])
    limiter: RateLimiter = request.app[LIMITER]
    if not limiter.allow(("api", user_id), config.api_rate_per_minute):
        return _json_error(429, "Too many requests. Please slow down.")
    request[USER] = user
    request[IS_ADMIN] = config.is_admin(user_id)
    if is_admin_path and not request[IS_ADMIN]:
        return _json_error(403, "Admins only")
    db = request.app[DB]
    await db.touch_user(user_id, user.get("username"), user.get("first_name"),
                        user.get("last_name"), user.get("language_code"))
    set_lang(detect(user.get("language_code"), await db.get_user_lang(user_id)))
    return await handler(request)


@web.middleware
async def error_middleware(request: web.Request, handler):
    try:
        return await handler(request)
    except web.HTTPException:
        raise
    except (ValueError, KeyError, json.JSONDecodeError) as e:
        return _json_error(400, f"Bad request: {e}")


routes = web.RouteTableDef()


def _int(value, name: str, required: bool = True) -> int | None:
    if value in (None, ""):
        if required:
            raise ValueError(f"{name} is required")
        return None
    return int(value)


def _public(request: web.Request, row: dict, kind: str) -> dict:
    """Replace Telegram file ids with a signed cover URL before sending a row to the browser."""
    row = dict(row)
    file_id = row.pop("cover_file_id", None) if kind == "album" else row.pop("photo_file_id", None)
    row.pop("file_id", None)
    row.pop("file_unique_id", None)
    if file_id:
        path = f"/api/cover/{kind}/{row['id']}"
        sig = sign_path(f"{path}:{file_id}", request.app[CONFIG].bot_token)
        row["cover_url"] = f"{path}?s={sig}"
    else:
        row["cover_url"] = None
    return row


# ---- listener API ---------------------------------------------------------------

@routes.get("/api/me")
async def me(request: web.Request) -> web.Response:
    db, user = request.app[DB], request[USER]
    saved = await db.get_user_lang(int(user["id"]))
    return web.json_response({"user": user, "is_admin": request[IS_ADMIN], "bot_username": links.BOT_USERNAME,
                              "lang": detect(user.get("language_code"), saved), "lang_choice": saved or "auto"})


@routes.put("/api/me/lang")
async def set_my_lang(request: web.Request) -> web.Response:
    """Body {"lang": "en" | "ar" | "auto"}; shared with the bot's /language setting."""
    body = await request.json()
    choice = body.get("lang") if isinstance(body, dict) else None
    if choice not in (*LANGS, "auto"):
        return _json_error(400, "lang must be en, ar or auto")
    user = request[USER]
    saved = None if choice == "auto" else choice
    await request.app[DB].set_user_lang(int(user["id"]), saved)
    return web.json_response({"lang": detect(user.get("language_code"), saved), "lang_choice": choice})


@routes.get("/api/public/bot")
async def public_bot(request: web.Request) -> web.Response:
    """No login needed: lets the page link to the bot when it's opened outside Telegram."""
    return web.json_response({"bot_username": links.BOT_USERNAME})


@routes.get("/api/songs/{id}")
async def song_info(request: web.Request) -> web.Response:
    """Where a shared song lives (used to open song_<id> links in the app)."""
    song = await request.app[DB].get_song(int(request.match_info["id"]))
    if not song:
        return _json_error(404, "Song not found")
    return web.json_response({k: song[k] for k in ("id", "title", "album_id", "album_title", "artist_name")})


@routes.get("/api/artists")
async def artists(request: web.Request) -> web.Response:
    return web.json_response([_public(request, a, "artist") for a in await request.app[DB].list_artists()])


@routes.get("/api/artists/{id}")
async def artist(request: web.Request) -> web.Response:
    db = request.app[DB]
    artist_id = int(request.match_info["id"])
    a = await db.get_artist(artist_id)
    if not a:
        return _json_error(404, "Artist not found")
    albums = [_public(request, al, "album") for al in await db.list_albums(artist_id)]
    return web.json_response({**_public(request, a, "artist"), "albums": albums})


@routes.get("/api/albums/{id}")
async def album(request: web.Request) -> web.Response:
    db = request.app[DB]
    album_id = int(request.match_info["id"])
    al = await db.get_album(album_id)
    if not al:
        return _json_error(404, "Album not found")
    songs = [{k: s[k] for k in ("id", "title", "track_no", "duration")} for s in await db.list_songs(album_id)]
    return web.json_response({**_public(request, al, "album"), "songs": songs})


@routes.get("/api/search")
async def search(request: web.Request) -> web.Response:
    q = request.query.get("q", "").strip()
    if len(q) < 2:
        return web.json_response({"artists": [], "albums": [], "songs": []})
    res = await request.app[DB].search(q[:100])
    return web.json_response({
        "artists": [_public(request, a, "artist") for a in res["artists"]],
        "albums": [_public(request, a, "album") for a in res["albums"]],
        "songs": [{k: s[k] for k in ("id", "title", "album_id", "album_title", "artist_name", "track_no")}
                  for s in res["songs"]],
    })


@routes.post("/api/send")
async def send(request: web.Request) -> web.Response:
    """Send songs to the user's chat. Body: {"song_ids": [..]} or {"album_ids": [..]}."""
    db, bot = request.app[DB], request.app[BOT]
    body = await request.json()
    user_id = int(request[USER]["id"])
    if not isinstance(body, dict):
        return _json_error(400, "Bad request")
    for key in ("album_ids", "song_ids"):
        value = body.get(key) or []
        if not isinstance(value, list) or len(value) > MAX_SONGS_PER_REQUEST:
            return _json_error(400, f"{key} must be a list of at most {MAX_SONGS_PER_REQUEST} ids")
    if not request.app[LIMITER].allow(("send", user_id), request.app[CONFIG].send_rate_per_minute):
        return _json_error(429, t("err_send_rate"))
    songs: list[dict] = []
    kind = "song"
    if body.get("album_ids"):
        kind = "album"
        for album_id in body["album_ids"]:
            songs += await db.list_songs(int(album_id))
    if body.get("song_ids"):
        ids = [int(i) for i in body["song_ids"]]
        already = {s["id"] for s in songs}
        songs += [s for s in await db.get_songs(ids) if s["id"] not in already]
    if not songs:
        return _json_error(400, "Nothing to send")
    if len(songs) > MAX_SONGS_PER_REQUEST:
        return _json_error(400, f"Too many songs at once (max {MAX_SONGS_PER_REQUEST})")
    try:
        sent = await send_songs(bot, db, user_id, songs, source="webapp", kind=kind,
                                protect=request.app[CONFIG].protect_content)
    except TelegramForbiddenError:
        return _json_error(403, t("err_start_bot"))
    except TelegramAPIError as e:
        log.exception("send failed")
        return _json_error(502, f"Telegram error: {e}")
    return web.json_response({"sent": sent})


@routes.get("/api/cover/{kind}/{id}")
async def cover(request: web.Request) -> web.Response:
    """Proxy artist photos / album covers stored on Telegram so the web app can show them."""
    db, bot = request.app[DB], request.app[BOT]
    kind, item_id = request.match_info["kind"], int(request.match_info["id"])
    if kind == "album":
        item = await db.get_album(item_id)
        file_id = item and item.get("cover_file_id")
    elif kind == "artist":
        item = await db.get_artist(item_id)
        file_id = item and item.get("photo_file_id")
    else:
        raise web.HTTPNotFound()
    if not file_id:
        raise web.HTTPNotFound()
    expected = sign_path(f"/api/cover/{kind}/{item_id}:{file_id}", request.app[CONFIG].bot_token)
    if not hmac.compare_digest(request.query.get("s", ""), expected):
        raise web.HTTPNotFound()
    cache: OrderedDict = request.app[COVER_CACHE]
    data = cache.get(file_id)
    if data is None:
        try:
            f = await bot.get_file(file_id)
            buf = await bot.download_file(f.file_path)
            data = buf.read()
        except TelegramAPIError:
            raise web.HTTPNotFound()
        cache[file_id] = data
        while len(cache) > 200:
            cache.popitem(last=False)
    return web.Response(body=data, content_type="image/jpeg",
                        headers={"Cache-Control": "public, max-age=604800, immutable"})


# ---- admin API ---------------------------------------------------------------------

@routes.get("/api/admin/stats")
async def admin_stats(request: web.Request) -> web.Response:
    return web.json_response(await request.app[DB].stats())


@routes.get("/api/admin/settings")
async def admin_settings(request: web.Request) -> web.Response:
    db, config = request.app[DB], request.app[CONFIG]
    last = await db.get_setting(LAST_BACKUP_KEY)
    start_messages = {lang: (await start_template(db, lang))[0] for lang in LANGS}
    return web.json_response({
        "start_messages": start_messages,
        "default_start_messages": {lang: default_start_message(lang) for lang in LANGS},
        "backup_interval_hours": config.backup_interval_hours,
        "last_backup_at": int(last) if last else None,
    })


@routes.put("/api/admin/settings")
async def admin_save_settings(request: web.Request) -> web.Response:
    """Save the start message for one language ({"lang": "ar", "start_message": "..."}).

    It is first sent to the admin as a preview, so Telegram validates the HTML.
    """
    db, bot = request.app[DB], request.app[BOT]
    body = await request.json()
    lang = body.get("lang", "en")
    if lang not in LANGS:
        return _json_error(400, "lang must be en or ar")
    key = start_message_key(lang)
    text = str(body.get("start_message") or "").strip()
    if not text or text == default_start_message(lang):
        await db.set_setting(key, None)
        await db.set_setting(START_MESSAGE_KEY, None)  # older single-language message
        return web.json_response({"ok": True, "reset": True})
    if len(text) > 3500:
        return _json_error(400, "The message is too long (max 3500 characters)")
    user = request[USER]
    preview = text.replace("{name}", html.escape(user.get("first_name") or t("there", lang)))
    try:
        await bot.send_message(int(user["id"]), f"✏️ New start message preview:\n\n{preview}",
                               disable_notification=True)
    except TelegramForbiddenError:
        pass  # admin never started the bot; can't preview, save anyway
    except TelegramAPIError as e:
        return _json_error(400, f"Telegram can't display this message: {e}. Check the HTML tags.")
    await db.set_setting(key, text)
    return web.json_response({"ok": True})


@routes.post("/api/admin/backup")
async def admin_backup(request: web.Request) -> web.Response:
    db, bot, config = request.app[DB], request.app[BOT], request.app[CONFIG]
    try:
        sent = await send_backup(bot, db, config, [int(request[USER]["id"])])
    except TelegramAPIError as e:
        return _json_error(502, f"Telegram error: {e}")
    if not sent:
        return _json_error(403, t("err_start_bot"))
    return web.json_response({"ok": True})


async def _read_form(request: web.Request) -> tuple[dict[str, str], tuple[str, bytes] | None]:
    """Read a multipart or JSON body. Returns (fields, (filename, bytes) or None)."""
    if request.content_type == "application/json":
        return {k: ("" if v is None else str(v)) for k, v in (await request.json()).items()}, None
    fields: dict[str, str] = {}
    upload = None
    reader = await request.multipart()
    async for part in reader:
        if part.filename:
            data = await part.read(decode=False)
            if data:
                upload = (unquote(part.filename), bytes(data))
        else:
            fields[part.name] = (await part.text()).strip()
    return fields, upload


def _storage_chat(request: web.Request) -> int:
    config: Config = request.app[CONFIG]
    return config.storage_chat_id or int(request[USER]["id"])


async def _upload_photo(request: web.Request, upload: tuple[str, bytes], caption: str) -> str:
    msg = await request.app[BOT].send_photo(_storage_chat(request), BufferedInputFile(upload[1], upload[0]),
                                            caption=caption)
    return msg.photo[-1].file_id


@routes.post("/api/admin/artists")
async def admin_add_artist(request: web.Request) -> web.Response:
    fields, upload = await _read_form(request)
    name = fields.get("name", "").strip()
    if not name:
        return _json_error(400, "Name is required")
    photo = await _upload_photo(request, upload, f"🎤 {name}") if upload else None
    artist_id = await request.app[DB].add_artist(name, fields.get("bio") or None, photo)
    return web.json_response({"id": artist_id})


@routes.patch("/api/admin/artists/{id}")
async def admin_edit_artist(request: web.Request) -> web.Response:
    fields, upload = await _read_form(request)
    changes = {k: fields[k] for k in ("name", "bio") if k in fields}
    if upload:
        changes["photo_file_id"] = await _upload_photo(request, upload, f"🎤 {fields.get('name', '')}")
    await request.app[DB].update_artist(int(request.match_info["id"]), **changes)
    return web.json_response({"ok": True})


@routes.delete("/api/admin/artists/{id}")
async def admin_delete_artist(request: web.Request) -> web.Response:
    await request.app[DB].delete_artist(int(request.match_info["id"]))
    return web.json_response({"ok": True})


@routes.post("/api/admin/albums")
async def admin_add_album(request: web.Request) -> web.Response:
    db = request.app[DB]
    fields, upload = await _read_form(request)
    artist_id = _int(fields.get("artist_id"), "artist_id")
    title = fields.get("title", "").strip()
    if not title or not await db.get_artist(artist_id):
        return _json_error(400, "A title and an existing artist are required")
    cover_id = await _upload_photo(request, upload, f"💿 {title}") if upload else None
    album_id = await db.add_album(artist_id, title, _int(fields.get("year"), "year", False), cover_id)
    return web.json_response({"id": album_id})


@routes.patch("/api/admin/albums/{id}")
async def admin_edit_album(request: web.Request) -> web.Response:
    fields, upload = await _read_form(request)
    changes: dict = {}
    if "title" in fields:
        changes["title"] = fields["title"]
    if "year" in fields:
        changes["year"] = _int(fields["year"], "year", False)
    if "artist_id" in fields:
        changes["artist_id"] = _int(fields["artist_id"], "artist_id")
        if not await request.app[DB].get_artist(changes["artist_id"]):
            return _json_error(400, "Artist not found")
    if upload:
        changes["cover_file_id"] = await _upload_photo(request, upload, f"💿 {fields.get('title', '')}")
    await request.app[DB].update_album(int(request.match_info["id"]), **changes)
    return web.json_response({"ok": True})


@routes.delete("/api/admin/albums/{id}")
async def admin_delete_album(request: web.Request) -> web.Response:
    await request.app[DB].delete_album(int(request.match_info["id"]))
    return web.json_response({"ok": True})


@routes.post("/api/admin/songs")
async def admin_add_song(request: web.Request) -> web.Response:
    """Upload an audio file. Telegram stores it; we keep its file_id."""
    db, bot = request.app[DB], request.app[BOT]
    fields, upload = await _read_form(request)
    album_id = _int(fields.get("album_id"), "album_id")
    album_row = await db.get_album(album_id)
    if not album_row:
        return _json_error(400, "Album not found")
    if not upload:
        return _json_error(400, "Attach an audio file")
    filename, data = upload
    title = fields.get("title", "").strip() or os.path.splitext(filename)[0]
    try:
        msg = await bot.send_audio(_storage_chat(request), BufferedInputFile(data, filename), title=title,
                                   performer=album_row["artist_name"],
                                   caption=f"💿 {album_row['title']} · saved to the library")
    except TelegramAPIError as e:
        return _json_error(502, f"Telegram rejected the file: {e}")
    media = msg.audio or msg.document
    song_id = await db.add_song(album_id, title, media.file_id, media.file_unique_id,
                                getattr(media, "duration", None), _int(fields.get("track_no"), "track_no", False))
    return web.json_response({"id": song_id, "title": title})


async def _song_ids(request: web.Request) -> tuple[dict, list[int]]:
    body = await request.json()
    ids = body.get("song_ids") if isinstance(body, dict) else None
    if not isinstance(ids, list) or len(ids) > 2000:
        raise web.HTTPBadRequest(text="song_ids must be a list of at most 2000 ids")
    return body, [_int(i, "song_ids") for i in ids]


@routes.put("/api/admin/albums/{id}/order")
async def admin_order_songs(request: web.Request) -> web.Response:
    """Body {"song_ids": [...]}: all songs of the album in their new order."""
    _, ids = await _song_ids(request)
    if not await request.app[DB].order_songs(int(request.match_info["id"]), ids):
        return _json_error(409, "The songs of this album have changed meanwhile. Open the album again.")
    return web.json_response({"ok": True})


@routes.post("/api/admin/songs/move")
async def admin_move_songs(request: web.Request) -> web.Response:
    db = request.app[DB]
    body, ids = await _song_ids(request)
    album_id = _int(body.get("album_id"), "album_id")
    if not await db.get_album(album_id):
        return _json_error(404, "Album not found")
    return web.json_response({"moved": await db.move_songs(ids, album_id)})


@routes.post("/api/admin/songs/delete")
async def admin_delete_songs(request: web.Request) -> web.Response:
    _, ids = await _song_ids(request)
    await request.app[DB].delete_songs(ids)
    return web.json_response({"ok": True})


@routes.patch("/api/admin/songs/{id}")
async def admin_edit_song(request: web.Request) -> web.Response:
    fields, _ = await _read_form(request)
    changes: dict = {}
    if "title" in fields:
        changes["title"] = fields["title"]
    if "track_no" in fields:
        changes["track_no"] = _int(fields["track_no"], "track_no")
    await request.app[DB].update_song(int(request.match_info["id"]), **changes)
    return web.json_response({"ok": True})


@routes.delete("/api/admin/songs/{id}")
async def admin_delete_song(request: web.Request) -> web.Response:
    await request.app[DB].delete_song(int(request.match_info["id"]))
    return web.json_response({"ok": True})


# ---- static ---------------------------------------------------------------------------

@routes.get("/")
async def root(request: web.Request) -> web.Response:
    raise web.HTTPFound("/app/")


@routes.get("/app")
@routes.get("/app/")
async def app_index(request: web.Request) -> web.FileResponse:
    return web.FileResponse(WEBAPP_DIR / "index.html", headers={"Cache-Control": "no-cache"})


@routes.get("/healthz")
async def healthz(request: web.Request) -> web.Response:
    return web.json_response({"ok": True})


def create_app(config: Config, db: Database, bot: Bot) -> web.Application:
    app = web.Application(middlewares=[error_middleware, auth_middleware], client_max_size=MAX_UPLOAD)
    app[CONFIG] = config
    app[DB] = db
    app[BOT] = bot
    app[COVER_CACHE] = OrderedDict()
    app[LIMITER] = RateLimiter()
    app.on_response_prepare.append(_add_security_headers)
    app.add_routes(routes)
    app.router.add_static("/app/static/", WEBAPP_DIR / "static")
    return app
