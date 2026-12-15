"""Chat interface for listeners: browse artists → albums → songs with inline keyboards."""

from __future__ import annotations

import html

from aiogram import Bot, F, Router
from aiogram.exceptions import TelegramBadRequest
from aiogram.filters.callback_data import CallbackData
from aiogram.filters import Command, CommandObject, CommandStart, StateFilter
from aiogram.types import CallbackQuery, InlineKeyboardButton, InlineKeyboardMarkup, Message
from aiogram.utils.keyboard import InlineKeyboardBuilder

from ..config import Config
from ..db import Database
from ..delivery import send_songs
from ..i18n import LANGS, detect, get_lang, set_lang, t
from ..links import parse_payload
from ..keyboards import GetAlbum, GetSong, Nav, albums_kb, artists_kb, songs_kb, webapp_button

router = Router(name="user")


async def render_home(db: Database, config: Config, user_id: int, page: int = 0) -> tuple[str, InlineKeyboardMarkup]:
    artists = await db.list_artists()
    is_admin = config.is_admin(user_id)
    if len(artists) == 1:
        return await render_artist(db, config, user_id, artists[0]["id"], page, single=True)
    if not artists:
        text = t("empty_library")
        if is_admin:
            text += "\n\n" + t("empty_library_admin")
        return text, artists_kb([], 0, config.webapp_url, is_admin)
    return t("choose_artist"), artists_kb(artists, page, config.webapp_url, is_admin)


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
    text += "\n\n" + (t("choose_album") if albums else t("no_albums"))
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
            + t("album_info", n=len(songs)))
    return text, songs_kb(album, songs, page, webapp_url=config.webapp_url, is_admin=config.is_admin(user_id))


async def _show(cb: CallbackQuery, text: str, markup: InlineKeyboardMarkup) -> None:
    try:
        await cb.message.edit_text(text, reply_markup=markup)
    except TelegramBadRequest as e:
        if "message is not modified" not in str(e):
            # e.g. the message is a photo or too old to edit: send a fresh one.
            await cb.message.answer(text, reply_markup=markup)


START_MESSAGE_KEY = "start_message"  # legacy single-language key; now start_message.<lang>


def start_message_key(lang: str) -> str:
    return f"{START_MESSAGE_KEY}.{lang}"


def default_start_message(lang: str | None = None) -> str:
    return t("start_default", lang)


async def start_template(db: Database, lang: str) -> tuple[str, bool]:
    """(template, is_custom) for a language: its own custom text, an older single custom text, or the default."""
    custom = await db.get_setting(start_message_key(lang)) or await db.get_setting(START_MESSAGE_KEY)
    return (custom, True) if custom else (default_start_message(lang), False)


async def start_text(db: Database, first_name: str | None, lang: str | None = None) -> str:
    """The admin-configurable /start greeting (HTML). ``{name}`` is replaced with the user's first name."""
    lang = lang or get_lang()
    template, _ = await start_template(db, lang)
    return template.replace("{name}", html.escape(first_name or t("there", lang)))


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
            await message.answer(t("song_gone"))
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
        await message.answer(t("link_gone"))
        return await start(message, db, config)
    await message.answer(result[0], reply_markup=result[1])


@router.message(CommandStart())
async def start(message: Message, db: Database, config: Config) -> None:
    greeting = await start_text(db, message.from_user.first_name)
    text, markup = await render_home(db, config, message.from_user.id)
    try:
        await message.answer(f"{greeting}\n\n{text}", reply_markup=markup)
    except TelegramBadRequest:  # e.g. invalid HTML in a custom message: fall back to the default
        default = default_start_message().replace("{name}", html.escape(message.from_user.first_name or t("there")))
        await message.answer(f"{default}\n\n{text}", reply_markup=markup)


@router.message(Command("help"))
async def help_cmd(message: Message, config: Config) -> None:
    text = t("help")
    if config.is_admin(message.from_user.id):
        text += t("help_admin")
    await message.answer(text)


class SetLang(CallbackData, prefix="lang"):
    lang: str  # "en" | "ar" | "auto"


@router.message(Command("language", "lang"))
async def language_cmd(message: Message) -> None:
    current = get_lang()
    b = InlineKeyboardBuilder()
    b.row(InlineKeyboardButton(text=("✅ " if current == "en" else "") + "🇬🇧 English",
                               callback_data=SetLang(lang="en").pack()),
          InlineKeyboardButton(text=("✅ " if current == "ar" else "") + "🇪🇬 العربية",
                               callback_data=SetLang(lang="ar").pack()))
    b.row(InlineKeyboardButton(text=t("lang_auto"), callback_data=SetLang(lang="auto").pack()))
    await message.answer(t("lang_prompt"), reply_markup=b.as_markup())


@router.callback_query(SetLang.filter())
async def set_language(cb: CallbackQuery, callback_data: SetLang, db: Database, config: Config) -> None:
    choice = callback_data.lang if callback_data.lang in LANGS else None
    await db.set_user_lang(cb.from_user.id, choice)
    set_lang(detect(cb.from_user.language_code, choice))
    await cb.message.edit_text(t("lang_set") if choice else t("lang_set_auto"))
    await cb.answer()
    text, markup = await render_home(db, config, cb.from_user.id)
    await cb.message.answer(text, reply_markup=markup)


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
            await cb.answer(t("album_gone"), show_alert=True)
            text, markup = await render_home(db, config, uid)
        else:
            text, markup = result
    await _show(cb, text, markup)
    await cb.answer()


@router.callback_query(GetSong.filter())
async def get_song(cb: CallbackQuery, callback_data: GetSong, db: Database, bot: Bot, config: Config) -> None:
    song = await db.get_song(callback_data.id)
    if not song:
        await cb.answer(t("song_gone"), show_alert=True)
        return
    await cb.answer(t("sending_song", title=song["title"]))
    await send_songs(bot, db, cb.from_user.id, [song], source="bot", kind="song", protect=config.protect_content)


@router.callback_query(GetAlbum.filter())
async def get_album(cb: CallbackQuery, callback_data: GetAlbum, db: Database, bot: Bot, config: Config) -> None:
    songs = await db.list_songs(callback_data.id)
    if not songs:
        await cb.answer(t("album_empty"), show_alert=True)
        return
    await cb.answer(t("sending_songs", n=len(songs)))
    await send_songs(bot, db, cb.from_user.id, songs, source="bot", kind="album", protect=config.protect_content)


async def _search(message: Message, query: str, db: Database, config: Config) -> None:
    query = query.strip()
    if len(query) < 2:
        await message.answer(t("search_short"))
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
        await message.answer(t("search_none", q=html.escape(query)))
        return
    if btn := webapp_button(config.webapp_url):
        b.row(btn)
    await message.answer(t("search_results", q=html.escape(query)), reply_markup=b.as_markup())


@router.message(Command("search"))
async def search_cmd(message: Message, db: Database, config: Config) -> None:
    query = (message.text or "").partition(" ")[2]
    await _search(message, query, db, config)


@router.message(StateFilter(None), F.chat.type == "private", F.text, ~F.text.startswith("/"))
async def search_text(message: Message, db: Database, config: Config) -> None:
    await _search(message, message.text, db, config)
