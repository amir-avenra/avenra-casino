"""Test HTTP service exposing the casino ledger adapter (MOCK ONLY).

Disabled by default: unless CASINO_LEDGER_TEST=1 is set in the environment,
every route answers 404 {"error":"ledger_test_disabled"} and the ledger DB
is not even opened. When enabled it binds 127.0.0.1 only. This is the seam
the Node casino would call (see ../node/casino-ledger-client.js); it is NOT
wired into the live casino and must not be exposed publicly — there is no
auth here by default; set CASINO_LEDGER_TEST_REQUIRE_INITDATA=1 (plus the
test bot token in CASINO_TEST_BOT_TOKEN or TELEGRAM_BOT_TOKEN env) to
require a verified Telegram initData header on every route except
/health, with body user_id bound to the verified Telegram user. Default
off keeps the current phone-test flow unchanged; enabling it without a
token fails closed (503).

Run (test only):
    CASINO_LEDGER_TEST=1 python3 -m casino_test.service
Routes (POST JSON unless noted):
    GET  /health
    GET  /balance?user_id=42
    POST /wallet/bind        {user_id, wallet_address}        (mock)
    POST /deposit/mock       {user_id, amount_cents, client_request_id, tx_hash}
    POST /history            {user_id, filter?, cursor?, limit?}  (read-only)
    GET  /price              GRAM/USD display price {usd, stale}
    POST /bet/hold           {user_id, stake_cents, bet_id}
    POST /bet/settle         {bet_id, payout_cents}
    POST /bet/refund         {bet_id}
    POST /prize/credit       {user_id, amount_cents, prize_id}
    GET  /stops
    POST /withdrawal/request {user_id, amount_cents, destination, client_request_id}
    POST /withdrawal/approve {withdrawal_id, admin}
    POST /withdrawal/reject  {withdrawal_id, admin}
    POST /withdrawal/mock-settle {withdrawal_id}
    POST /emergency-stop     {on, actor}
    GET  /verify
"""
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import threading
from urllib.parse import urlparse, parse_qs

from unified.core import NANO, LedgerError, UnifiedLedger, caps_from_env
from .adapter import CasinoLedgerAdapter
from .price import cache as price_cache

ENABLED = os.environ.get("CASINO_LEDGER_TEST") == "1"
REQUIRE_INITDATA = os.environ.get(
    "CASINO_LEDGER_TEST_REQUIRE_INITDATA") == "1"
_adapter = None
_lock = threading.Lock()  # one ledger writer at a time


def adapter():
    global _adapter
    if _adapter is None:
        db = os.environ.get("CASINO_LEDGER_TEST_DB", ":memory:")
        # Test hot/receiving wallet address: PAYMENT_HOT_WALLET env only
        # (server .env.test), never a code default and never a seed/key.
        # Unset = mock treasury; invalid configured value fails closed.
        from payment_completion.providers import hot_wallet_from_env
        from payment_completion.rpc import RpcUnavailable
        try:
            treasury = hot_wallet_from_env() or "MOCK_TREASURY"
        except RpcUnavailable as exc:
            raise LedgerError(str(exc)) from exc
        _adapter = CasinoLedgerAdapter(
            UnifiedLedger(db, treasury=treasury,
                          hot_wallet_balance_nano=100 * NANO, caps=caps_from_env()),
            enabled=ENABLED)
    return _adapter


class Handler(BaseHTTPRequestHandler):
    def _reply(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _handle(self, method):
        if not ENABLED:
            return self._reply(404, {"error": "ledger_test_disabled"})
        url = urlparse(self.path)
        try:
            data = {}
            if method == "POST":
                data = json.loads(self.rfile.read(
                    int(self.headers.get("Content-Length", 0))) or b"{}")
            if REQUIRE_INITDATA and url.path != "/health":
                from payment_completion.telegram_auth import verify_init_data
                token = (os.environ.get("CASINO_TEST_BOT_TOKEN")
                         or os.environ.get("TELEGRAM_BOT_TOKEN", ""))
                if not token:
                    return self._reply(
                        503, {"error": "initdata_not_configured"})
                user = verify_init_data(
                    self.headers.get("X-Telegram-Init-Data", ""), token,
                    max_age=int(os.environ.get("INITDATA_MAX_AGE", "3600")))
                if "user_id" in data and data["user_id"] != user["id"]:
                    return self._reply(403, {"error": "initdata_user_mismatch"})
            if (method, url.path) == ("GET", "/price"):
                # Display-only price, server-side (no browser fetch/CSP).
                return self._reply(200, price_cache.get())
            if (method, url.path) == ("POST", "/history"):
                with _lock:
                    out = adapter().history(
                        data["user_id"], data.get("filter", "all"),
                        data.get("cursor"), data.get("limit", 10))
                # Price lookup may wait on the network: never under the
                # ledger lock.
                out["price"] = price_cache.get()
                return self._reply(200, out)
            with _lock:
                return self._dispatch(method, url, data)
        except LedgerError as exc:
            self._reply(400, {"error": str(exc)})
        except Exception as exc:  # bad JSON / missing field / bad type
            self._reply(400, {"error": f"bad_request:{type(exc).__name__}"})

    def _dispatch(self, method, url, data):
        try:
            a = adapter()
            route = (method, url.path)
            if route == ("GET", "/health"):
                out = {"ok": True, "mode": "test_mock"}
            elif route == ("GET", "/balance"):
                uid = int(parse_qs(url.query)["user_id"][0])
                out = {"user_id": uid, "balance_cents": a.get_balance_cents(uid),
                       "balances_nano": a.balances_nano(uid)}
            elif route == ("GET", "/verify"):
                out = {"problems": a.verify()}
            elif route == ("POST", "/wallet/bind"):
                a.mock_bind_wallet(data["user_id"], data["wallet_address"])
                out = {"ok": True}
            elif route == ("POST", "/wallet/status"):
                out = a.wallet_status(data["user_id"])
            elif route == ("POST", "/wallet/set"):
                out = a.set_wallet(data["user_id"], data["wallet_address"])
            elif route == ("POST", "/wallet/confirm"):
                out = a.confirm_wallet(data["user_id"])
            elif route == ("POST", "/wallet/cancel"):
                out = a.cancel_wallet(data["user_id"])
            elif route == ("POST", "/deposit/create"):
                out = a.create_deposit(data["user_id"], data["amount_nano"],
                                       data["client_request_id"])
            elif route == ("POST", "/withdrawal/request-nano"):
                out = a.request_withdrawal_nano(
                    data["user_id"], data["amount_nano"],
                    data["client_request_id"])
            elif route == ("POST", "/deposit/mock"):
                out = a.mock_deposit(data["user_id"], data["amount_cents"],
                                     data["client_request_id"], data["tx_hash"])
            elif route == ("POST", "/bet/hold"):
                out = a.hold_bet(data["user_id"], data["stake_cents"], data["bet_id"])
            elif route == ("POST", "/bet/settle"):
                out = a.settle_bet(data["bet_id"], data["payout_cents"])
            elif route == ("POST", "/bet/refund"):
                out = a.refund_bet(data["bet_id"])
            elif route == ("POST", "/bet/refund-held"):
                out = {"refunded": a.refund_all_held()}
            elif route == ("POST", "/prize/credit"):
                out = a.credit_prize(data["user_id"], data["amount_cents"],
                                     data["prize_id"])
            elif route == ("GET", "/stops"):
                out = {"stops": a.stops()}
            elif route == ("POST", "/withdrawal/request"):
                out = a.mock_withdrawal_request(
                    data["user_id"], data["amount_cents"], data["destination"],
                    data["client_request_id"])
            elif route == ("POST", "/withdrawal/approve"):
                out = a.admin_approve_withdrawal(data["withdrawal_id"], data["admin"])
            elif route == ("POST", "/withdrawal/reject"):
                out = a.admin_reject_withdrawal(data["withdrawal_id"], data["admin"])
            elif route == ("POST", "/withdrawal/mock-settle"):
                out = a.mock_sign_and_settle_withdrawal(data["withdrawal_id"])
            elif route == ("POST", "/emergency-stop"):
                if not isinstance(data["on"], bool):
                    raise LedgerError("on_must_be_bool")
                a.emergency_stop(data["on"], data["actor"])
                out = {"ok": True, "stops": a.ledger.stops()}
            else:
                return self._reply(404, {"error": "not_found"})
            self._reply(200, out)
        except LedgerError as exc:
            self._reply(400, {"error": str(exc)})
        except Exception as exc:  # bad JSON / missing field / bad type
            self._reply(400, {"error": f"bad_request:{type(exc).__name__}"})

    def do_GET(self):
        self._handle("GET")

    def do_POST(self):
        self._handle("POST")

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    port = int(os.environ.get("CASINO_LEDGER_TEST_PORT", "8791"))
    print(f"casino ledger TEST service on 127.0.0.1:{port} enabled={ENABLED}")
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
