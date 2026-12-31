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
from ..i18n import LANGS, get_lang, t
from .user import START_MESSAGE_KEY, start_message_key, start_template, render_album, render_artist, render_home, start_text

router = Router(name="admin")


class IsAdmin(Filter):
    async def __call__(self, event: Message | CallbackQuery, config: Config) -> bool:
        # Only in private: in a group everyone would see the statistics or the database backup.
        message = event.message if isinstance(event, CallbackQuery) else event
        if message and message.chat.type != "private":
            return False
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
    b.row(InlineKeyboardButton(text=t("adm_btn_stats"), callback_data=AdminAct(action="stats").pack()))
    b.row(InlineKeyboardButton(text=t("adm_btn_artist"), callback_data=AdminAct(action="add_artist").pack()),
          InlineKeyboardButton(text=t("adm_btn_album"), callback_data=AdminAct(action="add_album").pack()),
          InlineKeyboardButton(text=t("adm_btn_songs"), callback_data=AdminAct(action="add_songs").pack()))
    b.row(InlineKeyboardButton(text=t("adm_btn_start_en"), callback_data=AdminAct(action="start_msg", kind="en").pack()),
          InlineKeyboardButton(text=t("adm_btn_start_ar"), callback_data=AdminAct(action="start_msg", kind="ar").pack()))
    b.row(InlineKeyboardButton(text=t("adm_btn_backup"), callback_data=AdminAct(action="backup").pack()))
    if config.webapp_url:
        b.row(InlineKeyboardButton(text=t("adm_btn_web"), web_app=WebAppInfo(url=config.webapp_url + "?admin=1")))
    b.row(InlineKeyboardButton(text=t("adm_btn_browse"), callback_data=Nav(level="home").pack()))
    return b.as_markup()


def menu_text() -> str:
    return t("adm_menu")


@router.message(Command("admin"))
async def admin_cmd(message: Message, state: FSMContext, config: Config) -> None:
    await state.clear()
    await message.answer(menu_text(), reply_markup=menu_kb(config))


@router.message(Command("cancel"))
async def cancel_cmd(message: Message, state: FSMContext, config: Config) -> None:
    await state.clear()
    await message.answer(t("adm_cancelled"), reply_markup=menu_kb(config))


@router.callback_query(AdminAct.filter(F.action == "menu"))
async def menu_cb(cb: CallbackQuery, state: FSMContext, config: Config) -> None:
    await state.clear()
    await cb.message.answer(menu_text(), reply_markup=menu_kb(config))
    await cb.answer()


def format_stats(s: dict) -> str:
    u, c, d = s["users"], s["catalog"], s["downloads"]
    lines = [t("stats", total=u["total"], new_today=u["new_today"], new_7d=u["new_7d"], new_30d=u["new_30d"],
               active_today=u["active_today"], active_7d=u["active_7d"], d_total=d["total"], d_today=d["today"],
               d_7d=d["last_7d"], via_bot=d["via_bot"], via_webapp=d["via_webapp"], full_albums=d["full_albums"],
               artists=c["artists"], albums=c["albums"], songs=c["songs"])]
    for key, rows in (("stats_top_songs", s["top_songs"]), ("stats_top_albums", s["top_albums"])):
        if rows:
            lines += ["", t(key)]
            lines += [f"{i}. {html.escape(r['title'])} – {html.escape(r['artist_name'])} ({r['downloads']})"
                      for i, r in enumerate(rows[:5], 1)]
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
        await message.answer(t("adm_backup_failed"))


@router.message(Command("backup"))
async def backup_cmd(message: Message, bot: Bot, db: Database, config: Config) -> None:
    await _backup(message, bot, db, config, message.chat.id)


@router.callback_query(AdminAct.filter(F.action == "backup"))
async def backup_cb(cb: CallbackQuery, bot: Bot, db: Database, config: Config) -> None:
    await cb.answer(t("adm_backup_preparing"))
    await _backup(cb.message, bot, db, config, cb.from_user.id)


# ---- start message -----------------------------------------------------------------

@router.callback_query(AdminAct.filter(F.action == "start_msg"))
async def start_msg_begin(cb: CallbackQuery, callback_data: AdminAct, state: FSMContext, db: Database) -> None:
    lang = callback_data.kind if callback_data.kind in LANGS else get_lang()
    await state.set_state(EditStart.text)
    await state.update_data(lang=lang)
    _, custom = await start_template(db, lang)
    preview = await start_text(db, cb.from_user.first_name, lang)
    await cb.message.answer(t("adm_start_edit", language=lang.upper(), preview=preview,
                              state=t("adm_custom") if custom else t("adm_default")))
    await cb.answer()


@router.message(EditStart.text, Command("reset"))
async def start_msg_reset(message: Message, state: FSMContext, db: Database, config: Config) -> None:
    lang = (await state.get_data()).get("lang", get_lang())
    await db.set_setting(start_message_key(lang), None)
    await db.set_setting(START_MESSAGE_KEY, None)  # older single-language message
    await state.clear()
    await message.answer(t("adm_start_reset"), reply_markup=menu_kb(config))


@router.message(EditStart.text, F.text, ~F.text.startswith("/"))
async def start_msg_save(message: Message, state: FSMContext, db: Database, config: Config) -> None:
    lang = (await state.get_data()).get("lang", get_lang())
    await db.set_setting(start_message_key(lang), message.html_text[:3500])
    await state.clear()
    preview = await start_text(db, message.from_user.first_name, lang)
    await message.answer(t("adm_start_saved", preview=preview), reply_markup=menu_kb(config))


@router.message(EditStart.text)
async def start_msg_wrong(message: Message) -> None:
    await message.answer(t("adm_start_wrong"))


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
    b.row(InlineKeyboardButton(text=t("adm_btn_cancel"), callback_data=AdminAct(action="menu").pack()))
    return b.as_markup()


async def _ask_artist(message: Message, db: Database, kind: str, page: int = 0, edit: bool = False) -> bool:
    """Ask which artist to use. Returns False if there are no artists."""
    artists = await db.list_artists()
    if not artists:
        await message.answer(t("adm_add_artist_first"), reply_markup=InlineKeyboardMarkup(inline_keyboard=[[
            InlineKeyboardButton(text=t("adm_btn_add_artist"), callback_data=AdminAct(action="add_artist").pack())]]))
        return False
    kb = _pick_kb(artists, kind, page, lambda a: f"🎤 {a['name']}")
    if edit:
        await message.edit_reply_markup(reply_markup=kb)
    else:
        await message.answer(t("adm_choose_artist"), reply_markup=kb)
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
    await cb.message.answer(t("adm_ask_artist_name"))
    await cb.answer()


@router.message(AddArtist.name, F.text, ~F.text.startswith("/"))
async def add_artist_name(message: Message, state: FSMContext) -> None:
    await state.update_data(name=message.text.strip()[:200])
    await state.set_state(AddArtist.photo)
    await message.answer(t("adm_ask_artist_photo"))


@router.message(AddArtist.photo, F.photo | (F.text == "/skip"))
async def add_artist_photo(message: Message, state: FSMContext, db: Database, config: Config) -> None:
    data = await state.get_data()
    photo = message.photo[-1].file_id if message.photo else None
    artist_id = await db.add_artist(data["name"], photo_file_id=photo)
    await state.clear()
    text, markup = await render_artist(db, config, message.from_user.id, artist_id)
    await message.answer(t("adm_artist_added", name=html.escape(data["name"])))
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
    await message.answer(t("adm_new_album", name=html.escape(artist["name"])))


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
    await message.answer(t("adm_ask_year"))


@router.message(AddAlbum.year, F.text)
async def add_album_year(message: Message, state: FSMContext) -> None:
    text = message.text.strip()
    if text != "/skip":
        if not (text.isdigit() and 1900 <= int(text) <= 2100):
            await message.answer(t("adm_bad_year"))
            return
        await state.update_data(year=int(text))
    await state.set_state(AddAlbum.cover)
    await message.answer(t("adm_ask_cover"))


@router.message(AddAlbum.cover, F.photo | (F.text == "/skip"))
async def add_album_cover(message: Message, state: FSMContext, db: Database) -> None:
    data = await state.get_data()
    cover = message.photo[-1].file_id if message.photo else None
    album_id = await db.add_album(data["artist_id"], data["title"], data.get("year"), cover)
    await _start_songs_for(message, state, db, album_id,
                           intro=t("adm_album_created", title=html.escape(data["title"])))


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
        await message.answer(t("adm_no_albums"), reply_markup=InlineKeyboardMarkup(inline_keyboard=[[
            InlineKeyboardButton(text=t("adm_btn_add_album"), callback_data=AdminAct(action="add_album").pack())]]))
        return
    await message.answer(t("adm_choose_album"), reply_markup=_pick_kb(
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
        await message.answer(t("adm_album_not_found"))
        return
    await state.set_state(AddSongs.files)
    await state.set_data({"album_id": album_id, "before": await db.count_songs(album_id)})
    await message.answer(
        intro + t("adm_send_songs", title=html.escape(album["title"])))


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
    # Files sent together arrive at the same moment, so the track number comes from the INSERT
    # itself and nothing is counted in the shared FSM data (that would race too).
    song_id = await db.add_song(data["album_id"], title, media.file_id, media.file_unique_id,
                                getattr(media, "duration", None))
    song = await db.get_song(song_id)
    await message.reply(f"✅ {song['track_no']}. {html.escape(title)}")


@router.message(AddSongs.files, Command("done"))
async def add_songs_done(message: Message, state: FSMContext, db: Database, config: Config) -> None:
    data = await state.get_data()
    await state.clear()
    added = max(0, await db.count_songs(data["album_id"]) - data.get("before", 0))
    await message.answer(t("adm_songs_added", n=added))
    result = await render_album(db, config, message.from_user.id, data["album_id"])
    if result:
        await message.answer(result[0], reply_markup=result[1])


@router.message(AddSongs.files)
async def add_songs_wrong(message: Message) -> None:
    await message.answer(t("adm_send_audio"))


@router.message(StateFilter(AddArtist.photo, AddAlbum.cover))
async def expected_photo(message: Message) -> None:
    await message.answer(t("adm_send_photo"))


@router.message(StateFilter(AddArtist.name, AddAlbum.title))
async def expected_text(message: Message) -> None:
    await message.answer(t("adm_send_text"))


# ---- delete ------------------------------------------------------------------------

@router.callback_query(AdminAct.filter(F.action == "del"))
async def delete_ask(cb: CallbackQuery, callback_data: AdminAct, db: Database) -> None:
    kind, item_id = callback_data.kind, callback_data.id
    item = await {"artist": db.get_artist, "album": db.get_album, "song": db.get_song}[kind](item_id)
    if not item:
        await cb.answer(t("adm_already_deleted"), show_alert=True)
        return
    name = item.get("name") or item.get("title")
    kb = InlineKeyboardMarkup(inline_keyboard=[[
        InlineKeyboardButton(text=t("adm_yes_delete"), callback_data=AdminAct(action="del_ok", kind=kind, id=item_id).pack()),
        InlineKeyboardButton(text=t("adm_keep"), callback_data=AdminAct(action="del_no").pack()),
    ]])
    await cb.message.answer(t(f"adm_delete_{kind}", name=html.escape(name)), reply_markup=kb)
    await cb.answer()


@router.callback_query(AdminAct.filter(F.action == "del_no"))
async def delete_no(cb: CallbackQuery) -> None:
    await cb.message.delete()
    await cb.answer(t("adm_kept"))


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
    await cb.message.edit_text(t("adm_deleted"))
    await cb.message.answer(text, reply_markup=markup)
    await cb.answer()
