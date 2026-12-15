"""Validation of Telegram Mini App init data.

See https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
"""

from __future__ import annotations

import hashlib
import hmac
import json
import time
from urllib.parse import parse_qsl, urlencode

# Allowed clock difference between Telegram and this server for auth_date in the future.
MAX_CLOCK_SKEW = 60
MAX_INIT_DATA_LENGTH = 8192


class InvalidInitData(Exception):
    pass


class ExpiredInitData(InvalidInitData):
    pass


def _secret(bot_token: str) -> bytes:
    return hmac.new(b"WebAppData", bot_token.encode(), hashlib.sha256).digest()


def validate_init_data(init_data: str, bot_token: str, max_age: int, now: float | None = None) -> dict:
    """Check ``Telegram.WebApp.initData`` and return the user dict.

    Raises :class:`InvalidInitData` if the data is missing, malformed, not signed with this bot's token,
    or dated in the future, and :class:`ExpiredInitData` if ``auth_date`` is older than ``max_age`` seconds.
    """
    if not init_data:
        raise InvalidInitData("missing init data")
    if len(init_data) > MAX_INIT_DATA_LENGTH:
        raise InvalidInitData("init data too long")
    try:
        items = parse_qsl(init_data, keep_blank_values=True, strict_parsing=True)
    except ValueError as e:
        raise InvalidInitData("malformed init data") from e
    pairs: dict[str, str] = {}
    for key, value in items:
        if key in pairs:  # a repeated field could make the signed and the used value differ
            raise InvalidInitData(f"duplicate field {key!r}")
        pairs[key] = value
    received_hash = pairs.pop("hash", None)
    if not received_hash:
        raise InvalidInitData("missing hash")
    data_check_string = "\n".join(f"{k}={pairs[k]}" for k in sorted(pairs))
    expected = hmac.new(_secret(bot_token), data_check_string.encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, received_hash.lower()):
        raise InvalidInitData("bad signature")

    # Only trust the contents once the signature is verified.
    try:
        auth_date = int(pairs["auth_date"])
    except (KeyError, ValueError) as e:
        raise InvalidInitData("missing or bad auth_date") from e
    now = time.time() if now is None else now
    if auth_date > now + MAX_CLOCK_SKEW:
        raise InvalidInitData("auth_date is in the future")
    if max_age <= 0:
        raise InvalidInitData("init data expiry is not configured")
    if now - auth_date > max_age:
        raise ExpiredInitData("session expired")
    try:
        user = json.loads(pairs.get("user", ""))
    except json.JSONDecodeError as e:
        raise InvalidInitData("bad user") from e
    if not isinstance(user, dict) or not isinstance(user.get("id"), int) or user["id"] <= 0:
        raise InvalidInitData("no user")
    return user


def sign_init_data(fields: dict[str, str], bot_token: str) -> str:
    """Build a signed init data string (used by tests and local development)."""
    data_check_string = "\n".join(f"{k}={fields[k]}" for k in sorted(fields))
    h = hmac.new(_secret(bot_token), data_check_string.encode(), hashlib.sha256).hexdigest()
    return urlencode({**fields, "hash": h})


def sign_path(path: str, bot_token: str) -> str:
    """Short HMAC tag for a public URL path (used so cover images can't be enumerated)."""
    key = hashlib.sha256(b"albumsbot-url:" + bot_token.encode()).digest()
    return hmac.new(key, path.encode(), hashlib.sha256).hexdigest()[:20]
