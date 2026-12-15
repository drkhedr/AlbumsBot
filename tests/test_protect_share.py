import dataclasses
from urllib.parse import parse_qs, urlparse

from aiogram.methods import SendAudio, SendMediaGroup, SendMessage

from albumsbot.keyboards import GetAlbum, GetSong, Nav
from albumsbot.links import parse_payload
from albumsbot.main import build_dispatcher

from .conftest import USER_ID
from .test_bot import buttons, cb_update, msg_update
from .test_web import client, headers  # noqa: F401


def _shared_link(button) -> str:
    return parse_qs(urlparse(button.url).query)["url"][0]


def test_parse_payload():
    assert parse_payload("song_12") == ("song", 12)
    assert parse_payload("album_3") == ("album", 3)
    assert parse_payload("song_x") is None and parse_payload("evil_1") is None and parse_payload(None) is None


async def test_songs_are_protected_with_share_buttons(db, config, bot, session, catalog):
    dp = build_dispatcher(config, db)
    await dp.feed_update(bot, cb_update(USER_ID, GetSong(id=catalog["songs"][0]).pack()))
    audio = session.of(SendAudio)[-1]
    assert audio.protect_content is True
    share = [b for b in buttons(audio) if b.url][0]
    assert _shared_link(share) == f"https://t.me/AlbumsTestBot?start=song_{catalog['songs'][0]}"

    await dp.feed_update(bot, cb_update(USER_ID, GetAlbum(id=catalog["album"]).pack()))
    assert all(g.protect_content for g in session.of(SendMediaGroup))
    note = session.of(SendMessage)[-1]
    assert "can't be forwarded" in note.text
    assert _shared_link(buttons(note)[0]) == f"https://t.me/AlbumsTestBot?start=album_{catalog['album']}"


async def test_album_view_has_share_button(db, config, bot, session, catalog):
    dp = build_dispatcher(config, db)
    await dp.feed_update(bot, msg_update(USER_ID, f"/start album_{catalog['album']}"))
    album_msg = session.of(SendMessage)[-1]
    assert "First Album" in album_msg.text
    assert any(b.url and "start%3Dalbum_" in b.url for b in buttons(album_msg))


async def test_deep_link_to_song_sends_it(db, config, bot, session, catalog):
    dp = build_dispatcher(config, db)
    await dp.feed_update(bot, msg_update(USER_ID, f"/start song_{catalog['songs'][2]}"))
    assert session.of(SendAudio)[-1].audio == "file3"
    assert (await db.stats())["downloads"]["total"] == 1


async def test_bad_deep_links_fall_back_to_home(db, config, bot, session, catalog):
    dp = build_dispatcher(config, db)
    await dp.feed_update(bot, msg_update(USER_ID, "/start song_99999"))
    texts = [m.text for m in session.of(SendMessage)]
    assert any("no longer available" in t for t in texts)
    assert any(b.callback_data == Nav(level="album", id=catalog["album"]).pack()
               for b in buttons(session.of(SendMessage)[-1]))
    await dp.feed_update(bot, msg_update(USER_ID, "/start whatever"))
    assert "👋" in session.of(SendMessage)[-1].text
    assert not session.of(SendAudio)


async def test_protection_can_be_turned_off(db, config, bot, session, catalog):
    dp = build_dispatcher(dataclasses.replace(config, protect_content=False), db)
    await dp.feed_update(bot, cb_update(USER_ID, GetSong(id=catalog["songs"][0]).pack()))
    assert session.of(SendAudio)[-1].protect_content is False


async def test_webapp_share_info(client, session, catalog):  # noqa: F811
    h = headers(USER_ID)
    assert (await (await client.get("/api/me", headers=h)).json())["bot_username"] == "AlbumsTestBot"
    song = await (await client.get(f"/api/songs/{catalog['songs'][1]}", headers=h)).json()
    assert song["album_id"] == catalog["album"] and "file_id" not in song
    assert (await client.get("/api/songs/9999", headers=h)).status == 404
    await client.post("/api/send", headers=h, json={"song_ids": [catalog["songs"][1]]})
    assert session.of(SendAudio)[-1].protect_content is True


async def test_public_bot_info_needs_no_login(client):  # noqa: F811
    r = await client.get("/api/public/bot")
    assert r.status == 200 and (await r.json()) == {"bot_username": "AlbumsTestBot"}
    assert (await client.get("/api/me")).status == 401
