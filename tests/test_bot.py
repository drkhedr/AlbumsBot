"""End-to-end tests of the chat interface: real dispatcher, mocked Telegram API."""

import datetime as dt
import itertools

from aiogram.methods import EditMessageText, SendAudio, SendMediaGroup, SendMessage
from aiogram.types import Audio, CallbackQuery, Chat, Message, Update, User

from albumsbot.keyboards import AdminAct, GetAlbum, GetSong, Nav
from albumsbot.main import build_dispatcher

from .conftest import ADMIN_ID, USER_ID

_ids = itertools.count(100)


def _user(uid):
    return User(id=uid, is_bot=False, first_name=f"U{uid}", username=f"user{uid}")


def msg_update(uid, text=None, **kw):
    m = Message(message_id=next(_ids), date=dt.datetime.now(), chat=Chat(id=uid, type="private"),
                from_user=_user(uid), text=text, **kw)
    return Update(update_id=next(_ids), message=m)


def cb_update(uid, data):
    m = Message(message_id=next(_ids), date=dt.datetime.now(), chat=Chat(id=uid, type="private"), text="x")
    return Update(update_id=next(_ids), callback_query=CallbackQuery(
        id=str(next(_ids)), from_user=_user(uid), chat_instance="ci", message=m, data=data))


def buttons(method):
    return [b for row in method.reply_markup.inline_keyboard for b in row]


async def test_start_single_artist_shows_albums(db, config, bot, session, catalog):
    dp = build_dispatcher(config, db)
    await dp.feed_update(bot, msg_update(USER_ID, "/start"))
    last = session.of(SendMessage)[-1]
    texts = [b.text for b in buttons(last)]
    assert any("First Album" in t for t in texts)
    assert any(b.web_app for b in buttons(last))  # Mini App button present
    assert not any("Admin" in t for t in texts)  # regular user
    assert (await db.stats())["users"]["total"] == 1


async def test_browse_and_get_song_and_album(db, config, bot, session, catalog):
    dp = build_dispatcher(config, db)
    await dp.feed_update(bot, cb_update(USER_ID, Nav(level="album", id=catalog["album"]).pack()))
    edit = session.of(EditMessageText)[-1]
    labels = [b.text for b in buttons(edit)]
    assert labels[0] == "⬇️ Get all 12 songs"
    assert "▶️" in labels  # paginated (12 > 8)

    await dp.feed_update(bot, cb_update(USER_ID, GetSong(id=catalog["songs"][0]).pack()))
    assert session.of(SendAudio)[-1].audio == "file1"

    await dp.feed_update(bot, cb_update(USER_ID, GetAlbum(id=catalog["album"]).pack()))
    groups = session.of(SendMediaGroup)
    assert [len(g.media) for g in groups] == [10, 2]
    assert [m.media for m in groups[1].media] == ["file11", "file12"]
    stats = await db.stats()
    assert stats["downloads"]["total"] == 13
    assert stats["downloads"]["via_bot"] == 13


async def test_search(db, config, bot, session, catalog):
    dp = build_dispatcher(config, db)
    await dp.feed_update(bot, msg_update(USER_ID, "song 12"))
    last = session.of(SendMessage)[-1]
    assert any("Song 12" in b.text for b in buttons(last))


async def test_non_admin_cannot_use_admin(db, config, bot, session, catalog):
    dp = build_dispatcher(config, db)
    await dp.feed_update(bot, msg_update(USER_ID, "/admin"))
    assert not any("Admin panel" in (m.text or "") for m in session.of(SendMessage))
    await dp.feed_update(bot, cb_update(USER_ID, AdminAct(action="del_ok", kind="artist", id=catalog["artist"]).pack()))
    assert await db.get_artist(catalog["artist"]) is not None


async def test_admin_adds_artist_album_and_songs(db, config, bot, session):
    dp = build_dispatcher(config, db)
    await dp.feed_update(bot, msg_update(ADMIN_ID, "/admin"))
    assert "Admin panel" in session.of(SendMessage)[-1].text

    await dp.feed_update(bot, cb_update(ADMIN_ID, AdminAct(action="add_artist").pack()))
    await dp.feed_update(bot, msg_update(ADMIN_ID, "New Artist"))
    await dp.feed_update(bot, msg_update(ADMIN_ID, "/skip"))
    artists = await db.list_artists()
    assert [a["name"] for a in artists] == ["New Artist"]

    await dp.feed_update(bot, cb_update(ADMIN_ID, AdminAct(action="add_album").pack()))  # single artist → no picker
    await dp.feed_update(bot, msg_update(ADMIN_ID, "Debut"))
    await dp.feed_update(bot, msg_update(ADMIN_ID, "1999"))
    await dp.feed_update(bot, msg_update(ADMIN_ID, "/skip"))
    albums = await db.list_albums(artists[0]["id"])
    assert albums[0]["title"] == "Debut" and albums[0]["year"] == 1999

    for i, title in enumerate(["Intro", "Hit"], 1):
        audio = Audio(file_id=f"af{i}", file_unique_id=f"au{i}", duration=100, title=title)
        await dp.feed_update(bot, msg_update(ADMIN_ID, audio=audio))
    await dp.feed_update(bot, msg_update(ADMIN_ID, "/done"))
    songs = await db.list_songs(albums[0]["id"])
    assert [(s["track_no"], s["title"], s["file_id"]) for s in songs] == [(1, "Intro", "af1"), (2, "Hit", "af2")]

    # delete a song through the confirm flow
    await dp.feed_update(bot, cb_update(ADMIN_ID, AdminAct(action="del_ok", kind="song", id=songs[0]["id"]).pack()))
    assert len(await db.list_songs(albums[0]["id"])) == 1
