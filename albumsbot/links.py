"""Shareable deep links: t.me/<bot>?start=song_12 opens the bot straight on that song."""

from __future__ import annotations

import re
from urllib.parse import urlencode

from aiogram import Bot

# Set once at startup from getMe (see main.py).
BOT_USERNAME: str | None = None

PAYLOAD_RE = re.compile(r"^(song|album|artist)_(\d{1,12})$")


async def init(bot: Bot) -> None:
    global BOT_USERNAME
    BOT_USERNAME = (await bot.me()).username


def parse_payload(payload: str | None) -> tuple[str, int] | None:
    """'song_12' -> ('song', 12). Anything else -> None."""
    m = PAYLOAD_RE.match((payload or "").strip())
    return (m.group(1), int(m.group(2))) if m else None


def start_link(kind: str, item_id: int) -> str | None:
    if not BOT_USERNAME:
        return None
    return f"https://t.me/{BOT_USERNAME}?start={kind}_{item_id}"


def share_url(kind: str, item_id: int, text: str) -> str | None:
    """A t.me/share link that opens Telegram's "share to chat" picker with the deep link."""
    link = start_link(kind, item_id)
    if not link:
        return None
    return "https://t.me/share/url?" + urlencode({"url": link, "text": text})
