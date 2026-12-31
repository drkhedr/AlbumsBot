"""Configuration loaded from environment variables (and an optional .env file)."""

from __future__ import annotations

import hashlib
import os
from dataclasses import dataclass, field

from dotenv import load_dotenv


def _parse_ids(raw: str | None) -> frozenset[int]:
    if not raw:
        return frozenset()
    ids = set()
    for part in raw.replace(";", ",").split(","):
        part = part.strip()
        if part:
            ids.add(int(part))
    return frozenset(ids)


def _bool(raw: str | None, default: bool = False) -> bool:
    if raw is None or raw == "":
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


@dataclass(frozen=True)
class Config:
    bot_token: str
    admin_ids: frozenset[int] = field(default_factory=frozenset)
    # Public HTTPS URL where the Mini App is served (e.g. https://bot.example.com/app/).
    webapp_url: str | None = None
    # Address the built-in web server listens on.
    host: str = "0.0.0.0"
    port: int = 8080
    database_path: str = "data/albums.db"
    # Optional chat (e.g. a private channel where the bot is admin) used to store files
    # uploaded through the web admin panel. Defaults to the uploading admin's own chat.
    storage_chat_id: int | None = None
    # Use a webhook instead of long polling when set (e.g. https://bot.example.com).
    webhook_base_url: str | None = None
    webhook_secret: str | None = None
    # Lets you open the Mini App in a normal browser as this user id. Never enable in production.
    dev_user_id: int | None = None
    # Send songs with Telegram's content protection (no forwarding or saving).
    protect_content: bool = True
    # Mini App sessions (Telegram initData) older than this many seconds are rejected.
    init_data_max_age: int = 3600
    # Per-user API limits: requests per minute, and song-sending requests per minute.
    api_rate_per_minute: int = 120
    send_rate_per_minute: int = 10
    # Send the SQLite database to every admin (silently) this often. 0 disables automatic backups.
    backup_interval_hours: float = 24

    def is_admin(self, user_id: int | None) -> bool:
        return user_id is not None and user_id in self.admin_ids


def load_config() -> Config:  # noqa: C901
    load_dotenv()
    token = os.getenv("BOT_TOKEN", "").strip()
    if not token:
        raise SystemExit("BOT_TOKEN is not set. Copy .env.example to .env and fill it in.")
    webapp_url = os.getenv("WEBAPP_URL", "").strip() or None
    if webapp_url and not webapp_url.endswith("/"):
        webapp_url += "/"
    storage = os.getenv("STORAGE_CHAT_ID", "").strip()
    dev_user = os.getenv("DEV_USER_ID", "").strip()
    max_age = int(os.getenv("INIT_DATA_MAX_AGE", "3600"))
    if max_age <= 0:
        raise SystemExit("INIT_DATA_MAX_AGE must be a positive number of seconds.")
    return Config(
        bot_token=token,
        admin_ids=_parse_ids(os.getenv("ADMIN_IDS")),
        webapp_url=webapp_url,
        host=os.getenv("HOST", "0.0.0.0"),
        port=int(os.getenv("PORT", "8080")),
        database_path=os.getenv("DATABASE_PATH", "data/albums.db"),
        storage_chat_id=int(storage) if storage else None,
        webhook_base_url=(os.getenv("WEBHOOK_BASE_URL", "").strip().rstrip("/") or None),
        # Never without one: it is what proves that an update comes from Telegram.
        webhook_secret=os.getenv("WEBHOOK_SECRET", "").strip()
        or hashlib.sha256(f"albumsbot-webhook:{token}".encode()).hexdigest(),
        backup_interval_hours=float(os.getenv("BACKUP_INTERVAL_HOURS", "24") or 0),
        protect_content=_bool(os.getenv("PROTECT_CONTENT"), default=True),
        init_data_max_age=int(os.getenv("INIT_DATA_MAX_AGE", "3600")),
        api_rate_per_minute=int(os.getenv("API_RATE_PER_MINUTE", "120")),
        send_rate_per_minute=int(os.getenv("SEND_RATE_PER_MINUTE", "10")),
        dev_user_id=int(dev_user) if dev_user and _bool(os.getenv("DEV_MODE")) else None,
    )
