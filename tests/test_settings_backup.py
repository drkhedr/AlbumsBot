import gzip
import sqlite3

from aiogram.methods import SendDocument, SendMessage

from albumsbot.backup import LAST_BACKUP_KEY, send_backup
from albumsbot.config import Config
from albumsbot.keyboards import AdminAct
from albumsbot.main import build_dispatcher

from .conftest import ADMIN_ID, TOKEN, USER_ID
from .test_bot import buttons, cb_update, msg_update
from .test_web import client, headers  # noqa: F401  (fixture)


async def test_multiple_artists_show_artist_list(db, config, bot, session, catalog):
    await db.add_artist("Second Artist")
    dp = build_dispatcher(config, db)
    await dp.feed_update(bot, msg_update(USER_ID, "/start"))
    labels = [b.text for b in buttons(session.of(SendMessage)[-1])]
    assert any("The Band" in t for t in labels) and any("Second Artist" in t for t in labels)


async def test_admin_edits_start_message(db, config, bot, session, catalog):
    dp = build_dispatcher(config, db)
    await dp.feed_update(bot, cb_update(ADMIN_ID, AdminAct(action="start_msg", kind="en").pack()))
    await dp.feed_update(bot, msg_update(ADMIN_ID, "Welcome {name} to the official archive!"))
    await dp.feed_update(bot, msg_update(USER_ID, "/start"))
    start = session.of(SendMessage)[-1]
    assert start.text.startswith("Welcome U2000 to the official archive!")
    assert any("First Album" in b.text for b in buttons(start))  # albums still shown directly

    await dp.feed_update(bot, cb_update(ADMIN_ID, AdminAct(action="start_msg", kind="en").pack()))
    await dp.feed_update(bot, msg_update(ADMIN_ID, "/reset"))
    await dp.feed_update(bot, msg_update(USER_ID, "/start"))
    assert session.of(SendMessage)[-1].text.startswith("👋 Hi U2000!")


async def test_backup_is_silent_and_restorable(db, bot, session, catalog, tmp_path):
    cfg = Config(bot_token=TOKEN, admin_ids=frozenset({ADMIN_ID, 1001}))
    assert await send_backup(bot, db, cfg) == 2
    docs = session.of(SendDocument)
    assert sorted(d.chat_id for d in docs) == [ADMIN_ID, 1001]
    assert all(d.disable_notification for d in docs)
    restored = tmp_path / "restored.db"
    restored.write_bytes(gzip.decompress(docs[0].document.data))
    with sqlite3.connect(restored) as conn:
        assert conn.execute("SELECT COUNT(*) FROM songs").fetchone()[0] == 12
    assert await db.get_setting(LAST_BACKUP_KEY)


async def test_admin_backup_command(db, config, bot, session):
    dp = build_dispatcher(config, db)
    await dp.feed_update(bot, msg_update(USER_ID, "/backup"))
    assert not session.of(SendDocument)
    await dp.feed_update(bot, msg_update(ADMIN_ID, "/backup"))
    assert session.of(SendDocument)[-1].chat_id == ADMIN_ID


async def test_web_settings_and_backup(client, db, session):  # noqa: F811
    h = headers(ADMIN_ID)
    st = await (await client.get("/api/admin/settings", headers=h)).json()
    assert st["start_messages"] == st["default_start_messages"]
    r = await client.put("/api/admin/settings", headers=h, json={"lang": "ar", "start_message": "<b>أهلًا</b> {name}"})
    assert r.status == 200
    assert session.of(SendMessage)[-1].disable_notification is True  # preview
    assert await db.get_setting("start_message.ar") == "<b>أهلًا</b> {name}"
    st = await (await client.get("/api/admin/settings", headers=h)).json()
    assert st["start_messages"]["ar"] == "<b>أهلًا</b> {name}"
    assert st["start_messages"]["en"] == st["default_start_messages"]["en"]
    r = await client.put("/api/admin/settings", headers=h, json={"lang": "ar", "start_message": ""})
    assert (await r.json())["reset"] and await db.get_setting("start_message.ar") is None

    assert (await client.post("/api/admin/backup", headers=h)).status == 200
    assert session.of(SendDocument)[-1].chat_id == ADMIN_ID
    assert (await client.post("/api/admin/backup", headers=headers(USER_ID))).status == 403
