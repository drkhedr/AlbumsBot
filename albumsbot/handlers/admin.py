"""Admin panel in chat: statistics and adding/removing artists, albums and songs."""

from __future__ import annotations

import html
import os

from aiogram import Bot, F, Router
from aiogram.filters import Command, Filter, StateFilter
from aiogram.fsm.context import FSMContext
from aiogram.fsm.state import State, StatesGroup
from aiogram.types import CallbackQuery, InlineKeyboardButton, InlineKeyboardMarkup, Message, WebAppInfo
from aiogram.utils.keyboard import InlineKeyboardBuilder

from ..config import Config
from ..db import Database
from ..keyboards import PAGE_SIZE, AdminAct, Nav
from ..backup import send_backup
from .user import START_MESSAGE_KEY, render_album, render_artist, render_home, start_text

router = Router(name="admin")


class IsAdmin(Filter):
    async def __call__(self, event: Message | CallbackQuery, config: Config) -> bool:
        return config.is_admin(event.from_user.id if event.from_user else None)


router.message.filter(IsAdmin())
router.callback_query.filter(IsAdmin())


class AddArtist(StatesGroup):
    name = State()
    photo = State()


class AddAlbum(StatesGroup):
    title = State()
    year = State()
    cover = State()


class AddSongs(StatesGroup):
    files = State()


class EditStart(StatesGroup):
    text = State()


# ---- menu & stats -----------------------------------------------------------

def menu_kb(config: Config) -> InlineKeyboardMarkup:
    b = InlineKeyboardBuilder()
    b.row(InlineKeyboardButton(text="📊 Statistics", callback_data=AdminAct(action="stats").pack()))
    b.row(InlineKeyboardButton(text="➕ Artist", callback_data=AdminAct(action="add_artist").pack()),
          InlineKeyboardButton(text="➕ Album", callback_data=AdminAct(action="add_album").pack()),
          InlineKeyboardButton(text="➕ Songs", callback_data=AdminAct(action="add_songs").pack()))
    b.row(InlineKeyboardButton(text="✏️ Start message", callback_data=AdminAct(action="start_msg").pack()),
          InlineKeyboardButton(text="🗄 Backup now", callback_data=AdminAct(action="backup").pack()))
    if config.webapp_url:
        b.row(InlineKeyboardButton(text="📱 Admin web panel", web_app=WebAppInfo(url=config.webapp_url + "?admin=1")))
    b.row(InlineKeyboardButton(text="🎵 Browse library (edit/delete)", callback_data=Nav(level="home").pack()))
    return b.as_markup()


MENU_TEXT = ("🛠 <b>Admin panel</b>\n\nAdd artists, albums and songs, or browse the library to delete items "
             "(admins see 🗑 buttons there). Edit the start message, or get a database backup "
             "(backups are also sent to admins automatically and silently). /cancel stops any action.")


@router.message(Command("admin"))
async def admin_cmd(message: Message, state: FSMContext, config: Config) -> None:
    await state.clear()
    await message.answer(MENU_TEXT, reply_markup=menu_kb(config))


@router.message(Command("cancel"))
async def cancel_cmd(message: Message, state: FSMContext, config: Config) -> None:
    await state.clear()
    await message.answer("Cancelled.", reply_markup=menu_kb(config))


@router.callback_query(AdminAct.filter(F.action == "menu"))
async def menu_cb(cb: CallbackQuery, state: FSMContext, config: Config) -> None:
    await state.clear()
    await cb.message.answer(MENU_TEXT, reply_markup=menu_kb(config))
    await cb.answer()


def format_stats(s: dict) -> str:
    u, c, d = s["users"], s["catalog"], s["downloads"]
    lines = [
        "📊 <b>Statistics</b>", "",
        "<b>👥 Users</b>",
        f"Total: {u['total']}",
        f"New: {u['new_today']} today · {u['new_7d']} in 7 days · {u['new_30d']} in 30 days",
        f"Active: {u['active_today']} today · {u['active_7d']} in 7 days", "",
        "<b>⬇️ Songs delivered</b>",
        f"Total: {d['total']} ({d['today']} today, {d['last_7d']} in 7 days)",
        f"Via chat buttons: {d['via_bot']} · via app: {d['via_webapp']}",
        f"Full-album requests: {d['full_albums']}", "",
        "<b>📚 Library</b>",
        f"{c['artists']} artists · {c['albums']} albums · {c['songs']} songs",
    ]
    if s["top_songs"]:
        lines += ["", "<b>🔥 Top songs</b>"]
        lines += [f"{i}. {html.escape(t['title'])} – {html.escape(t['artist_name'])} ({t['downloads']})"
                  for i, t in enumerate(s["top_songs"][:5], 1)]
    if s["top_albums"]:
        lines += ["", "<b>💿 Top albums</b>"]
        lines += [f"{i}. {html.escape(t['title'])} – {html.escape(t['artist_name'])} ({t['downloads']})"
                  for i, t in enumerate(s["top_albums"][:5], 1)]
    return "\n".join(lines)


@router.message(Command("stats"))
async def stats_cmd(message: Message, db: Database) -> None:
    await message.answer(format_stats(await db.stats()))


@router.callback_query(AdminAct.filter(F.action == "stats"))
async def stats_cb(cb: CallbackQuery, db: Database) -> None:
    await cb.message.answer(format_stats(await db.stats()))
    await cb.answer()


# ---- backup ---------------------------------------------------------------------

async def _backup(message: Message, bot: Bot, db: Database, config: Config, chat_id: int) -> None:
    n = await send_backup(bot, db, config, [chat_id])
    if not n:
        await message.answer("⚠️ The backup could not be sent. Check the logs.")


@router.message(Command("backup"))
async def backup_cmd(message: Message, bot: Bot, db: Database, config: Config) -> None:
    await _backup(message, bot, db, config, message.chat.id)


@router.callback_query(AdminAct.filter(F.action == "backup"))
async def backup_cb(cb: CallbackQuery, bot: Bot, db: Database, config: Config) -> None:
    await cb.answer("Preparing backup…")
    await _backup(cb.message, bot, db, config, cb.from_user.id)


# ---- start message -----------------------------------------------------------------

@router.callback_query(AdminAct.filter(F.action == "start_msg"))
async def start_msg_begin(cb: CallbackQuery, state: FSMContext, db: Database) -> None:
    await state.set_state(EditStart.text)
    preview = await start_text(db, cb.from_user.first_name)
    custom = await db.get_setting(START_MESSAGE_KEY)
    await cb.message.answer(
        f"✏️ <b>Start message</b> ({'custom' if custom else 'default'}). Users currently see:\n\n{preview}\n\n"
        "Send the new message. Formatting (bold, italic, links) is kept, and <code>{name}</code> is replaced "
        "with the user's first name. The album buttons appear under it.\n/reset restores the default, /cancel keeps it.")
    await cb.answer()


@router.message(EditStart.text, Command("reset"))
async def start_msg_reset(message: Message, state: FSMContext, db: Database, config: Config) -> None:
    await db.set_setting(START_MESSAGE_KEY, None)
    await state.clear()
    await message.answer("✅ Start message reset to the default.", reply_markup=menu_kb(config))


@router.message(EditStart.text, F.text, ~F.text.startswith("/"))
async def start_msg_save(message: Message, state: FSMContext, db: Database, config: Config) -> None:
    await db.set_setting(START_MESSAGE_KEY, message.html_text[:3500])
    await state.clear()
    preview = await start_text(db, message.from_user.first_name)
    await message.answer(f"✅ Saved. Preview:\n\n{preview}", reply_markup=menu_kb(config))


@router.message(EditStart.text)
async def start_msg_wrong(message: Message) -> None:
    await message.answer("Please send the message as text, /reset or /cancel.")


# ---- pickers ------------------------------------------------------------------

def _pick_kb(items: list[dict], kind: str, page: int, label) -> InlineKeyboardMarkup:
    b = InlineKeyboardBuilder()
    for it in items[page * PAGE_SIZE:(page + 1) * PAGE_SIZE]:
        b.row(InlineKeyboardButton(text=label(it), callback_data=AdminAct(action="pick", kind=kind, id=it["id"]).pack()))
    pages = (len(items) + PAGE_SIZE - 1) // PAGE_SIZE
    nav = []
    if page > 0:
        nav.append(InlineKeyboardButton(text="◀️", callback_data=AdminAct(action="page", kind=kind, page=page - 1).pack()))
    if page < pages - 1:
        nav.append(InlineKeyboardButton(text="▶️", callback_data=AdminAct(action="page", kind=kind, page=page + 1).pack()))
    if nav:
        b.row(*nav)
    b.row(InlineKeyboardButton(text="✖️ Cancel", callback_data=AdminAct(action="menu").pack()))
    return b.as_markup()


async def _ask_artist(message: Message, db: Database, kind: str, page: int = 0, edit: bool = False) -> bool:
    """Ask which artist to use. Returns False if there are no artists."""
    artists = await db.list_artists()
    if not artists:
        await message.answer("Add an artist first.", reply_markup=InlineKeyboardMarkup(inline_keyboard=[[
            InlineKeyboardButton(text="➕ Add artist", callback_data=AdminAct(action="add_artist").pack())]]))
        return False
    kb = _pick_kb(artists, kind, page, lambda a: f"🎤 {a['name']}")
    if edit:
        await message.edit_reply_markup(reply_markup=kb)
    else:
        await message.answer("🎤 Choose the artist:", reply_markup=kb)
    return True


@router.callback_query(AdminAct.filter(F.action == "page"))
async def page_cb(cb: CallbackQuery, callback_data: AdminAct, db: Database) -> None:
    if callback_data.kind in ("album_artist", "songs_artist"):
        await _ask_artist(cb.message, db, callback_data.kind, callback_data.page, edit=True)
    await cb.answer()


# ---- add artist -----------------------------------------------------------------

@router.callback_query(AdminAct.filter(F.action == "add_artist"))
async def add_artist_start(cb: CallbackQuery, state: FSMContext) -> None:
    await state.set_state(AddArtist.name)
    await cb.message.answer("🎤 Send the artist's <b>name</b>. (/cancel to stop)")
    await cb.answer()


@router.message(AddArtist.name, F.text, ~F.text.startswith("/"))
async def add_artist_name(message: Message, state: FSMContext) -> None:
    await state.update_data(name=message.text.strip()[:200])
    await state.set_state(AddArtist.photo)
    await message.answer("📷 Send a <b>photo</b> of the artist, or /skip.")


@router.message(AddArtist.photo, F.photo | (F.text == "/skip"))
async def add_artist_photo(message: Message, state: FSMContext, db: Database, config: Config) -> None:
    data = await state.get_data()
    photo = message.photo[-1].file_id if message.photo else None
    artist_id = await db.add_artist(data["name"], photo_file_id=photo)
    await state.clear()
    text, markup = await render_artist(db, config, message.from_user.id, artist_id)
    await message.answer(f"✅ Artist <b>{html.escape(data['name'])}</b> added.")
    await message.answer(text, reply_markup=markup)


# ---- add album -------------------------------------------------------------------

@router.callback_query(AdminAct.filter(F.action == "add_album"))
async def add_album_start(cb: CallbackQuery, state: FSMContext, db: Database) -> None:
    await state.clear()
    artists = await db.list_artists()
    if len(artists) == 1:
        await _start_album_for(cb.message, state, artists[0])
    else:
        await _ask_artist(cb.message, db, "album_artist")
    await cb.answer()


async def _start_album_for(message: Message, state: FSMContext, artist: dict) -> None:
    await state.set_state(AddAlbum.title)
    await state.update_data(artist_id=artist["id"])
    await message.answer(f"💿 New album for <b>{html.escape(artist['name'])}</b>.\nSend the album <b>title</b>.")


@router.callback_query(AdminAct.filter((F.action == "pick") & (F.kind == "album_artist")))
async def add_album_artist(cb: CallbackQuery, callback_data: AdminAct, state: FSMContext, db: Database) -> None:
    artist = await db.get_artist(callback_data.id)
    if artist:
        await _start_album_for(cb.message, state, artist)
    await cb.answer()


@router.message(AddAlbum.title, F.text, ~F.text.startswith("/"))
async def add_album_title(message: Message, state: FSMContext) -> None:
    await state.update_data(title=message.text.strip()[:200])
    await state.set_state(AddAlbum.year)
    await message.answer("📅 Send the release <b>year</b> (e.g. 2021), or /skip.")


@router.message(AddAlbum.year, F.text)
async def add_album_year(message: Message, state: FSMContext) -> None:
    text = message.text.strip()
    if text != "/skip":
        if not (text.isdigit() and 1900 <= int(text) <= 2100):
            await message.answer("Please send a year like 2021, or /skip.")
            return
        await state.update_data(year=int(text))
    await state.set_state(AddAlbum.cover)
    await message.answer("🖼 Send the album <b>cover</b> as a photo, or /skip.")


@router.message(AddAlbum.cover, F.photo | (F.text == "/skip"))
async def add_album_cover(message: Message, state: FSMContext, db: Database) -> None:
    data = await state.get_data()
    cover = message.photo[-1].file_id if message.photo else None
    album_id = await db.add_album(data["artist_id"], data["title"], data.get("year"), cover)
    await _start_songs_for(message, state, db, album_id,
                           intro=f"✅ Album <b>{html.escape(data['title'])}</b> created.\n\n")


# ---- add songs -------------------------------------------------------------------

@router.callback_query(AdminAct.filter(F.action == "add_songs"))
async def add_songs_start(cb: CallbackQuery, state: FSMContext, db: Database) -> None:
    await state.clear()
    artists = await db.list_artists()
    if len(artists) == 1:
        await _ask_album(cb.message, db, artists[0]["id"])
    else:
        await _ask_artist(cb.message, db, "songs_artist")
    await cb.answer()


async def _ask_album(message: Message, db: Database, artist_id: int) -> None:
    albums = await db.list_albums(artist_id)
    if not albums:
        await message.answer("This artist has no albums yet.", reply_markup=InlineKeyboardMarkup(inline_keyboard=[[
            InlineKeyboardButton(text="➕ Add album", callback_data=AdminAct(action="add_album").pack())]]))
        return
    await message.answer("💿 Choose the album:", reply_markup=_pick_kb(
        albums, "songs_album", 0, lambda a: f"💿 {a['title']} ({a['song_count']})"))


@router.callback_query(AdminAct.filter((F.action == "pick") & (F.kind == "songs_artist")))
async def add_songs_artist(cb: CallbackQuery, callback_data: AdminAct, db: Database) -> None:
    await _ask_album(cb.message, db, callback_data.id)
    await cb.answer()


@router.callback_query(AdminAct.filter((F.action == "pick") & (F.kind == "songs_album")))
async def add_songs_album(cb: CallbackQuery, callback_data: AdminAct, state: FSMContext, db: Database) -> None:
    await _start_songs_for(cb.message, state, db, callback_data.id)
    await cb.answer()


async def _start_songs_for(message: Message, state: FSMContext, db: Database, album_id: int,
                           intro: str = "") -> None:
    album = await db.get_album(album_id)
    if not album:
        await message.answer("Album not found.")
        return
    await state.set_state(AddSongs.files)
    await state.set_data({"album_id": album_id, "added": 0})
    await message.answer(
        f"{intro}🎵 Now send the songs for <b>{html.escape(album['title'])}</b> as audio files "
        f"(you can send or forward many at once). They're numbered in the order they arrive.\n"
        f"Add a caption to set a custom title. Send /done when finished.")


def _song_title(message: Message) -> str:
    if message.caption:
        return message.caption.strip().splitlines()[0][:200]
    if message.audio:
        if message.audio.title:
            return message.audio.title[:200]
        if message.audio.file_name:
            return os.path.splitext(message.audio.file_name)[0][:200]
    if message.document and message.document.file_name:
        return os.path.splitext(message.document.file_name)[0][:200]
    return "Untitled"


@router.message(AddSongs.files, F.audio | (F.document & F.document.mime_type.startswith("audio/")))
async def add_song_file(message: Message, state: FSMContext, db: Database) -> None:
    data = await state.get_data()
    media = message.audio or message.document
    title = _song_title(message)
    track = await db.next_track_no(data["album_id"])
    await db.add_song(data["album_id"], title, media.file_id, media.file_unique_id,
                      getattr(media, "duration", None), track)
    await state.update_data(added=data.get("added", 0) + 1)
    await message.reply(f"✅ {track}. {html.escape(title)}")


@router.message(AddSongs.files, Command("done"))
async def add_songs_done(message: Message, state: FSMContext, db: Database, config: Config) -> None:
    data = await state.get_data()
    await state.clear()
    await message.answer(f"🎉 Added {data.get('added', 0)} songs.")
    result = await render_album(db, config, message.from_user.id, data["album_id"])
    if result:
        await message.answer(result[0], reply_markup=result[1])


@router.message(AddSongs.files)
async def add_songs_wrong(message: Message) -> None:
    await message.answer("Please send an audio file, or /done to finish.")


@router.message(StateFilter(AddArtist.photo, AddAlbum.cover))
async def expected_photo(message: Message) -> None:
    await message.answer("Please send a photo, or /skip.")


@router.message(StateFilter(AddArtist.name, AddAlbum.title))
async def expected_text(message: Message) -> None:
    await message.answer("Please send it as text, or /cancel.")


# ---- delete ------------------------------------------------------------------------

@router.callback_query(AdminAct.filter(F.action == "del"))
async def delete_ask(cb: CallbackQuery, callback_data: AdminAct, db: Database) -> None:
    kind, item_id = callback_data.kind, callback_data.id
    item = await {"artist": db.get_artist, "album": db.get_album, "song": db.get_song}[kind](item_id)
    if not item:
        await cb.answer("Already deleted.", show_alert=True)
        return
    name = item.get("name") or item.get("title")
    warn = {"artist": " and all of its albums and songs", "album": " and all of its songs", "song": ""}[kind]
    kb = InlineKeyboardMarkup(inline_keyboard=[[
        InlineKeyboardButton(text="🗑 Yes, delete", callback_data=AdminAct(action="del_ok", kind=kind, id=item_id).pack()),
        InlineKeyboardButton(text="Keep", callback_data=AdminAct(action="del_no").pack()),
    ]])
    await cb.message.answer(f"Delete {kind} <b>{html.escape(name)}</b>{warn}?", reply_markup=kb)
    await cb.answer()


@router.callback_query(AdminAct.filter(F.action == "del_no"))
async def delete_no(cb: CallbackQuery) -> None:
    await cb.message.delete()
    await cb.answer("Kept.")


@router.callback_query(AdminAct.filter(F.action == "del_ok"))
async def delete_ok(cb: CallbackQuery, callback_data: AdminAct, db: Database, config: Config) -> None:
    kind, item_id, uid = callback_data.kind, callback_data.id, cb.from_user.id
    if kind == "artist":
        await db.delete_artist(item_id)
        text, markup = await render_home(db, config, uid)
    elif kind == "album":
        album = await db.get_album(item_id)
        await db.delete_album(item_id)
        text, markup = await (render_artist(db, config, uid, album["artist_id"]) if album
                              else render_home(db, config, uid))
    else:
        song = await db.get_song(item_id)
        await db.delete_song(item_id)
        result = await render_album(db, config, uid, song["album_id"]) if song else None
        text, markup = result or await render_home(db, config, uid)
    await cb.message.edit_text(f"🗑 Deleted.")
    await cb.message.answer(text, reply_markup=markup)
    await cb.answer()
