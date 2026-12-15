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
