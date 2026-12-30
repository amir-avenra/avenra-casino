"""RPC source abstraction for deposit/withdrawal watchers (TEST/MOCK ONLY).

A source answers three questions, nothing more:
- deposit_view(correlation_id): None (not seen) or the exact view dict the
  ledger already expects: {tx_hash, amount_nano:int, from_wallet, to_wallet,
  final:bool}. The watcher never invents credit logic; it only builds views
  for UnifiedLedger.observe_deposit.
- withdrawal_view(withdrawal_id): None or {tx_hash, amount_nano:int,
  destination, status: 'pending'|'confirmed'|'failed', final:bool}.
- head(): {'seq': int, 'seen_at': int} — the source's latest known chain
  position and when it was observed, for lag measurement.

Outage/timeout/stale data raises RpcUnavailable; watchers treat that as
"do not move money, retry later", never as disagreement and never as proof.
Real endpoints/keys come only from environment variables; no real URL,
wallet or key lives in this code. HttpRpcSource is the seam for a real
Toncenter-like JSON API and is never exercised against a real network here.
"""
import json
import os
import urllib.request


class RpcUnavailable(Exception):
    """Timeout, outage or stale source. Safe to retry; moves no money."""


class MockRpcSource:
    """Scriptable in-memory source for tests. `deposits` maps
    correlation_id -> view dict (or a callable returning/raising).
    `withdrawals` maps withdrawal_id -> view dict. `fail` makes every call
    raise RpcUnavailable (outage). `seq`/`seen_at` drive lag checks."""

    def __init__(self, name="mock", deposits=None, withdrawals=None,
                 seq=0, seen_at=0, balance_nano=0):
        self.name = name
        self.deposits = deposits or {}
        self.withdrawals = withdrawals or {}
        self.seq = seq
        self.seen_at = seen_at
        self.balance_nano = balance_nano
        self.fail = False
        self.calls = []

    def _check(self, what):
        self.calls.append(what)
        if self.fail:
            raise RpcUnavailable(f"{self.name}_unavailable")

    @staticmethod
    def _resolve(value):
        if callable(value):
            return value()
        return dict(value) if isinstance(value, dict) else value

    def deposit_view(self, correlation_id):
        self._check(("deposit", correlation_id))
        return self._resolve(self.deposits.get(correlation_id))

    def withdrawal_view(self, withdrawal_id):
        self._check(("withdrawal", withdrawal_id))
        return self._resolve(self.withdrawals.get(withdrawal_id))

    def head(self):
        self._check(("head",))
        return {"seq": self.seq, "seen_at": self.seen_at}

    def account_balance_nano(self):
        self._check(("balance",))
        return self.balance_nano


class HttpRpcSource:
    """Seam for a real indexer (e.g. Toncenter). Endpoint and API key are
    read from the environment only (PAYMENT_RPC_<NAME>_URL / _KEY); the
    response mapping is deliberately thin and must be reviewed against the
    chosen provider before any real use — that review is an open gap, so
    this class refuses to run without explicit env configuration."""

    def __init__(self, name, timeout=10):
        self.name = name
        self.timeout = timeout
        self.url = os.environ.get(f"PAYMENT_RPC_{name.upper()}_URL", "")
        self.key = os.environ.get(f"PAYMENT_RPC_{name.upper()}_KEY", "")

    def _get(self, path):
        if not self.url:
            raise RpcUnavailable(f"{self.name}_not_configured")
        req = urllib.request.Request(self.url.rstrip("/") + path)
        if self.key:
            req.add_header("X-API-Key", self.key)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except Exception as exc:  # timeout / HTTP / bad JSON: all retryable
            raise RpcUnavailable(f"{self.name}_unavailable") from exc

    def deposit_view(self, correlation_id):
        data = self._get(f"/deposit?comment={correlation_id}")
        return data.get("view")

    def withdrawal_view(self, withdrawal_id):
        data = self._get(f"/withdrawal?id={withdrawal_id}")
        return data.get("view")

    def head(self):
        data = self._get("/head")
        return {"seq": int(data["seq"]), "seen_at": int(data["seen_at"])}

    def account_balance_nano(self):
        data = self._get("/balance")
        return int(data["balance_nano"])
