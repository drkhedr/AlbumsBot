"""Chat interface for listeners: browse artists → albums → songs with inline keyboards."""

from __future__ import annotations

import html

from aiogram import Bot, F, Router
from aiogram.exceptions import TelegramBadRequest
from aiogram.filters import Command, CommandObject, CommandStart, StateFilter
from aiogram.types import CallbackQuery, InlineKeyboardButton, InlineKeyboardMarkup, Message
from aiogram.utils.keyboard import InlineKeyboardBuilder

from ..config import Config
from ..db import Database
from ..delivery import send_songs
from ..links import parse_payload
from ..keyboards import GetAlbum, GetSong, Nav, albums_kb, artists_kb, songs_kb, webapp_button

router = Router(name="user")


async def render_home(db: Database, config: Config, user_id: int, page: int = 0) -> tuple[str, InlineKeyboardMarkup]:
    artists = await db.list_artists()
    is_admin = config.is_admin(user_id)
    if len(artists) == 1:
        return await render_artist(db, config, user_id, artists[0]["id"], page, single=True)
    if not artists:
        text = "🎵 The library is empty for now. Check back soon!"
        if is_admin:
            text += "\n\nYou're an admin: open the admin panel to add an artist."
        return text, artists_kb([], 0, config.webapp_url, is_admin)
    return "🎤 <b>Choose an artist</b>", artists_kb(artists, page, config.webapp_url, is_admin)


async def render_artist(db: Database, config: Config, user_id: int, artist_id: int, page: int = 0,
                        single: bool | None = None) -> tuple[str, InlineKeyboardMarkup]:
    artist = await db.get_artist(artist_id)
    if not artist:
        return await render_home(db, config, user_id)
    if single is None:
        single = len(await db.list_artists()) == 1
    albums = await db.list_albums(artist_id)
    text = f"🎤 <b>{html.escape(artist['name'])}</b>"
    if artist.get("bio"):
        text += f"\n{html.escape(artist['bio'])}"
    text += "\n\n💿 Choose an album:" if albums else "\n\nNo albums yet."
    return text, albums_kb(artist, albums, page, show_back=not single, webapp_url=config.webapp_url,
                           is_admin=config.is_admin(user_id))


async def render_album(db: Database, config: Config, user_id: int, album_id: int,
                       page: int = 0) -> tuple[str, InlineKeyboardMarkup] | None:
    album = await db.get_album(album_id)
    if not album:
        return None
    songs = await db.list_songs(album_id)
    year = f" ({album['year']})" if album.get("year") else ""
    text = (f"💿 <b>{html.escape(album['title'])}</b>{year}\n🎤 {html.escape(album['artist_name'])}\n"
            f"🎵 {len(songs)} songs\n\nTap a song to get it, or get the whole album.")
    return text, songs_kb(album, songs, page, webapp_url=config.webapp_url, is_admin=config.is_admin(user_id))


async def _show(cb: CallbackQuery, text: str, markup: InlineKeyboardMarkup) -> None:
    try:
        await cb.message.edit_text(text, reply_markup=markup)
    except TelegramBadRequest as e:
        if "message is not modified" not in str(e):
            # e.g. the message is a photo or too old to edit: send a fresh one.
            await cb.message.answer(text, reply_markup=markup)


START_MESSAGE_KEY = "start_message"
DEFAULT_START_MESSAGE = ("👋 Hi {name}! Browse the albums below and tap a song to get it.\n"
                         "You can also type a song or album name to search.")


async def start_text(db: Database, first_name: str | None) -> str:
    """The admin-configurable /start greeting (HTML). ``{name}`` is replaced with the user's first name."""
    template = await db.get_setting(START_MESSAGE_KEY) or DEFAULT_START_MESSAGE
    return template.replace("{name}", html.escape(first_name or "there"))


@router.message(CommandStart(deep_link=True))
async def start_deep_link(message: Message, command: CommandObject, db: Database, config: Config, bot: Bot) -> None:
    """t.me/<bot>?start=song_12 | album_3 | artist_1: open the bot straight on that item."""
    target = parse_payload(command.args)
    uid = message.from_user.id
    if target is None:
        return await start(message, db, config)
    kind, item_id = target
    if kind == "song":
        song = await db.get_song(item_id)
        if not song:
            await message.answer("😕 This song is no longer available.")
            return await start(message, db, config)
        await message.answer(f"🎵 <b>{html.escape(song['title'])}</b>\n💿 {html.escape(song['album_title'])} · "
                             f"🎤 {html.escape(song['artist_name'])}")
        await send_songs(bot, db, uid, [song], source="bot", kind="song", protect=config.protect_content)
        return
    if kind == "album":
        result = await render_album(db, config, uid, item_id)
    else:
        result = await render_artist(db, config, uid, item_id) if await db.get_artist(item_id) else None
    if result is None:
        await message.answer("😕 This link no longer works.")
        return await start(message, db, config)
    await message.answer(result[0], reply_markup=result[1])


@router.message(CommandStart())
async def start(message: Message, db: Database, config: Config) -> None:
    greeting = await start_text(db, message.from_user.first_name)
    text, markup = await render_home(db, config, message.from_user.id)
    try:
        await message.answer(f"{greeting}\n\n{text}", reply_markup=markup)
    except TelegramBadRequest:  # e.g. invalid HTML in a custom message: fall back to the default
        default = DEFAULT_START_MESSAGE.replace("{name}", html.escape(message.from_user.first_name or "there"))
        await message.answer(f"{default}\n\n{text}", reply_markup=markup)


@router.message(Command("help"))
async def help_cmd(message: Message, config: Config) -> None:
    lines = ["/start – browse artists and albums", "/search &lt;text&gt; – find songs and albums",
             "Or just type a name to search."]
    if config.is_admin(message.from_user.id):
        lines += ["", "<b>Admin</b>", "/admin – admin panel (stats, add artists/albums/songs)",
                  "/stats – quick statistics", "/backup – send me a database backup now",
                  "/cancel – cancel the current admin action"]
    await message.answer("\n".join(lines))


@router.callback_query(F.data == "noop")
async def noop(cb: CallbackQuery) -> None:
    await cb.answer()


@router.callback_query(Nav.filter())
async def navigate(cb: CallbackQuery, callback_data: Nav, db: Database, config: Config) -> None:
    uid = cb.from_user.id
    if callback_data.level == "home":
        text, markup = await render_home(db, config, uid, callback_data.page)
    elif callback_data.level == "artist":
        text, markup = await render_artist(db, config, uid, callback_data.id, callback_data.page)
    else:
        result = await render_album(db, config, uid, callback_data.id, callback_data.page)
        if result is None:
            await cb.answer("This album no longer exists.", show_alert=True)
            text, markup = await render_home(db, config, uid)
        else:
            text, markup = result
    await _show(cb, text, markup)
    await cb.answer()


@router.callback_query(GetSong.filter())
async def get_song(cb: CallbackQuery, callback_data: GetSong, db: Database, bot: Bot, config: Config) -> None:
    song = await db.get_song(callback_data.id)
    if not song:
        await cb.answer("This song is no longer available.", show_alert=True)
        return
    await cb.answer(f"🎵 Sending {song['title']}…")
    await send_songs(bot, db, cb.from_user.id, [song], source="bot", kind="song", protect=config.protect_content)


@router.callback_query(GetAlbum.filter())
async def get_album(cb: CallbackQuery, callback_data: GetAlbum, db: Database, bot: Bot, config: Config) -> None:
    songs = await db.list_songs(callback_data.id)
    if not songs:
        await cb.answer("This album has no songs yet.", show_alert=True)
        return
    await cb.answer(f"⬇️ Sending {len(songs)} songs…")
    await send_songs(bot, db, cb.from_user.id, songs, source="bot", kind="album", protect=config.protect_content)


async def _search(message: Message, query: str, db: Database, config: Config) -> None:
    query = query.strip()
    if len(query) < 2:
        await message.answer("Type at least 2 characters to search.")
        return
    res = await db.search(query, limit=10)
    b = InlineKeyboardBuilder()
    for a in res["artists"]:
        b.row(InlineKeyboardButton(text=f"🎤 {a['name']}", callback_data=Nav(level="artist", id=a["id"]).pack()))
    for al in res["albums"]:
        b.row(InlineKeyboardButton(text=f"💿 {al['title']} – {al['artist_name']}",
                                   callback_data=Nav(level="album", id=al["id"]).pack()))
    for s in res["songs"]:
        b.row(InlineKeyboardButton(text=f"🎵 {s['title']} – {s['album_title']}",
                                   callback_data=GetSong(id=s["id"]).pack()))
    if not any(res.values()):
        await message.answer(f"Nothing found for “{html.escape(query)}”.")
        return
    if btn := webapp_button(config.webapp_url):
        b.row(btn)
    await message.answer(f"🔎 Results for “{html.escape(query)}”:", reply_markup=b.as_markup())


@router.message(Command("search"))
async def search_cmd(message: Message, db: Database, config: Config) -> None:
    query = (message.text or "").partition(" ")[2]
    await _search(message, query, db, config)


@router.message(StateFilter(None), F.chat.type == "private", F.text, ~F.text.startswith("/"))
async def search_text(message: Message, db: Database, config: Config) -> None:
    await _search(message, message.text, db, config)
