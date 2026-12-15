"""Validation of Telegram Mini App init data.

See https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
"""

from __future__ import annotations

import hashlib
import hmac
import json
import time
from urllib.parse import parse_qsl


class InvalidInitData(Exception):
    pass


def validate_init_data(init_data: str, bot_token: str, max_age: int = 24 * 3600) -> dict:
    """Check the signature of ``Telegram.WebApp.initData`` and return the parsed user dict."""
    if not init_data:
        raise InvalidInitData("missing init data")
    pairs = dict(parse_qsl(init_data, keep_blank_values=True, strict_parsing=False))
    received_hash = pairs.pop("hash", None)
    if not received_hash:
        raise InvalidInitData("missing hash")
    data_check_string = "\n".join(f"{k}={pairs[k]}" for k in sorted(pairs))
    secret = hmac.new(b"WebAppData", bot_token.encode(), hashlib.sha256).digest()
    expected = hmac.new(secret, data_check_string.encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, received_hash):
        raise InvalidInitData("bad signature")
    try:
        auth_date = int(pairs.get("auth_date", "0"))
    except ValueError as e:
        raise InvalidInitData("bad auth_date") from e
    if max_age and time.time() - auth_date > max_age:
        raise InvalidInitData("init data expired")
    try:
        user = json.loads(pairs.get("user", ""))
    except json.JSONDecodeError as e:
        raise InvalidInitData("bad user") from e
    if not isinstance(user, dict) or "id" not in user:
        raise InvalidInitData("no user")
    return user


def sign_init_data(fields: dict[str, str], bot_token: str) -> str:
    """Build a signed init data string (used by tests and local development)."""
    from urllib.parse import urlencode

    data_check_string = "\n".join(f"{k}={fields[k]}" for k in sorted(fields))
    secret = hmac.new(b"WebAppData", bot_token.encode(), hashlib.sha256).digest()
    h = hmac.new(secret, data_check_string.encode(), hashlib.sha256).hexdigest()
    return urlencode({**fields, "hash": h})
