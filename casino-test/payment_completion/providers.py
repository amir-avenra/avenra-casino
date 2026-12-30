"""Real-provider response mapping for the watchers (MOCK FIXTURES ONLY here).

Maps the two independent indexers we plan to use onto the exact view dicts
the ledger/watchers already expect:

- Source A: Toncenter v3  (GET /api/v3/transactions?account=<hot wallet>)
- Source B: TonAPI v2     (GET /v2/blockchain/accounts/<hot wallet>/transactions)

No live network call is made by the tests and no real wallet/key/URL lives
in this code: endpoints, keys and the hot-wallet address come only from
environment variables, and without them every call raises RpcUnavailable
(fail closed, no money moves). The HTTP fetcher is injectable so mapping is
tested purely against recorded-shape fixtures.

Identification rules (locked with the signer design):
- Deposit: incoming message to the hot wallet whose text comment equals
  the intent correlation_id.
- Withdrawal: outgoing message from the hot wallet whose text comment
  equals the withdrawal_id (the real signer must set that comment).
- final: the transaction is in a block (lt present) and the provider
  reports success/aborted definitively. A pending/unconfirmed transaction
  is final=False; the ledger then only marks pending, never credits.
- Amounts are integer nano; a float or non-numeric amount is rejected as
  RpcUnavailable rather than rounded.
- Addresses are returned in canonical raw form "wc:hex"; the watchers
  reconcile raw vs friendly forms against the intent/withdrawal strings.
"""
import base64
import json
import os
import random
import struct
import time
import urllib.error
import urllib.parse
import urllib.request

from .rpc import RpcUnavailable


def _crc16_xmodem(data):
    crc = 0
    for byte in data:
        crc ^= byte << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if crc & 0x8000 \
                else (crc << 1) & 0xFFFF
    return crc


def validate_ton_address(address):
    """Offline format+checksum validation; dict or None. No network.

    Friendly form: 48-char base64url, 36 bytes = tag (0x11 bounceable /
    0x51 non-bounceable, +0x80 testnet) + workchain + 32-byte hash +
    CRC16-XMODEM. Raw form: 'wc:64hex'. A bad checksum/tag is rejected,
    never silently canonicalised.
    """
    if not isinstance(address, str) or not address:
        return None
    try:
        if ":" in address:
            wc_s, hexpart = address.split(":", 1)
            wc = int(wc_s)
            raw = bytes.fromhex(hexpart)
            if len(raw) != 32 or wc not in (-1, 0):
                return None
            return {"form": "raw", "workchain": wc, "bounceable": None,
                    "testnet": None, "canonical": f"{wc}:{raw.hex()}"}
        if len(address) != 48:
            return None
        raw = base64.urlsafe_b64decode(address + "=" * (-len(address) % 4))
        if len(raw) != 36:
            return None
        tag = raw[0]
        if tag & 0x7F not in (0x11, 0x51):
            return None
        if _crc16_xmodem(raw[:34]) != struct.unpack(">H", raw[34:36])[0]:
            return None
        wc = struct.unpack(">b", raw[1:2])[0]
        return {"form": "friendly", "workchain": wc,
                "bounceable": (tag & 0x7F) == 0x11,
                "testnet": bool(tag & 0x80),
                "canonical": f"{wc}:{raw[2:34].hex()}"}
    except Exception:
        return None


def canonical_address(address):
    """'wc:hex' canonical form for raw or friendly addresses, else None.

    Friendly addresses must pass checksum validation (validate_ton_address).
    """
    info = validate_ton_address(address)
    return info["canonical"] if info else None


def hot_wallet_from_env(env=None):
    """PAYMENT_HOT_WALLET value (validated) or None when unset.

    The address value lives only in the server .env.test / private notes,
    never as a code default. An invalid configured value raises
    RpcUnavailable so callers fail closed instead of using a wrong wallet.
    """
    env = os.environ if env is None else env
    value = (env.get("PAYMENT_HOT_WALLET") or "").strip()
    if not value:
        return None
    if validate_ton_address(value) is None:
        raise RpcUnavailable("payment_hot_wallet_invalid")
    return value


def _nano(value):
    if type(value) is int:
        return value
    if isinstance(value, str) and value.isdigit():
        return int(value)
    raise RpcUnavailable("provider_bad_amount")


def _tx_hash(value):
    raw = str(value or "").strip()
    if len(raw) == 64:
        try: bytes.fromhex(raw); return raw.lower()
        except ValueError: pass
    try:
        decoded = base64.b64decode(raw + "=" * (-len(raw) % 4), validate=False)
        if len(decoded) == 32: return decoded.hex()
    except Exception: pass
    return raw.lower()

def _comment(msg):
    if not isinstance(msg, dict):
        return None
    # Toncenter v3: message_content.decoded.comment ; v2: message
    content = msg.get("message_content") or {}
    decoded = content.get("decoded") or {}
    if isinstance(decoded, dict) and decoded.get("comment") is not None:
        return decoded["comment"]
    if msg.get("message") is not None:
        return msg["message"]
    # TonAPI: decoded_body.text (text_comment) 
    body = msg.get("decoded_body") or {}
    if isinstance(body, dict) and body.get("text") is not None:
        return body["text"]
    # Raw BoC body fallback (some indexer shapes): decode text comment.
    raw_body = content.get("body") or msg.get("body")
    if isinstance(raw_body, str) and raw_body:
        try:
            from .ton_cell import decode_comment_boc
            return decode_comment_boc(base64.b64decode(raw_body))
        except Exception:
            return None
    return None


def _addr(value):
    # TonAPI wraps addresses as {"address": "..."}; Toncenter uses strings.
    if isinstance(value, dict):
        value = value.get("address")
    return canonical_address(value)


# ---------- Toncenter v3 mapping ----------
def toncenter_deposit_view(payload, correlation_id, hot_wallet):
    """payload: {'transactions': [...]} -> view dict or None (not seen)."""
    hot = canonical_address(hot_wallet)
    for tx in (payload or {}).get("transactions", []):
        msg = tx.get("in_msg") or {}
        if _comment(msg) != correlation_id:
            continue
        if _addr(msg.get("destination")) != hot:
            continue
        return {"tx_hash": _tx_hash(tx.get("hash")),
                "amount_nano": _nano(msg.get("value")),
                "from_wallet": _addr(msg.get("source")),
                "to_wallet": hot,
                "final": bool(tx.get("lt")) and not tx.get("aborted", False)}
    return None


def toncenter_withdrawal_view(payload, withdrawal_id, hot_wallet):
    hot = canonical_address(hot_wallet)
    for tx in (payload or {}).get("transactions", []):
        for msg in tx.get("out_msgs") or []:
            if _comment(msg) != withdrawal_id:
                continue
            source = _addr(msg.get("source")) or hot
            if source != hot:
                continue  # not sent from the hot wallet: never settles
            aborted = bool(tx.get("aborted", False))
            final = bool(tx.get("lt"))
            return {"tx_hash": _tx_hash(tx.get("hash")),
                    "amount_nano": _nano(msg.get("value")),
                    "from_wallet": hot,
                    "destination": _addr(msg.get("destination")),
                    "status": "failed" if aborted else
                              ("confirmed" if final else "pending"),
                    "final": final}
    return None


def toncenter_head(payload, seen_at):
    # v3 masterchainInfo: {'last': {'seqno': N}}; v2 getMasterchainInfo
    # wraps it: {'ok': True, 'result': {'last': {'seqno': N}}}.
    body = (payload or {}).get("result") or payload or {}
    last = body.get("last") or {}
    if last.get("seqno") is None:
        raise RpcUnavailable("toncenter_head_bad_shape")
    return {"seq": int(last["seqno"]), "seen_at": int(seen_at)}


def toncenter_balance(payload):
    # v3 addressInformation: {'balance': '123'} (nano string)
    return _nano((payload or {}).get("balance"))


# ---------- TonAPI v2 mapping ----------
def tonapi_deposit_view(payload, correlation_id, hot_wallet):
    hot = canonical_address(hot_wallet)
    for tx in (payload or {}).get("transactions", []):
        msg = tx.get("in_msg") or {}
        if _comment(msg) != correlation_id:
            continue
        if _addr(msg.get("destination")) != hot:
            continue
        return {"tx_hash": _tx_hash(tx.get("hash")),
                "amount_nano": _nano(msg.get("value")),
                "from_wallet": _addr(msg.get("source")),
                "to_wallet": hot,
                "final": bool(tx.get("lt")) and bool(tx.get("success", False))}
    return None


def tonapi_withdrawal_view(payload, withdrawal_id, hot_wallet):
    hot = canonical_address(hot_wallet)
    for tx in (payload or {}).get("transactions", []):
        for msg in tx.get("out_msgs") or []:
            if _comment(msg) != withdrawal_id:
                continue
            source = _addr(msg.get("source")) or hot
            if source != hot:
                continue  # not sent from the hot wallet: never settles
            success = tx.get("success")
            final = bool(tx.get("lt")) and success is not None
            return {"tx_hash": _tx_hash(tx.get("hash")),
                    "amount_nano": _nano(msg.get("value")),
                    "from_wallet": hot,
                    "destination": _addr(msg.get("destination")),
                    "status": "failed" if success is False else
                              ("confirmed" if final else "pending"),
                    "final": final}
    return None


def tonapi_head(payload, seen_at):
    # /v2/blockchain/masterchain-head: {'seqno': N, ...}
    body = (payload or {}).get("result") or payload or {}
    if body.get("seqno") is None:
        raise RpcUnavailable("tonapi_head_bad_shape")
    return {"seq": int(body["seqno"]), "seen_at": int(seen_at)}


def tonapi_balance(payload):
    # /v2/blockchain/accounts/<addr>: {'balance': 123} nano int
    return _nano((payload or {}).get("balance"))


# ---------- provider sources (env-configured, injectable fetcher) ----------
class _ProviderSource:
    """Common plumbing. fetcher(path) -> parsed JSON; default is HTTPS GET
    against the env base URL with the env API key header. Tests inject a
    fixture fetcher, so no network is touched.

    Robustness (2026-12-30 rpc_outage head incident): a real User-Agent
    (anonymous python-urllib is throttled/blocked by public indexers),
    bounded retry with backoff honouring Retry-After on 429/5xx/timeout,
    an optional fallback base URL (PAYMENT_RPC_<NAME>_FALLBACK_URL), a
    short transaction-list cache so several open intents in one poll do
    not hammer the anonymous rate limit, and error details that carry
    provider + path category + HTTP status only — never the key/URL.
    """

    kind = "provider"
    user_agent = "AVENRA-CasinoTest/1.0 deposit-watcher"

    def __init__(self, name, fetcher=None, env=None, clock=None, timeout=10,
                 sleeper=None):
        env = os.environ if env is None else env
        self.name = name
        self.timeout = timeout
        self.clock = clock or (lambda: int(time.time()))
        self.sleeper = sleeper or time.sleep
        prefix = f"PAYMENT_RPC_{name.upper()}"
        clean = lambda v: (v or "").strip().strip("\"'<>")
        self.url = clean(env.get(f"{prefix}_URL"))
        self.fallback_url = clean(env.get(f"{prefix}_FALLBACK_URL"))
        if not self.url and (env.get("PAYMENT_REAL_DEPOSIT_TEST") == "1"
                             or env.get("PAYMENT_REAL_WITHDRAWAL_TEST") == "1"):
            # Public read-only endpoints; API keys remain optional env only.
            self.url = {"toncenter": "https://toncenter.com",
                        "tonapi": "https://tonapi.io"}.get(self.kind, "")
        self.key = clean(env.get(f"{prefix}_KEY"))
        self.hot_wallet = clean(env.get("PAYMENT_HOT_WALLET"))
        self._fetcher = fetcher
        try:
            self.retries = max(1, min(5, int(
                env.get("PAYMENT_RPC_RETRIES") or 3)))
        except ValueError:
            self.retries = 3
        self._tx_cache = (0, None)  # (fetched_at, payload)

    def _detail(self, path, status):
        cat = ("head" if "masterchain" in path else
               "transactions" if "transactions" in path else "rpc")
        return f"{self.kind}_{cat}_{status}"

    def _request(self, base, path):
        req = urllib.request.Request(base.rstrip("/") + path)
        req.add_header("User-Agent", self.user_agent)
        req.add_header("Accept", "application/json")
        if self.key:
            if self.kind == "tonapi":
                req.add_header("Authorization", f"Bearer {self.key}")
            else:
                req.add_header("X-API-Key", self.key)
        with urllib.request.urlopen(req, timeout=self.timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _get(self, path):
        if self._fetcher is not None:
            try:
                return self._fetcher(path)
            except RpcUnavailable:
                raise
            except Exception as exc:
                raise RpcUnavailable(
                    self._detail(path, type(exc).__name__)) from exc
        if not self.url or not self.hot_wallet:
            raise RpcUnavailable(f"{self.kind}_not_configured")
        bases = [self.url] + ([self.fallback_url]
                              if self.fallback_url else [])
        last = "unavailable"
        for base in bases:
            for attempt in range(self.retries):
                try:
                    return self._request(base, path)
                except urllib.error.HTTPError as exc:
                    last = f"http_{exc.code}"
                    if exc.code not in (408, 429, 500, 502, 503, 504):
                        break  # auth/shape errors: retrying cannot help
                    wait = None
                    try:
                        wait = float(exc.headers.get("Retry-After"))
                    except (TypeError, ValueError, AttributeError):
                        pass
                    if attempt + 1 < self.retries:
                        self.sleeper(min(wait if wait is not None else
                                         2 ** attempt, 10)
                                     + random.uniform(0, 0.5))
                except Exception as exc:  # timeout/DNS/bad JSON: retryable
                    last = type(exc).__name__
                    if attempt + 1 < self.retries:
                        self.sleeper(min(2 ** attempt, 10)
                                     + random.uniform(0, 0.5))
        raise RpcUnavailable(self._detail(path, last))

    def _txs_cached(self, fetch):
        now = self.clock()
        fetched_at, payload = self._tx_cache
        if payload is not None and now - fetched_at < 8:
            return payload
        payload = fetch()
        self._tx_cache = (now, payload)
        return payload

    def _require_hot(self):
        if not self.hot_wallet:
            raise RpcUnavailable(f"{self.kind}_not_configured")
        if validate_ton_address(self.hot_wallet) is None:
            raise RpcUnavailable("payment_hot_wallet_invalid")
        return self.hot_wallet


class ToncenterSource(_ProviderSource):
    kind = "toncenter"

    def _txs(self):
        hot = urllib.parse.quote(self._require_hot(), safe="")
        return self._txs_cached(lambda: self._get(
            f"/api/v3/transactions?account={hot}&limit=100&sort=desc"))

    def deposit_view(self, correlation_id):
        return toncenter_deposit_view(self._txs(), correlation_id,
                                      self.hot_wallet)

    def withdrawal_view(self, withdrawal_id):
        return toncenter_withdrawal_view(self._txs(), withdrawal_id,
                                         self.hot_wallet)

    def head(self):
        try:
            return toncenter_head(self._get("/api/v3/masterchainInfo"),
                                  self.clock())
        except RpcUnavailable:
            # v2 fallback on the same host (result-wrapped shape).
            return toncenter_head(self._get("/api/v2/getMasterchainInfo"),
                                  self.clock())

    def account_balance_nano(self):
        hot = urllib.parse.quote(self._require_hot(), safe="")
        return toncenter_balance(
            self._get(f"/api/v3/addressInformation?address={hot}"))


class TonApiSource(_ProviderSource):
    kind = "tonapi"

    def _txs(self):
        hot = urllib.parse.quote(self._require_hot(), safe="")
        return self._txs_cached(lambda: self._get(
            f"/v2/blockchain/accounts/{hot}/transactions?limit=100"))

    def deposit_view(self, correlation_id):
        return tonapi_deposit_view(self._txs(), correlation_id,
                                   self.hot_wallet)

    def withdrawal_view(self, withdrawal_id):
        return tonapi_withdrawal_view(self._txs(), withdrawal_id,
                                      self.hot_wallet)

    def head(self):
        return tonapi_head(self._get("/v2/blockchain/masterchain-head"),
                           self.clock())

    def account_balance_nano(self):
        hot = urllib.parse.quote(self._require_hot(), safe="")
        return tonapi_balance(
            self._get(f"/v2/blockchain/accounts/{hot}"))
