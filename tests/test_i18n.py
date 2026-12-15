"""Arabic/English: auto-detection from Telegram's language_code, manual switch, Mini App API."""

import datetime as dt
import itertools
import json
import time

from aiogram.methods import EditMessageText, SendMessage
from aiogram.types import CallbackQuery, Chat, Message, Update, User

from albumsbot.handlers.user import SetLang
from albumsbot.i18n import STRINGS, detect, t
from albumsbot.main import build_dispatcher
from albumsbot.web.auth import sign_init_data

from .conftest import TOKEN, USER_ID
from .test_web import client  # noqa: F401  (fixture)

_ids = itertools.count(5000)


def _user(uid, lang):
    return User(id=uid, is_bot=False, first_name=f"U{uid}", language_code=lang)


def msg(uid, text, lang=None):
    m = Message(message_id=next(_ids), date=dt.datetime.now(), chat=Chat(id=uid, type="private"),
                from_user=_user(uid, lang), text=text)
    return Update(update_id=next(_ids), message=m)


def cb(uid, data, lang=None):
    m = Message(message_id=next(_ids), date=dt.datetime.now(), chat=Chat(id=uid, type="private"), text="x")
    return Update(update_id=next(_ids), callback_query=CallbackQuery(
        id=str(next(_ids)), from_user=_user(uid, lang), chat_instance="ci", message=m, data=data))


def hdr(uid, lang=None):
    user = {"id": uid, "first_name": "T"}
    if lang:
        user["language_code"] = lang
    return {"X-Telegram-Init-Data": sign_init_data({"auth_date": str(int(time.time())), "user": json.dumps(user)}, TOKEN)}


def test_detect_and_catalogues_match():
    assert detect("ar") == "ar" and detect("ar-EG") == "ar"
    assert detect("en-US") == "en" and detect("fr") == "en" and detect(None) == "en"
    assert detect("ar", saved="en") == "en" and detect("en", saved="ar") == "ar"
    assert set(STRINGS["en"]) == set(STRINGS["ar"])  # every string has both translations


async def test_arabic_user_gets_arabic_start(db, config, bot, session, catalog):
    dp = build_dispatcher(config, db)
    await dp.feed_update(bot, msg(USER_ID, "/start", "ar"))
    assert session.of(SendMessage)[-1].text.startswith("👋 أهلًا U2000")
    await dp.feed_update(bot, msg(USER_ID + 1, "/start", "de"))
    assert session.of(SendMessage)[-1].text.startswith("👋 Hi U2001")


async def test_language_switch_persists(db, config, bot, session, catalog):
    dp = build_dispatcher(config, db)
    await dp.feed_update(bot, msg(USER_ID, "/language", "en"))
    assert session.of(SendMessage)[-1].text == t("lang_prompt", "en")
    await dp.feed_update(bot, cb(USER_ID, SetLang(lang="ar").pack(), "en"))
    assert session.of(EditMessageText)[-1].text == t("lang_set", "ar")
    assert await db.get_user_lang(USER_ID) == "ar"
    await dp.feed_update(bot, msg(USER_ID, "/start", "en"))  # saved choice beats Telegram's language
    assert session.of(SendMessage)[-1].text.startswith("👋 أهلًا")
    await dp.feed_update(bot, cb(USER_ID, SetLang(lang="auto").pack(), "en"))
    assert await db.get_user_lang(USER_ID) is None
    await dp.feed_update(bot, msg(USER_ID, "/start", "en"))
    assert session.of(SendMessage)[-1].text.startswith("👋 Hi")


async def test_per_language_start_message(db, config, bot, session, catalog):
    await db.set_setting("start_message.ar", "مرحبًا {name}")
    dp = build_dispatcher(config, db)
    await dp.feed_update(bot, msg(USER_ID, "/start", "ar"))
    assert session.of(SendMessage)[-1].text.startswith("مرحبًا U2000")
    await dp.feed_update(bot, msg(USER_ID + 1, "/start", "en"))
    assert session.of(SendMessage)[-1].text.startswith("👋 Hi")


async def test_web_language(client, db):  # noqa: F811
    me = await (await client.get("/api/me", headers=hdr(USER_ID, "ar"))).json()
    assert me["lang"] == "ar" and me["lang_choice"] == "auto"
    r = await client.put("/api/me/lang", headers=hdr(USER_ID, "ar"), json={"lang": "en"})
    assert r.status == 200 and await db.get_user_lang(USER_ID) == "en"
    me = await (await client.get("/api/me", headers=hdr(USER_ID, "ar"))).json()
    assert me["lang"] == "en" and me["lang_choice"] == "en"
    assert (await client.put("/api/me/lang", headers=hdr(USER_ID), json={"lang": "xx"})).status == 400
    await client.put("/api/me/lang", headers=hdr(USER_ID), json={"lang": "auto"})
    assert await db.get_user_lang(USER_ID) is None
