"""scripts/large_songs.py with a fake Telegram and a fake Cloudflare API."""

import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace

from albumsbot.web.auth import validate_init_data

from .conftest import ADMIN_ID, TOKEN

spec = importlib.util.spec_from_file_location("large_songs", Path(__file__).parent.parent / "scripts" / "large_songs.py")
large_songs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(large_songs)


async def test_songs_are_cut_and_registered(monkeypatch):
    monkeypatch.setattr(large_songs, "PIECE", 10)
    song = b"fLaC" + bytes(range(21))
    calls, pieces, saved = [], [], {}

    def request(url, method="GET", body=None, headers=None):
        name = url.split("/")[-1]
        calls.append(name)
        if url.startswith("https://api.telegram.org/"):
            if name == "getWebhookInfo":
                return {"result": {"url": "https://bot.example.com/telegram/webhook"}}
            return {"result": {"message_id": json.loads(body).get("audio") == "bad" and 666 or 5}}
        assert url.startswith("https://bot.example.com/api/admin/")
        assert validate_init_data(headers["X-Telegram-Init-Data"], TOKEN, 60)["id"] == ADMIN_ID
        if name == "large-songs?after=0":
            return {"songs": [{"id": 1, "title": "Broken", "file_id": "bad"}], "next": 30}
        if name == "large-songs?after=30":
            return {"songs": [{"id": 40, "title": "Good", "file_id": "good"}], "next": None}
        if method == "POST":
            data = body.split(b"\r\n\r\n", 1)[1].rsplit(b"\r\n--", 1)[0]
            pieces.append(data)
            return {"part": [f"p{len(pieces)}", len(data)]}
        saved[url.split("/")[-2]] = json.loads(body)
        return {"ok": True}

    class Client:
        async def get_messages(self, entity, ids):
            return None if ids == 666 else SimpleNamespace(file=SimpleNamespace(size=len(song), name="x.flac"))

        async def download_media(self, message, file):
            return song

    monkeypatch.setattr(large_songs, "request", request)
    bot = large_songs.Bot(TOKEN, ADMIN_ID)
    bot.find_app()
    assert await large_songs.convert(bot, Client()) == (1, ["Broken"])
    assert b"".join(pieces) == song and [len(p) for p in pieces] == [10, 10, 5]
    assert saved == {"40": {"ext": "flac", "parts": [["p1", 10], ["p2", 10], ["p3", 5]]}}
    assert calls.count("deleteMessage") == 2  # the helper messages don't stay in the chat


def test_extension():
    assert large_songs.extension("A.FLAC", b"") == "flac"
    assert large_songs.extension(None, b"fLaC1") == "flac"
    assert large_songs.extension("noname", b"ID3") == "mp3"
