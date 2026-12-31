from aiogram.methods import SendDocument, SendMessage
from aiogram.types import Chat

from albumsbot.config import load_config
from albumsbot.keyboards import AdminAct
from albumsbot.main import build_dispatcher

from .conftest import ADMIN_ID, TOKEN, USER_ID
from .test_bot import cb_update, msg_update
from .test_web import client, headers  # noqa: F401  (fixture)

GROUP = Chat(id=-100500, type="supergroup")


async def test_admin_panel_is_private(db, config, bot, session, catalog):
    dp = build_dispatcher(config, db)
    for command in ("/admin", "/stats", "/backup"):
        u = msg_update(ADMIN_ID, command)
        await dp.feed_update(bot, u.model_copy(update={"message": u.message.model_copy(update={"chat": GROUP})}))
    u = cb_update(ADMIN_ID, AdminAct(action="stats").pack())
    message = u.callback_query.message.model_copy(update={"chat": GROUP})
    await dp.feed_update(bot, u.model_copy(update={"callback_query": u.callback_query.model_copy(update={"message": message})}))
    assert not session.of(SendMessage) and not session.of(SendDocument)
    await dp.feed_update(bot, msg_update(ADMIN_ID, "/backup"))
    assert session.of(SendDocument)


def test_webhook_always_has_a_secret(monkeypatch):
    monkeypatch.setenv("BOT_TOKEN", TOKEN)
    monkeypatch.setenv("WEBHOOK_SECRET", "")
    made = load_config().webhook_secret
    assert len(made) == 64 and TOKEN not in made
    monkeypatch.setenv("WEBHOOK_SECRET", "mine")
    assert load_config().webhook_secret == "mine"


async def test_listener_requests_need_a_length(client):  # noqa: F811
    async def body():
        yield b'{"lang": "en"}'
    res = await client.put("/api/me/lang", data=body(), headers=headers(USER_ID))
    assert res.status == 411
