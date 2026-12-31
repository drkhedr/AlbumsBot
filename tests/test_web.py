"""Tests of the Mini App HTTP API with a mocked Telegram API."""

import json
import time

import pytest_asyncio
from aiogram.methods import SendAudio, SendMediaGroup, SendPhoto
from aiohttp import FormData
from aiohttp.test_utils import TestClient, TestServer

from albumsbot.web.auth import sign_init_data
from albumsbot.web.server import create_app

from .conftest import ADMIN_ID, TOKEN, USER_ID


def headers(uid):
    init = sign_init_data({"auth_date": str(int(time.time())),
                           "user": json.dumps({"id": uid, "first_name": "T", "username": f"u{uid}"})}, TOKEN)
    return {"X-Telegram-Init-Data": init}


@pytest_asyncio.fixture
async def client(config, db, bot):
    c = TestClient(TestServer(create_app(config, db, bot)))
    await c.start_server()
    yield c
    await c.close()


async def test_requires_init_data(client):
    r = await client.get("/api/artists")
    assert r.status == 401
    r = await client.get("/api/artists", headers={"X-Telegram-Init-Data": "user=1&hash=bad&auth_date=1"})
    assert r.status == 401


async def test_static_pages(client):
    r = await client.get("/app/")
    assert r.status == 200 and "telegram-web-app.js" in await r.text()
    r = await client.get("/app/static/app.js")
    assert r.status == 200


async def test_browse_and_send(client, db, session, catalog):
    h = headers(USER_ID)
    me = await (await client.get("/api/me", headers=h)).json()
    assert me["is_admin"] is False
    artists = await (await client.get("/api/artists", headers=h)).json()
    assert artists[0]["name"] == "The Band"
    artist = await (await client.get(f"/api/artists/{catalog['artist']}", headers=h)).json()
    assert len(artist["albums"]) == 2
    album = await (await client.get(f"/api/albums/{catalog['album']}", headers=h)).json()
    assert len(album["songs"]) == 12 and "file_id" not in album["songs"][0]

    r = await client.post("/api/send", headers=h, json={"song_ids": catalog["songs"][:2]})
    assert (await r.json()) == {"sent": 2}
    assert len(session.of(SendMediaGroup)[-1].media) == 2

    r = await client.post("/api/send", headers=h, json={"album_ids": [catalog["album"]]})
    assert (await r.json()) == {"sent": 12}
    stats = await db.stats()
    assert stats["downloads"]["via_webapp"] == 14 and stats["users"]["total"] == 1

    r = await client.post("/api/send", headers=h, json={})
    assert r.status == 400


async def test_admin_endpoints_forbidden_for_users(client):
    r = await client.get("/api/admin/stats", headers=headers(USER_ID))
    assert r.status == 403


async def test_admin_flow(client, db, session):
    h = headers(ADMIN_ID)
    assert (await (await client.get("/api/me", headers=h)).json())["is_admin"] is True

    form = FormData()
    form.add_field("name", "Web Artist")
    form.add_field("photo", b"\x89PNG fake", filename="a.png", content_type="image/png")
    artist_id = (await (await client.post("/api/admin/artists", headers=h, data=form)).json())["id"]
    assert session.of(SendPhoto)[-1].chat_id == ADMIN_ID  # stored in admin's chat by default
    assert (await db.get_artist(artist_id))["photo_file_id"].startswith("pho")

    r = await client.post("/api/admin/albums", headers=h, json={"artist_id": artist_id, "title": "LP", "year": 2024})
    album_id = (await r.json())["id"]

    form = FormData()
    form.add_field("album_id", str(album_id))
    form.add_field("file", b"ID3 fake mp3", filename="01 - Opening.mp3", content_type="audio/mpeg")
    r = await client.post("/api/admin/songs", headers=h, data=form)
    body = await r.json()
    assert body["title"] == "01 - Opening"
    assert session.of(SendAudio)[-1].performer == "Web Artist"
    song = (await db.list_songs(album_id))[0]
    assert song["file_id"].startswith("aud")

    r = await client.patch(f"/api/admin/songs/{song['id']}", headers=h, json={"title": "Opening", "track_no": 3})
    assert r.status == 200
    assert (await db.get_song(song["id"]))["title"] == "Opening"

    stats = await (await client.get("/api/admin/stats", headers=h)).json()
    assert stats["catalog"] == {"artists": 1, "albums": 1, "songs": 1}

    assert (await client.delete(f"/api/admin/albums/{album_id}", headers=h)).status == 200
    assert await db.list_songs(album_id) == []


async def test_bad_input_returns_400(client):
    r = await client.post("/api/admin/albums", headers=headers(ADMIN_ID), json={"title": "x"})
    assert r.status == 400


async def test_security_headers(client):
    for path in ("/app/", "/api/artists"):
        r = await client.get(path, headers=headers(USER_ID))
        csp = r.headers["Content-Security-Policy"]
        assert "frame-ancestors https://web.telegram.org" in csp and "script-src 'self' https://telegram.org" in csp
        assert r.headers["X-Content-Type-Options"] == "nosniff"
        assert r.headers["Referrer-Policy"] == "no-referrer"
    r = await client.get("/api/artists", headers=headers(USER_ID))
    assert r.headers["Cache-Control"] == "no-store"
    assert (await client.get("/api/artists")).headers["Content-Security-Policy"]  # also on errors


async def test_fonts_are_served_and_cached(client):
    r = await client.get("/app/static/fonts/plex-arabic-400.woff2")
    assert r.status == 200 and "immutable" in r.headers["Cache-Control"]
    assert (await r.read())[:4] == b"wOF2"
    r = await client.get("/app/static/fonts/nope.woff2")
    assert r.status == 404 and "Cache-Control" not in r.headers


async def test_expired_session_message(client):
    old = sign_init_data({"auth_date": str(int(time.time()) - 7200),
                          "user": json.dumps({"id": USER_ID})}, TOKEN)
    r = await client.get("/api/me", headers={"X-Telegram-Init-Data": old})
    assert r.status == 401 and (await r.json())["code"] == "expired"


async def test_no_file_ids_and_signed_covers(client, db, session):
    a = await db.add_artist("Pic", photo_file_id="secretfileid")
    h = headers(USER_ID)
    body = await (await client.get("/api/artists", headers=h)).text()
    assert "secretfileid" not in body
    url = json.loads(body)[0]["cover_url"]
    assert url.startswith(f"/api/cover/artist/{a}?s=")
    assert (await client.get(f"/api/cover/artist/{a}")).status == 404  # unsigned
    assert (await client.get(f"/api/cover/artist/{a}?s=0000")).status == 404  # forged


async def test_send_rate_limit_and_body_limits(client, catalog):
    h = headers(USER_ID)
    for _ in range(10):
        assert (await client.post("/api/send", headers=h, json={"song_ids": [catalog["songs"][0]]})).status == 200
    r = await client.post("/api/send", headers=h, json={"song_ids": [catalog["songs"][0]]})
    assert r.status == 429
    r = await client.post("/api/send", headers=headers(USER_ID + 1), json={"song_ids": list(range(500))})
    assert r.status == 400
    r = await client.post("/api/send", headers=headers(USER_ID + 2), data=b"x" * (70 * 1024),
                          skip_auto_headers=["Content-Type"])
    assert r.status == 413


async def test_admin_sorts_moves_and_deletes_songs(client, db, catalog):
    h = headers(ADMIN_ID)
    album, other, ids = catalog["album"], catalog["other_album"], catalog["songs"]

    async def order(album_id):
        return [s["id"] for s in await db.list_songs(album_id)]

    new = ids[::-1]
    assert (await client.put(f"/api/admin/albums/{album}/order", headers=h, json={"song_ids": new})).status == 200
    assert await order(album) == new
    for bad in (new[1:], new[1:] + [new[1]], new + [999]):
        assert (await client.put(f"/api/admin/albums/{album}/order", headers=h, json={"song_ids": bad})).status == 409
    r = await client.post("/api/admin/songs/move", headers=h, json={"song_ids": [ids[4], ids[2]], "album_id": other})
    assert await r.json() == {"moved": 2}
    assert await order(other) == [ids[4], ids[2]]
    assert (await client.post("/api/admin/songs/move", headers=h, json={"song_ids": [ids[0]], "album_id": 999})).status == 404
    assert (await client.post("/api/admin/songs/delete", headers=h, json={"song_ids": [ids[4], ids[0]]})).status == 200
    assert await order(other) == [ids[2]] and ids[0] not in await order(album)
    assert (await client.post("/api/admin/songs/delete", headers=h, json={"song_ids": "x"})).status == 400
    assert (await client.post("/api/admin/songs/delete", headers=headers(USER_ID), json={"song_ids": ids})).status == 403
