"""Sending songs to users. Shared by the inline-keyboard bot and the Mini App API."""

from __future__ import annotations

import asyncio

from aiogram import Bot
from aiogram.exceptions import TelegramRetryAfter
from aiogram.types import InlineKeyboardButton, InlineKeyboardMarkup, InputMediaAudio

from .db import Database
from .keyboards import Nav
from .links import share_url

MEDIA_GROUP_SIZE = 10  # Telegram's limit for one album message


def chunks(items: list, size: int) -> list[list]:
    return [items[i:i + size] for i in range(0, len(items), size)]


async def _retry(coro_factory):
    for _ in range(3):
        try:
            return await coro_factory()
        except TelegramRetryAfter as e:
            await asyncio.sleep(e.retry_after + 1)
    return await coro_factory()


def _song_markup(song: dict) -> InlineKeyboardMarkup | None:
    rows = []
    if url := share_url("song", song["id"], f"🎵 {song['title']}"):
        rows.append([InlineKeyboardButton(text="🔗 Share this song", url=url)])
    rows.append([InlineKeyboardButton(text="💿 Open album", callback_data=Nav(level="album", id=song["album_id"]).pack())])
    return InlineKeyboardMarkup(inline_keyboard=rows)


async def send_songs(bot: Bot, db: Database, chat_id: int, songs: list[dict], *,
                     source: str, kind: str, protect: bool = True) -> int:
    """Send songs as audio (grouped 10 per message when there are several). Returns count sent.

    With ``protect`` (the default) Telegram prevents forwarding and saving the files; users share
    the deep link from the "Share" button instead.
    """
    if not songs:
        return 0
    if len(songs) == 1:
        s = songs[0]
        await _retry(lambda: bot.send_audio(chat_id, s["file_id"], caption=s["title"], protect_content=protect,
                                            reply_markup=_song_markup(s)))
    else:
        for i, group in enumerate(chunks(songs, MEDIA_GROUP_SIZE)):
            if i:
                await asyncio.sleep(1.0)  # stay well under flood limits
            if len(group) == 1:
                await _retry(lambda g=group: bot.send_audio(chat_id, g[0]["file_id"], caption=g[0]["title"],
                                                            protect_content=protect))
            else:
                media = [InputMediaAudio(media=s["file_id"], caption=s["title"]) for s in group]
                await _retry(lambda m=media: bot.send_media_group(chat_id, m, protect_content=protect))
        await _send_share_note(bot, chat_id, songs, kind, protect)
    await db.log_downloads(chat_id, songs, source=source, kind=kind)
    return len(songs)


async def _send_share_note(bot: Bot, chat_id: int, songs: list[dict], kind: str, protect: bool) -> None:
    """After several songs: one message with share buttons (media groups can't carry buttons)."""
    album_ids = list(dict.fromkeys(s["album_id"] for s in songs))
    rows = []
    for album_id in album_ids[:5]:
        if url := share_url("album", album_id, "💿 Listen to this album"):
            label = "🔗 Share this album" if len(album_ids) == 1 else f"🔗 Share album {len(rows) + 1}"
            rows.append([InlineKeyboardButton(text=label, url=url)])
    text = f"✅ Sent {len(songs)} songs."
    if protect:
        text += "\n🔒 These files can't be forwarded or saved. To share them, use the link below."
    if rows or protect:
        await _retry(lambda: bot.send_message(chat_id, text, disable_notification=True,
                                               reply_markup=InlineKeyboardMarkup(inline_keyboard=rows) if rows else None))
