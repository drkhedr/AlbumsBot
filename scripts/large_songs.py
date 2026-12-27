"""Make songs over 20 MB playable in the Mini App. Run through large-songs.sh, on any Linux server.

Telegram's Bot API doesn't let bots download files over 20 MB, but its other API (MTProto) does. This
downloads each such song, cuts it into pieces and hands those to the bot on Cloudflare, which stores
them on Telegram and joins them while playing. Songs that are done are skipped, so it can be run again.

The bot keeps working meanwhile: this is a second session that asks Telegram not to send it updates.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import os
import sys
import time
import urllib.error
import urllib.request
import uuid
from urllib.parse import urlencode, urlsplit

PIECE = 19 * 1024 * 1024
RETRY_WAITS = (5, 15, 30, 60)
EXTENSIONS = {"mp3", "m4a", "mp4", "aac", "ogg", "oga", "opus", "flac", "wav"}


class ApiError(Exception):
    pass


def request(url: str, method: str = "GET", body: bytes | None = None, headers: dict | None = None) -> dict:
    """Call a JSON API, trying again when it's busy or the connection drops."""
    for wait in (*RETRY_WAITS, None):
        req = urllib.request.Request(url, data=body, method=method,
                                     headers={"User-Agent": "albumsbot-large-songs", **(headers or {})})
        try:
            with urllib.request.urlopen(req, timeout=180) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            text = e.read().decode(errors="replace")[:300]
            error, again = f"HTTP {e.code}: {text}", e.code == 429 or e.code >= 500
        except (OSError, ValueError) as e:
            error, again = type(e).__name__, True  # the address holds the bot token, so it isn't shown
        if not again or wait is None:
            raise ApiError(error)
        time.sleep(wait)
    raise AssertionError


class Bot:
    def __init__(self, token: str, admin_id: int) -> None:
        self.token, self.admin_id, self.app = token, admin_id, ""

    def telegram(self, method: str, **params) -> dict:
        return request(f"https://api.telegram.org/bot{self.token}/{method}", "POST", json.dumps(params).encode(),
                       {"Content-Type": "application/json"})["result"]

    def find_app(self) -> None:
        """The bot's address on Cloudflare is where Telegram sends its messages."""
        url = urlsplit(self.telegram("getWebhookInfo").get("url") or "")
        if url.scheme != "https":
            raise ApiError("The bot isn't connected to its Cloudflare version.")
        self.app = f"https://{url.netloc}"

    def _login(self) -> str:
        """The same signed login the Mini App sends. The bot token is what proves it."""
        data = {"auth_date": str(int(time.time())), "user": json.dumps({"id": self.admin_id, "first_name": "Admin"})}
        check = "\n".join(f"{k}={data[k]}" for k in sorted(data))
        key = hmac.new(b"WebAppData", self.token.encode(), hashlib.sha256).digest()
        return urlencode({**data, "hash": hmac.new(key, check.encode(), hashlib.sha256).hexdigest()})

    def api(self, path: str, method: str = "GET", body: bytes | None = None, content_type: str = "application/json") -> dict:
        return request(f"{self.app}/api/admin/{path}", method, body,
                       {"X-Telegram-Init-Data": self._login(), "Content-Type": content_type})

    def large_songs(self) -> list[dict]:
        songs, after = [], 0
        while after is not None:
            page = self.api(f"large-songs?after={after}")
            songs += page["songs"]
            after = page["next"]
        return songs

    def store(self, song_id: int, data: bytes, ext: str) -> None:
        parts = []
        for at in range(0, len(data), PIECE):
            piece = data[at:at + PIECE]
            boundary = uuid.uuid4().hex
            head = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{song_id}-{len(parts) + 1}.bin"\r\n'
                    "Content-Type: application/octet-stream\r\n\r\n").encode()
            body = head + piece + f"\r\n--{boundary}--\r\n".encode()
            part = self.api("pieces", "POST", body, f"multipart/form-data; boundary={boundary}")["part"]
            if part[1] != len(piece):
                raise ApiError("Telegram stored a piece with a different size")
            parts.append(part)
        self.api(f"songs/{song_id}/pieces", "PUT", json.dumps({"ext": ext, "parts": parts}).encode())


def extension(name: str | None, data: bytes) -> str:
    ext = (name or "").rsplit(".", 1)[-1].lower()
    return ext if ext in EXTENSIONS else "flac" if data[:4] == b"fLaC" else "mp3"


async def download(bot: Bot, client, file_id: str) -> tuple[bytes, str]:
    # A stored file id can be too old for MTProto. Sending the song (silently) gives a fresh message
    # to download from, which is deleted again.
    msg = bot.telegram("sendAudio", chat_id=bot.admin_id, audio=file_id, disable_notification=True)
    try:
        message = await client.get_messages(None, ids=msg["message_id"])
        if not message or not message.file:
            raise ApiError("the song wasn't found in the chat")
        data = await client.download_media(message, file=bytes)
        if not data or len(data) != message.file.size:
            raise ApiError("the download was incomplete")
        return data, extension(message.file.name, data)
    finally:
        try:
            bot.telegram("deleteMessage", chat_id=bot.admin_id, message_id=msg["message_id"])
        except ApiError as e:
            print("couldn't delete a message:", e)


async def convert(bot: Bot, client) -> tuple[int, list[str]]:
    songs = bot.large_songs()
    status = bot.telegram("sendMessage", chat_id=bot.admin_id, text=progress(0, len(songs)))
    failed: list[str] = []
    for i, song in enumerate(songs, 1):
        try:
            data, ext = await download(bot, client, song["file_id"])
            await asyncio.to_thread(bot.store, song["id"], data, ext)
        except Exception as e:  # noqa: BLE001 - one bad song mustn't stop the others
            print(f"song {song['id']}: {type(e).__name__}: {e}")
            failed.append(song["title"])
        try:
            bot.telegram("editMessageText", chat_id=bot.admin_id, message_id=status["message_id"], text=progress(i, len(songs)))
        except ApiError:
            pass
    bot.telegram("sendMessage", chat_id=bot.admin_id, text=summary(len(songs), failed))
    return len(songs) - len(failed), failed


def progress(done: int, total: int) -> str:
    return (f"🎧 جارٍ تجهيز الأغاني الكبيرة للتشغيل في التطبيق: {done} من {total}\n"
            f"Preparing large songs for playing in the app: {done} of {total}")


def summary(total: int, failed: list[str]) -> str:
    ok = total - len(failed)
    text = f"✅ يمكن الآن تشغيل {ok} من {total} أغنية كبيرة في التطبيق.\n{ok} of {total} large songs can now be played in the app."
    if failed:
        more = "\n…" if len(failed) > 30 else ""
        text += ("\n\n⚠️ لم تنجح هذه الأغاني، شغّل الأمر مرة أخرى:\nThese didn't work, run the command again:\n"
                 + "\n".join(f"• {t[:80]}" for t in failed[:30]) + more)
    return text


async def main(step: str) -> None:
    from telethon import TelegramClient

    bot = Bot(os.environ["BOT_TOKEN"].strip(), int(os.environ["ADMIN_IDS"].replace(";", ",").replace(" ", ",").split(",")[0]))
    bot.find_app()
    # receive_updates=False: messages to the bot keep going to Cloudflare only.
    client = TelegramClient(os.environ["SESSION"], int(os.environ["API_ID"]), os.environ["API_HASH"].strip(), receive_updates=False)
    await client.start(bot_token=bot.token)
    try:
        if step == "check":
            print(f"Songs over 20 MB to prepare: {len(bot.large_songs())}")
        else:
            await convert(bot, client)
    finally:
        await client.disconnect()


if __name__ == "__main__":
    try:
        asyncio.run(main(sys.argv[1]))
    except ApiError as e:
        sys.exit(f"Stopped: {e}")
