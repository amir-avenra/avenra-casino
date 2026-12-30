"""Telegram Mini App initData verification (server side, stdlib only).

Same recipe as casino/src/telegram.js and core.telegram.org/bots/webapps:
  secret = HMAC-SHA256(key="WebAppData", message=bot token)
  hash   = HMAC-SHA256(secret, data_check_string) hex, where the check
           string is sorted "key=value" pairs (excluding hash) joined by \n.
The bot token comes only from the server environment; tests use a mock
token. Returns the verified user dict; raises LedgerError with a stable
code on any failure. auth_date must be fresh and not from the future
(60s clock-skew allowance), which bounds replay.
"""
import hashlib
import hmac
import json
import time
from urllib.parse import parse_qsl

from unified.core import LedgerError


def verify_init_data(init_data, bot_token, max_age=3600, now=None):
    now = int(time.time()) if now is None else now
    if not init_data or not isinstance(init_data, str):
        raise LedgerError("initdata_missing")
    if not bot_token:
        raise LedgerError("initdata_not_configured")
    try:
        pairs = dict(parse_qsl(init_data, keep_blank_values=True))
    except Exception as exc:
        raise LedgerError("initdata_bad") from exc
    given = pairs.pop("hash", "")
    if not given:
        raise LedgerError("initdata_missing_hash")
    try:
        auth_date = int(pairs.get("auth_date", "0"))
    except ValueError as exc:
        raise LedgerError("initdata_bad_auth_date") from exc
    if auth_date <= 0 or now - auth_date > max_age or auth_date - now > 60:
        raise LedgerError("initdata_expired")
    check = "\n".join(f"{k}={pairs[k]}" for k in sorted(pairs))
    secret = hmac.new(b"WebAppData", bot_token.encode(),
                      hashlib.sha256).digest()
    expected = hmac.new(secret, check.encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, given):
        raise LedgerError("initdata_bad_signature")
    try:
        user = json.loads(pairs.get("user", "null"))
    except Exception as exc:
        raise LedgerError("initdata_bad_user") from exc
    if not isinstance(user, dict) or not user.get("id"):
        raise LedgerError("initdata_missing_user")
    return user


def sign_init_data_for_test(user, auth_date, bot_token):
    """TEST ONLY: build a correctly signed initData with a mock token."""
    pairs = {"auth_date": str(auth_date),
             "query_id": "mock-query",
             "user": json.dumps(user, separators=(",", ":"), sort_keys=True)}
    check = "\n".join(f"{k}={pairs[k]}" for k in sorted(pairs))
    secret = hmac.new(b"WebAppData", bot_token.encode(),
                      hashlib.sha256).digest()
    pairs["hash"] = hmac.new(secret, check.encode(),
                             hashlib.sha256).hexdigest()
    from urllib.parse import urlencode
    return urlencode(pairs)
