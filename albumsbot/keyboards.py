"""Inline keyboards and callback data used by the chat interface."""

from __future__ import annotations

from aiogram.filters.callback_data import CallbackData
from aiogram.types import InlineKeyboardButton, InlineKeyboardMarkup, WebAppInfo
from aiogram.utils.keyboard import InlineKeyboardBuilder

from .i18n import t
from .links import share_url

PAGE_SIZE = 8


class Nav(CallbackData, prefix="nav"):
    level: str  # "home" | "artist" | "album"
    id: int = 0
    page: int = 0


class GetSong(CallbackData, prefix="song"):
    id: int


class GetAlbum(CallbackData, prefix="all"):
    id: int


class AdminAct(CallbackData, prefix="adm"):
    action: str  # menu | stats | add_artist | add_album | add_songs | pick | del | del_ok
    kind: str = ""  # artist | album | song
    id: int = 0
    page: int = 0


def _paginate(builder: InlineKeyboardBuilder, total: int, page: int, make_cb) -> None:
    pages = (total + PAGE_SIZE - 1) // PAGE_SIZE
    if pages <= 1:
        return
    row = []
    if page > 0:
        row.append(InlineKeyboardButton(text="◀️", callback_data=make_cb(page - 1).pack()))
    row.append(InlineKeyboardButton(text=f"{page + 1}/{pages}", callback_data="noop"))
    if page < pages - 1:
        row.append(InlineKeyboardButton(text="▶️", callback_data=make_cb(page + 1).pack()))
    builder.row(*row)


def webapp_button(webapp_url: str | None, path: str = "") -> InlineKeyboardButton | None:
    if not webapp_url:
        return None
    return InlineKeyboardButton(text=t("btn_open_app"), web_app=WebAppInfo(url=webapp_url + path))


def artists_kb(artists: list[dict], page: int, webapp_url: str | None, is_admin: bool) -> InlineKeyboardMarkup:
    b = InlineKeyboardBuilder()
    for a in artists[page * PAGE_SIZE:(page + 1) * PAGE_SIZE]:
        b.row(InlineKeyboardButton(text=f"🎤 {a['name']} ({a['album_count']})",
                                   callback_data=Nav(level="artist", id=a["id"]).pack()))
    _paginate(b, len(artists), page, lambda p: Nav(level="home", page=p))
    if btn := webapp_button(webapp_url):
        b.row(btn)
    if is_admin:
        b.row(InlineKeyboardButton(text=t("btn_admin_panel"), callback_data=AdminAct(action="menu").pack()))
    return b.as_markup()


def albums_kb(artist: dict, albums: list[dict], page: int, *, show_back: bool, webapp_url: str | None,
              is_admin: bool) -> InlineKeyboardMarkup:
    b = InlineKeyboardBuilder()
    for al in albums[page * PAGE_SIZE:(page + 1) * PAGE_SIZE]:
        year = f" · {al['year']}" if al.get("year") else ""
        b.row(InlineKeyboardButton(text=f"💿 {al['title']}{year} ({al['song_count']})",
                                   callback_data=Nav(level="album", id=al["id"]).pack()))
    _paginate(b, len(albums), page, lambda p: Nav(level="artist", id=artist["id"], page=p))
    if is_admin:
        b.row(InlineKeyboardButton(text=t("btn_delete_artist"),
                                   callback_data=AdminAct(action="del", kind="artist", id=artist["id"]).pack()))
    nav = []
    if show_back:
        nav.append(InlineKeyboardButton(text=t("btn_back_artists"), callback_data=Nav(level="home").pack()))
    if btn := webapp_button(webapp_url, f"?artist={artist['id']}"):
        nav.append(btn)
    if nav:
        b.row(*nav)
    if is_admin and not show_back:
        b.row(InlineKeyboardButton(text=t("btn_admin_panel"), callback_data=AdminAct(action="menu").pack()))
    return b.as_markup()


def songs_kb(album: dict, songs: list[dict], page: int, *, webapp_url: str | None,
             is_admin: bool) -> InlineKeyboardMarkup:
    b = InlineKeyboardBuilder()
    if songs:
        b.row(InlineKeyboardButton(text=t("btn_get_all", n=len(songs)),
                                   callback_data=GetAlbum(id=album["id"]).pack()))
    for s in songs[page * PAGE_SIZE:(page + 1) * PAGE_SIZE]:
        b.row(InlineKeyboardButton(text=f"{s['track_no']}. {s['title']}",
                                   callback_data=GetSong(id=s["id"]).pack()))
        if is_admin:
            b.add(InlineKeyboardButton(text="🗑", callback_data=AdminAct(action="del", kind="song", id=s["id"]).pack()))
    _paginate(b, len(songs), page, lambda p: Nav(level="album", id=album["id"], page=p))
    if is_admin:
        b.row(InlineKeyboardButton(text=t("btn_add_songs"),
                                   callback_data=AdminAct(action="pick", kind="songs_album", id=album["id"]).pack()),
              InlineKeyboardButton(text=t("btn_delete_album"),
                                   callback_data=AdminAct(action="del", kind="album", id=album["id"]).pack()))
    if url := share_url("album", album["id"], f"💿 {album['title']}"):
        b.row(InlineKeyboardButton(text=t("btn_share_album"), url=url))
    nav = [InlineKeyboardButton(text=t("btn_back_albums"), callback_data=Nav(level="artist", id=album["artist_id"]).pack())]
    if btn := webapp_button(webapp_url, f"?album={album['id']}"):
        nav.append(btn)
    b.row(*nav)
    return b.as_markup()
