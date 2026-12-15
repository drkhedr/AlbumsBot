"""Silent SQLite backups: the database is sent to every admin as a file, without a notification sound."""

from __future__ import annotations

import asyncio
import gzip
import logging
import os
import tempfile
import time
from datetime import datetime, timezone

from aiogram import Bot
from aiogram.exceptions import TelegramAPIError
from aiogram.types import BufferedInputFile

from .config import Config
from .db import Database

log = logging.getLogger(__name__)
LAST_BACKUP_KEY = "last_backup_at"


async def make_backup(db: Database) -> tuple[str, bytes]:
    """Return (filename, gzip-compressed copy of the database)."""
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "albums.db")
        await db.backup_to(path)
        with open(path, "rb") as f:
            data = gzip.compress(f.read())
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d_%H-%M")
    return f"albums-backup-{stamp}.db.gz", data


async def send_backup(bot: Bot, db: Database, config: Config, chat_ids: list[int] | None = None) -> int:
    """Send a backup to the given chats (default: all admins). Returns how many chats received it."""
    filename, data = await make_backup(db)
    stats = await db.stats()
    c = stats["catalog"]
    caption = (f"🗄 Database backup · {stats['users']['total']} users · {c['artists']} artists · "
               f"{c['albums']} albums · {c['songs']} songs")
    sent = 0
    for chat_id in chat_ids if chat_ids is not None else sorted(config.admin_ids):
        try:
            await bot.send_document(chat_id, BufferedInputFile(data, filename), caption=caption,
                                    disable_notification=True)
            sent += 1
        except TelegramAPIError as e:
            log.warning("Backup to %s failed: %s", chat_id, e)
    await db.set_setting(LAST_BACKUP_KEY, str(int(time.time())))
    return sent


async def backup_loop(bot: Bot, db: Database, config: Config) -> None:
    """Send a backup every ``config.backup_interval_hours``; survives restarts without double-sending."""
    interval = config.backup_interval_hours * 3600
    if interval <= 0 or not config.admin_ids:
        return
    while True:
        last = int(await db.get_setting(LAST_BACKUP_KEY, "0") or 0)
        wait = last + interval - time.time()
        if wait > 0:
            await asyncio.sleep(min(wait, 3600))  # re-check hourly
            continue
        try:
            n = await send_backup(bot, db, config)
            log.info("Backup sent to %d admin(s)", n)
        except Exception:  # never let the loop die
            log.exception("Backup failed")
            await asyncio.sleep(600)
