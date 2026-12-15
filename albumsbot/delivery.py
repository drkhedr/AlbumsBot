"""Sending songs to users. Shared by the inline-keyboard bot and the Mini App API."""

from __future__ import annotations

import asyncio

from aiogram import Bot
from aiogram.exceptions import TelegramRetryAfter
from aiogram.types import InputMediaAudio

from .db import Database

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


async def send_songs(bot: Bot, db: Database, chat_id: int, songs: list[dict], *,
                     source: str, kind: str) -> int:
    """Send songs as audio (grouped 10 per message when there are several). Returns count sent."""
    if not songs:
        return 0
    if len(songs) == 1:
        s = songs[0]
        await _retry(lambda: bot.send_audio(chat_id, s["file_id"], caption=s["title"]))
    else:
        for i, group in enumerate(chunks(songs, MEDIA_GROUP_SIZE)):
            if i:
                await asyncio.sleep(1.0)  # stay well under flood limits
            if len(group) == 1:
                await _retry(lambda g=group: bot.send_audio(chat_id, g[0]["file_id"], caption=g[0]["title"]))
            else:
                media = [InputMediaAudio(media=s["file_id"], caption=s["title"]) for s in group]
                await _retry(lambda m=media: bot.send_media_group(chat_id, m))
    await db.log_downloads(chat_id, songs, source=source, kind=kind)
    return len(songs)
