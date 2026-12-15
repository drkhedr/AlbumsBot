from __future__ import annotations

import datetime as dt
import io
import itertools
from typing import Any

import pytest
import pytest_asyncio
from aiogram import Bot
from aiogram.client.default import DefaultBotProperties
from aiogram.client.session.base import BaseSession
from aiogram.enums import ParseMode
from aiogram.methods import (AnswerCallbackQuery, EditMessageText, SendAudio, SendDocument, SendMediaGroup,
                             SendMessage, SendPhoto, TelegramMethod)
from aiogram.types import Audio, Chat, Message, PhotoSize

from albumsbot.config import Config
from albumsbot.db import Database

TOKEN = "123456:TEST-token_abc"
ADMIN_ID = 1000
USER_ID = 2000

_ids = itertools.count(1)


def _msg(chat_id: int, **kw: Any) -> Message:
    return Message(message_id=next(_ids), date=dt.datetime.now(), chat=Chat(id=chat_id, type="private"), **kw)


class MockSession(BaseSession):
    """Records every Bot API call and returns plausible results without touching the network."""

    def __init__(self) -> None:
        super().__init__()
        self.calls: list[TelegramMethod] = []

    async def make_request(self, bot: Bot, method: TelegramMethod, timeout: int | None = None) -> Any:
        self.calls.append(method)
        if isinstance(method, (SendMessage, EditMessageText)):
            return _msg(int(method.chat_id or 0), text=method.text)
        if isinstance(method, SendAudio):
            n = next(_ids)
            return _msg(int(method.chat_id), audio=Audio(file_id=f"aud{n}", file_unique_id=f"u{n}", duration=180))
        if isinstance(method, SendMediaGroup):
            return [_msg(int(method.chat_id)) for _ in method.media]
        if isinstance(method, SendPhoto):
            n = next(_ids)
            return _msg(int(method.chat_id), photo=[PhotoSize(file_id=f"pho{n}", file_unique_id=f"p{n}", width=1, height=1)])
        if isinstance(method, SendDocument):
            return _msg(int(method.chat_id))
        if isinstance(method, AnswerCallbackQuery):
            return True
        return True

    async def close(self) -> None:
        pass

    async def stream_content(self, *args, **kwargs):  # pragma: no cover
        yield b""

    def of(self, kind: type) -> list:
        return [c for c in self.calls if isinstance(c, kind)]


@pytest.fixture
def config() -> Config:
    return Config(bot_token=TOKEN, admin_ids=frozenset({ADMIN_ID}), webapp_url="https://example.com/app/")


@pytest_asyncio.fixture
async def db():
    d = Database(":memory:")
    await d.connect()
    yield d
    await d.close()


@pytest.fixture
def session() -> MockSession:
    return MockSession()


@pytest.fixture
def bot(session: MockSession) -> Bot:
    return Bot(TOKEN, session=session, default=DefaultBotProperties(parse_mode=ParseMode.HTML))


@pytest_asyncio.fixture
async def catalog(db: Database) -> dict:
    artist = await db.add_artist("The Band")
    album = await db.add_album(artist, "First Album", 2020)
    songs = [await db.add_song(album, f"Song {i}", f"file{i}") for i in range(1, 13)]
    other = await db.add_album(artist, "Second", None)
    return {"artist": artist, "album": album, "songs": songs, "other_album": other}


@pytest.fixture(autouse=True)
def _detach_routers():
    """Module-level routers can only belong to one dispatcher; free them between tests."""
    from albumsbot.handlers import admin, user
    yield
    for r in (admin.router, user.router):
        r._parent_router = None


@pytest.fixture(autouse=True)
def _bot_username():
    from albumsbot import links
    links.BOT_USERNAME = "AlbumsTestBot"
    yield
    links.BOT_USERNAME = None
