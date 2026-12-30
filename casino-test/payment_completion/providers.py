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
import struct
import time
import urllib.parse
import urllib.request

from .rpc import RpcUnavailable


def canonical_address(address):
    """'wc:hex' canonical form for raw or friendly addresses, else None."""
    if not isinstance(address, str) or not address:
        return None
    try:
        if ":" in address:
            wc, hexpart = address.split(":", 1)
            raw = bytes.fromhex(hexpart)
            if len(raw) != 32:
                return None
            return f"{int(wc)}:{raw.hex()}"
        padded = address + "=" * (-len(address) % 4)
        raw = base64.urlsafe_b64decode(padded)
        if len(raw) != 36:
            return None
        workchain = struct.unpack(">b", raw[1:2])[0]
        return f"{workchain}:{raw[2:34].hex()}"
    except Exception:
        return None


def _nano(value):
    if type(value) is int:
        return value
    if isinstance(value, str) and value.isdigit():
        return int(value)
    raise RpcUnavailable("provider_bad_amount")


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
        return {"tx_hash": str(tx.get("hash", "")).lower(),
                "amount_nano": _nano(msg.get("value")),
                "from_wallet": _addr(msg.get("source")),
                "to_wallet": hot,
                "final": bool(tx.get("lt")) and not tx.get("aborted", False)}
    return None


def toncenter_withdrawal_view(payload, withdrawal_id, hot_wallet):
    for tx in (payload or {}).get("transactions", []):
        for msg in tx.get("out_msgs") or []:
            if _comment(msg) != withdrawal_id:
                continue
            aborted = bool(tx.get("aborted", False))
            final = bool(tx.get("lt"))
            return {"tx_hash": str(tx.get("hash", "")).lower(),
                    "amount_nano": _nano(msg.get("value")),
                    "destination": _addr(msg.get("destination")),
                    "status": "failed" if aborted else
                              ("confirmed" if final else "pending"),
                    "final": final}
    return None


def toncenter_head(payload, seen_at):
    # v3 masterchainInfo: {'last': {'seqno': N, ...}}
    last = (payload or {}).get("last") or {}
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
        return {"tx_hash": str(tx.get("hash", "")).lower(),
                "amount_nano": _nano(msg.get("value")),
                "from_wallet": _addr(msg.get("source")),
                "to_wallet": hot,
                "final": bool(tx.get("lt")) and bool(tx.get("success", False))}
    return None


def tonapi_withdrawal_view(payload, withdrawal_id, hot_wallet):
    for tx in (payload or {}).get("transactions", []):
        for msg in tx.get("out_msgs") or []:
            if _comment(msg) != withdrawal_id:
                continue
            success = tx.get("success")
            final = bool(tx.get("lt")) and success is not None
            return {"tx_hash": str(tx.get("hash", "")).lower(),
                    "amount_nano": _nano(msg.get("value")),
                    "destination": _addr(msg.get("destination")),
                    "status": "failed" if success is False else
                              ("confirmed" if final else "pending"),
                    "final": final}
    return None


def tonapi_head(payload, seen_at):
    # /v2/blockchain/masterchain-head: {'seqno': N, ...}
    return {"seq": int((payload or {})["seqno"]), "seen_at": int(seen_at)}


def tonapi_balance(payload):
    # /v2/blockchain/accounts/<addr>: {'balance': 123} nano int
    return _nano((payload or {}).get("balance"))


# ---------- provider sources (env-configured, injectable fetcher) ----------
class _ProviderSource:
    """Common plumbing. fetcher(path) -> parsed JSON; default is HTTPS GET
    against the env base URL with the env API key header. Tests inject a
    fixture fetcher, so no network is touched."""

    kind = "provider"

    def __init__(self, name, fetcher=None, env=None, clock=None, timeout=10):
        env = os.environ if env is None else env
        self.name = name
        self.timeout = timeout
        self.clock = clock or (lambda: int(time.time()))
        prefix = f"PAYMENT_RPC_{name.upper()}"
        self.url = env.get(f"{prefix}_URL", "")
        self.key = env.get(f"{prefix}_KEY", "")
        self.hot_wallet = env.get("PAYMENT_HOT_WALLET", "")
        self._fetcher = fetcher

    def _get(self, path):
        if self._fetcher is not None:
            try:
                return self._fetcher(path)
            except RpcUnavailable:
                raise
            except Exception as exc:
                raise RpcUnavailable(f"{self.name}_unavailable") from exc
        if not self.url or not self.hot_wallet:
            raise RpcUnavailable(f"{self.name}_not_configured")
        req = urllib.request.Request(self.url.rstrip("/") + path)
        if self.key:
            req.add_header("Authorization", f"Bearer {self.key}")
            req.add_header("X-API-Key", self.key)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except Exception as exc:
            raise RpcUnavailable(f"{self.name}_unavailable") from exc

    def _require_hot(self):
        if not self.hot_wallet:
            raise RpcUnavailable(f"{self.name}_not_configured")
        return self.hot_wallet


class ToncenterSource(_ProviderSource):
    kind = "toncenter"

    def _txs(self):
        hot = urllib.parse.quote(self._require_hot(), safe="")
        return self._get(f"/api/v3/transactions?account={hot}&limit=100"
                         "&sort=desc")

    def deposit_view(self, correlation_id):
        return toncenter_deposit_view(self._txs(), correlation_id,
                                      self.hot_wallet)

    def withdrawal_view(self, withdrawal_id):
        return toncenter_withdrawal_view(self._txs(), withdrawal_id,
                                         self.hot_wallet)

    def head(self):
        return toncenter_head(self._get("/api/v3/masterchainInfo"),
                              self.clock())

    def account_balance_nano(self):
        hot = urllib.parse.quote(self._require_hot(), safe="")
        return toncenter_balance(
            self._get(f"/api/v3/addressInformation?address={hot}"))


class TonApiSource(_ProviderSource):
    kind = "tonapi"

    def _txs(self):
        hot = urllib.parse.quote(self._require_hot(), safe="")
        return self._get(f"/v2/blockchain/accounts/{hot}/transactions"
                         "?limit=100")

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
