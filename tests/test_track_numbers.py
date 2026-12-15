"""Songs sent to the bot together are handled at the same moment; each must still get its own number."""

import asyncio

from aiogram.methods import SendMessage
from aiogram.types import Audio

from albumsbot.db import Database
from albumsbot.i18n import t
from albumsbot.keyboards import AdminAct
from albumsbot.main import build_dispatcher

from .conftest import ADMIN_ID
from .test_bot import cb_update, msg_update


async def test_songs_sent_at_once_get_distinct_numbers(db, config, bot, session, catalog):
    album = catalog["other_album"]
    dp = build_dispatcher(config, db)
    await dp.feed_update(bot, cb_update(ADMIN_ID, AdminAct(action="pick", kind="songs_album", id=album).pack()))
    audios = [Audio(file_id=f"x{i}", file_unique_id=f"ux{i}", duration=60, title=f"T{i}") for i in range(1, 9)]
    await asyncio.gather(*(dp.feed_update(bot, msg_update(ADMIN_ID, audio=a)) for a in audios))
    await dp.feed_update(bot, msg_update(ADMIN_ID, "/done"))

    numbers = sorted(s["track_no"] for s in await db.list_songs(album))
    assert numbers == list(range(1, 9))
    assert any(m.text.startswith("✅ 8.") for m in session.of(SendMessage))
    assert any(m.text == t("adm_songs_added", "en", n=8) for m in session.of(SendMessage))  # "/done" count


async def test_existing_duplicate_numbers_are_repaired(tmp_path):
    path = str(tmp_path / "bot.db")
    d = Database(path)
    await d.connect()
    artist = await d.add_artist("A")
    broken, fine = await d.add_album(artist, "Broken", None), await d.add_album(artist, "Fine", None)
    for i in range(3):
        await d.add_song(broken, f"B{i}", f"b{i}", track_no=1)
    await d.add_song(fine, "F1", "f1", track_no=5)
    await d.add_song(fine, "F2", "f2", track_no=9)
    await d.close()

    d = Database(path)
    await d.connect()
    assert [(s["title"], s["track_no"]) for s in await d.list_songs(broken)] == [("B0", 1), ("B1", 2), ("B2", 3)]
    assert [s["track_no"] for s in await d.list_songs(fine)] == [5, 9]  # untouched
    await d.close()
