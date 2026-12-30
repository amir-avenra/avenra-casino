"""Read-only unified history over the real (in-memory, mock) ledger."""
import json
import threading
from http.server import ThreadingHTTPServer
from urllib.request import Request, urlopen

import pytest

from casino_test import service
from casino_test.adapter import CasinoLedgerAdapter
from casino_test.price import PriceCache, parse
from unified.core import NANO, LedgerError, UnifiedLedger

NOW = 1_800_000_000
U, OTHER, W = 222, 333, "MOCK_WALLET_A"


def make():
    led = UnifiedLedger(caps={"per_tx_cap": 10 * NANO, "user_daily_cap": 50 * NANO,
                              "global_daily_cap": 90 * NANO})
    a = CasinoLedgerAdapter(led, enabled=True)
    a.mock_bind_wallet(U, W, now=NOW)
    a.mock_bind_wallet(OTHER, "MOCK_WALLET_B", now=NOW)
    a.mock_deposit(U, 200, "d1", "a" * 64, now=NOW)
    a.mock_deposit(OTHER, 100, "d1", "b" * 64, now=NOW)
    return led, a


def dump(led):
    return list(led.conn.iterdump())


def test_amounts_statuses_filters_and_isolation():
    led, a = make()
    a.hold_bet(U, 10, "penalty:m1:222", now=NOW + 1)
    a.settle_bet("penalty:m1:222", 20, now=NOW + 2)
    a.hold_bet(U, 10, "hokm:m2:222", now=NOW + 3)
    a.settle_bet("hokm:m2:222", 0, now=NOW + 4)
    a.hold_bet(U, 10, "crash:r1:222", now=NOW + 5)          # still running
    a.hold_bet(U, 10, "nardi:m3:222", now=NOW + 6)
    a.refund_bet("nardi:m3:222", now=NOW + 7)
    a.credit_prize(U, 5, "spin1", now=NOW + 8)
    w1 = a.mock_withdrawal_request(U, 30, W, "w1", now=NOW + 9)
    w2 = a.mock_withdrawal_request(U, 20, W, "w2", now=NOW + 10)
    a.admin_reject_withdrawal(w2["withdrawal_id"], "admin", now=NOW + 11)
    led.create_deposit_intent(U, NANO // 2, "d2", now=NOW + 12)

    before = dump(led)
    items = a.history(U, limit=50, now=NOW + 20)["items"]
    assert dump(led) == before                              # read-only
    got = [(i["category"], i["title"], i["amount_nano"], i["status"]) for i in items]
    c = NANO // 100
    assert got == [
        ("deposit", "واریز", 50 * c, "waiting"),
        ("withdraw", "برداشت", -20 * c, "rejected"),
        ("withdraw", "برداشت", -30 * c, "waiting"),
        ("game", "جایزهٔ گردونه", 5 * c, "done"),
        ("game", "تخته‌نرد", 0, "done"),
        ("game", "کرش", -10 * c, "review"),
        ("game", "حکم", -10 * c, "done"),
        ("game", "پنالتی", 10 * c, "done"),
        ("deposit", "واریز", 200 * c, "done"),
    ]
    for f in ("deposit", "withdraw", "game"):
        sub = a.history(U, filter=f, limit=50, now=NOW + 20)["items"]
        assert sub and sub == [i for i in items if i["category"] == f]
    # unswept overdue intent reads as expired, nothing is written
    late = a.history(U, filter="deposit", now=NOW + 5000)["items"][0]
    assert late["status"] == "expired" and dump(led) == before
    assert w1["status"] == "requested"
    assert [i["amount_nano"] for i in a.history(OTHER)["items"]] == [100 * c]
    assert a.history(999)["items"] == []


def test_withdrawal_stages_actual_credit_and_reversal():
    led, a = make()
    w = a.mock_withdrawal_request(U, 30, W, "w1", now=NOW + 1)
    wid = w["withdrawal_id"]
    top = lambda: a.history(U, filter="withdraw")["items"][0]["status"]
    a.admin_approve_withdrawal(wid, "admin", now=NOW + 2)
    assert top() == "review"
    a.mock_sign_and_settle_withdrawal(wid, now=NOW + 3)
    assert top() == "done"
    i = led.create_deposit_intent(U, NANO // 10, "d9", now=NOW + 4)
    led.mark_submitted(U, i["correlation_id"], now=NOW + 4)
    view = {"tx_hash": "c" * 64, "amount_nano": 99_900_000, "final": True,
            "from_wallet": i["wallet_address"], "to_wallet": i["destination"]}
    led.observe_deposit(i["correlation_id"], view, dict(view), now=NOW + 5)
    dep = a.history(U, filter="deposit", now=NOW + 6)["items"][0]
    assert dep["amount_nano"] == 99_900_000                 # actual credit
    tx = led.conn.execute("SELECT tx_id FROM ledger_tx WHERE kind="
                          "'deposit_credit' AND correlation_id=?",
                          (i["correlation_id"],)).fetchone()[0]
    led.reverse_tx(tx, "test fix", "admin", now=NOW + 7)
    fix = a.history(U, filter="deposit", now=NOW + 8)["items"][0]
    assert (fix["title"], fix["amount_nano"]) == ("اصلاح دفتر", -99_900_000)


def test_pagination_with_equal_timestamps_and_bad_input():
    _, a = make()
    for n in range(7):
        a.credit_prize(U, 3, f"p{n}", now=NOW + 1)
    seen, cursor = [], None
    while True:
        page = a.history(U, cursor=cursor, limit=3)
        seen += [i["id"] for i in page["items"]]
        cursor = page["next"]
        if not cursor:
            break
    assert len(seen) == len(set(seen)) == 8
    for kw in ({"filter": "x"}, {"cursor": "x"}, {"limit": "3"}):
        with pytest.raises(LedgerError):
            a.history(U, **kw)


def test_http_route_and_price(monkeypatch):
    _, a = make()
    monkeypatch.setattr(service, "ENABLED", True)
    monkeypatch.setattr(service, "_adapter", a)
    monkeypatch.setattr(service, "price_cache", PriceCache(fetch=lambda: 1.6))
    srv = ThreadingHTTPServer(("127.0.0.1", 0), service.Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        req = Request(f"http://127.0.0.1:{srv.server_port}/history",
                      data=json.dumps({"user_id": U}).encode(), method="POST")
        out = json.load(urlopen(req))
        price = json.load(urlopen(f"http://127.0.0.1:{srv.server_port}/price"))
    finally:
        srv.shutdown()
    assert out["price"] == {"usd": 1.6, "stale": False}
    assert price == {"usd": 1.6, "stale": False}
    assert out["items"][0]["amount_nano"] == 2 * NANO


def test_price_cache_keeps_last_value():
    clock, calls = [1000.0], []

    def fetch():
        calls.append(1)
        if len(calls) != 2:
            raise OSError
        return 1.5

    c = PriceCache(fetch=fetch, clock=lambda: clock[0])
    assert c.get() == {"usd": None, "stale": False}
    clock[0] += 5
    assert c.get()["usd"] is None and len(calls) == 1       # backoff
    clock[0] += 40
    assert c.get() == {"usd": 1.5, "stale": False}
    clock[0] += 30
    c.get()
    assert len(calls) == 2                                  # cached
    clock[0] += 60
    assert c.get() == {"usd": 1.5, "stale": True}
    assert parse(b'{"rates":{"GRAM":{"prices":{"USD":2}}}}') == 2.0
    with pytest.raises(Exception):
        parse(b'{"rates":{}}')


def _states(item):
    return [(s["key"], s["state"]) for s in item["detail"]["steps"]]


def test_detail_fields_and_withdrawal_steps():
    led, a = make()
    wd = lambda: a.history(U, filter="withdraw")["items"][0]
    w = a.mock_withdrawal_request(U, 30, W, "w1", now=NOW + 1)
    wid = w["withdrawal_id"]
    d = wd()["detail"]
    assert set(d) == {"ref", "to_wallet", "steps"}           # no comment/source
    assert (d["ref"], d["to_wallet"]) == (wid, W)
    assert [s["state"] for s in d["steps"]] == ["done", "current", "todo", "todo"]
    led.approve_withdrawal(wid, "admin-7", now=NOW + 2)
    assert [s["state"] for s in wd()["detail"]["steps"]] == [
        "done", "done", "current", "todo"]
    led.begin_manual_withdrawal(wid, "admin-7", now=NOW + 3)
    d = wd()["detail"]
    assert d["comment"] == wid
    assert [s.get("ts") for s in d["steps"]] == [NOW + 1, NOW + 2, NOW + 3, None]
    before = dump(led)
    assert "admin-7" not in json.dumps(wd()) and "manual:" not in json.dumps(wd())
    assert dump(led) == before
    led.settle_withdrawal(wid, "confirmed", now=NOW + 4)
    assert [s["state"] for s in wd()["detail"]["steps"]] == ["done"] * 4


def test_detail_failed_steps_and_deposits():
    led, a = make()
    top = lambda f, now=None: a.history(U, filter=f, now=now)["items"][0]
    w = a.mock_withdrawal_request(U, 30, W, "w1", now=NOW + 1)
    a.admin_reject_withdrawal(w["withdrawal_id"], "admin", now=NOW + 2)
    assert _states(top("withdraw"))[1] == ("admin", "failed")
    w = a.mock_withdrawal_request(U, 30, W, "w2", now=NOW + 3)
    a.admin_approve_withdrawal(w["withdrawal_id"], "admin", now=NOW + 4)
    a.mock_sign_and_settle_withdrawal(w["withdrawal_id"], now=NOW + 5,
                                      outcome="failed")
    assert _states(top("withdraw"))[2] == ("network", "failed")

    done = top("deposit")                                    # no admin step
    assert _states(done) == [("created", "done"), ("network", "done"),
                             ("final", "done")]
    d = done["detail"]
    assert d["comment"] == d["ref"] and d["from_wallet"] == W and d["to_wallet"]
    assert "ts" not in d["steps"][1]              # never seen as 'pending'
    i = led.create_deposit_intent(U, NANO // 2, "d2", now=NOW + 6)
    cid = i["correlation_id"]
    led.mark_submitted(U, cid, now=NOW + 6)
    assert _states(top("deposit", NOW + 7))[1] == ("network", "current")
    assert _states(top("deposit", NOW + 5000))[1] == ("network", "failed")
    view = {"tx_hash": "d" * 64, "amount_nano": NANO // 2, "final": False,
            "from_wallet": i["wallet_address"], "to_wallet": i["destination"]}
    led.observe_deposit(cid, view, dict(view), now=NOW + 8)
    assert _states(top("deposit", NOW + 9))[1:] == [("network", "done"),
                                                    ("final", "current")]


def test_game_detail_has_only_an_id():
    _, a = make()
    a.hold_bet(U, 10, "penalty:m1:222", now=NOW + 1)
    a.settle_bet("penalty:m1:222", 20, now=NOW + 2)
    g = a.history(U, filter="game")["items"][0]
    assert g["detail"] == {"ref": "bet:penalty:m1:222"}
