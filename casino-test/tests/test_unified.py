import json
import sqlite3

import pytest

from unified import (NANO, LedgerError, MockSigner, PermanentDeliveryError,
                     TransientDeliveryError, UnifiedLedger)

T0 = 1_800_000_000
U = 42
WALLET = "MOCK_WALLET_U42"


@pytest.fixture()
def led():
    ledger = UnifiedLedger(hot_wallet_balance_nano=100 * NANO)
    ledger.bind_wallet(U, WALLET, now=T0)
    return ledger


def deposit(led, amount=NANO, req="d1", tx="tx1", now=T0, final=True):
    intent = led.create_deposit_intent(U, amount, req, now=now)
    led.mark_submitted(U, intent["correlation_id"], now=now)
    view = {"tx_hash": tx, "amount_nano": amount, "from_wallet": WALLET,
            "to_wallet": led.treasury, "final": final}
    return led.observe_deposit(intent["correlation_id"], view, dict(view), now=now)


def test_deposit_to_withdrawal_full_cycle(led):
    assert deposit(led)["status"] == "confirmed"
    assert led.balances(U)["available"] == NANO
    wd = led.request_withdrawal(U, NANO // 2, WALLET, "w1", now=T0)
    bal = led.balances(U)
    assert bal["available"] == NANO // 2
    assert bal["held_for_withdrawal"] == NANO // 2  # pending inside held, once
    led.approve_withdrawal(wd["withdrawal_id"], "admin", now=T0)
    led.sign_withdrawal(wd["withdrawal_id"], MockSigner(), now=T0)
    out = led.settle_withdrawal(wd["withdrawal_id"], "confirmed", now=T0)
    assert out["status"] == "confirmed"
    assert led.balances(U)["held_for_withdrawal"] == 0
    assert led.verify() == []


def test_rejected_withdrawal_returns_funds(led):
    deposit(led)
    wd = led.request_withdrawal(U, NANO, WALLET, "w1", now=T0)
    led.reject_withdrawal(wd["withdrawal_id"], "admin", now=T0)
    assert led.balances(U)["available"] == NANO
    assert led.verify() == []


def test_double_click_one_request(led):
    deposit(led)
    a = led.request_withdrawal(U, NANO // 2, WALLET, "same", now=T0)
    b = led.request_withdrawal(U, NANO // 2, WALLET, "same", now=T0)
    assert a["withdrawal_id"] == b["withdrawal_id"]
    assert led.balances(U)["held_for_withdrawal"] == NANO // 2
    with pytest.raises(LedgerError):
        led.request_withdrawal(U, NANO // 4, WALLET, "same", now=T0)


def test_approve_replay_and_no_reject_after_signing(led):
    deposit(led)
    wd = led.request_withdrawal(U, NANO // 2, WALLET, "w1", now=T0)
    led.approve_withdrawal(wd["withdrawal_id"], "admin", now=T0)
    assert led.approve_withdrawal(wd["withdrawal_id"], "admin", now=T0)["status"] == "approved"
    led.sign_withdrawal(wd["withdrawal_id"], MockSigner(), now=T0)
    with pytest.raises(LedgerError):
        led.reject_withdrawal(wd["withdrawal_id"], "admin", now=T0)


def test_signer_failure_not_stuck(led):
    deposit(led)
    wd = led.request_withdrawal(U, NANO // 2, WALLET, "w1", now=T0)
    led.approve_withdrawal(wd["withdrawal_id"], "admin", now=T0)
    with pytest.raises(LedgerError):
        led.sign_withdrawal(wd["withdrawal_id"], MockSigner(fail=True), now=T0)
    # still approved, retry works, funds intact
    led.sign_withdrawal(wd["withdrawal_id"], MockSigner(), now=T0)
    led.settle_withdrawal(wd["withdrawal_id"], "unknown", now=T0)
    assert led.balances(U)["held_for_withdrawal"] == NANO // 2  # no refund on unknown
    led.settle_withdrawal(wd["withdrawal_id"], "failed", now=T0)
    assert led.balances(U)["available"] == NANO
    assert led.verify() == []


def test_wallet_mismatch_blocked_both_sides(led):
    intent = led.create_deposit_intent(U, NANO, "d1", now=T0)
    view = {"tx_hash": "tx9", "amount_nano": NANO, "from_wallet": "STRANGER",
            "to_wallet": led.treasury, "final": True}
    out = led.observe_deposit(intent["correlation_id"], view, dict(view), now=T0)
    assert out["status"] != "confirmed"
    assert led.balances(U)["available"] == 0
    deposit(led, req="d2", tx="tx2")
    with pytest.raises(LedgerError):
        led.request_withdrawal(U, NANO // 2, "OTHER_WALLET", "w1", now=T0)


def test_actual_amount_credits_and_replay_no_double_credit(led):
    intent = led.create_deposit_intent(U, NANO, "d1", now=T0)
    view = {"tx_hash": "tx1", "amount_nano": NANO // 2, "from_wallet": WALLET,
            "to_wallet": led.treasury, "final": True}
    out = led.observe_deposit(intent["correlation_id"], view, dict(view), now=T0)
    assert out["status"] == "confirmed"  # actual 0.5 credited, not requested 1
    assert out["credited_amount_nano"] == NANO // 2
    assert deposit(led, req="d2", tx="tx2")["status"] == "confirmed"
    again = deposit(led, req="d2", tx="tx2")  # same intent replay
    assert again["status"] == "confirmed"
    assert led.balances(U)["available"] == NANO // 2 + NANO
    assert led.verify() == []


def test_pending_before_final_no_credit(led):
    out = deposit(led, final=False)
    assert out["status"] == "pending"
    assert led.balances(U)["available"] == 0


def test_rpc_disagreement_latches_until_admin_clears(led):
    intent = led.create_deposit_intent(U, NANO, "d1", now=T0)
    view = {"tx_hash": "tx1", "amount_nano": NANO, "from_wallet": WALLET,
            "to_wallet": led.treasury, "final": True}
    led.observe_deposit(intent["correlation_id"], view, None, now=T0)
    assert led.stops()["rpc_dispute"] is True
    # Sources agreeing later does NOT reopen by itself.
    out = led.observe_deposit(intent["correlation_id"], view, dict(view), now=T0)
    assert out["status"] != "confirmed"
    assert led.balances(U)["available"] == 0
    led.resolve_rpc_dispute("admin", now=T0)
    out = led.observe_deposit(intent["correlation_id"], view, dict(view), now=T0)
    assert out["status"] == "confirmed"
    assert led.balances(U)["available"] == NANO


def test_unified_stops_and_emergency(led):
    deposit(led)
    led.set_stop("stop_withdrawals", True, "admin", now=T0)
    with pytest.raises(LedgerError):
        led.request_withdrawal(U, NANO // 2, WALLET, "w1", now=T0)
    led.set_stop("stop_withdrawals", False, "admin", now=T0)
    led.emergency_stop(True, "admin", now=T0)  # one side closes both
    stops = led.stops()
    assert stops["stop_deposits"] and stops["stop_withdrawals"] and stops["stop_games"]
    with pytest.raises(LedgerError):
        led.create_deposit_intent(U, NANO // 2, "d9", now=T0)
    with pytest.raises(LedgerError):
        led.hold_for_game(U, NANO // 2, "g1", now=T0)
    led.emergency_stop(False, "admin", now=T0)


def test_caps_rolling_24h(led):
    with pytest.raises(LedgerError):  # per-tx cap 1
        led.create_deposit_intent(U, 2 * NANO, "big", now=T0)
    with pytest.raises(LedgerError):  # below minimum 0.1
        led.create_deposit_intent(U, NANO // 20, "small", now=T0)
    for i in range(3):  # user daily cap 3
        deposit(led, req=f"d{i}", tx=f"tx{i}")
    with pytest.raises(LedgerError):
        led.create_deposit_intent(U, NANO, "d4", now=T0 + 3600)
    # After the rolling window passes, it opens again.
    out = deposit(led, req="d5", tx="tx5", now=T0 + 86401)
    assert out["status"] == "confirmed"


def test_expired_intent(led):
    intent = led.create_deposit_intent(U, NANO, "d1", now=T0)
    assert led.expire_intents(now=T0 + 901) == 1
    view = {"tx_hash": "tx1", "amount_nano": NANO, "from_wallet": WALLET,
            "to_wallet": led.treasury, "final": True}
    out = led.observe_deposit(intent["correlation_id"], view, dict(view), now=T0 + 902)
    assert out["status"] == "confirmed" and out["late"] is True
    assert led.balances(U)["available"] == NANO  # late actual, once


def test_outbox_dedup_amount_and_single_requested_message(led):
    deposit(led)
    wd = led.request_withdrawal(U, NANO // 2, WALLET, "w1", now=T0)
    history = led.outbox_history(U)
    keys = [h["correlation_id"] + ":" + h["status"] for h in history]
    assert len(keys) == len(set(keys))  # no duplicate message
    assert keys.count(wd["correlation_id"] + ":requested") == 1
    for h in history:  # amount_nano in every payload
        assert "amount_nano" in json.loads(h["payload"])


def test_outbox_permanent_403_never_delivered_or_retried(led):
    deposit(led)
    calls = []

    def send(payload):
        calls.append(payload["dedup_key"])
        raise PermanentDeliveryError("403 bot not started")

    led.dispatch_outbox(send, now=T0)
    first = len(calls)
    assert first > 0
    led.dispatch_outbox(send, now=T0 + 100000)  # no infinite retry
    assert len(calls) == first
    history = led.outbox_history(U)
    assert history and all(h["state"] == "failed_permanent" for h in history)
    assert all(h["delivered_at"] is None for h in history)  # not "notified"
    assert all(h["sent_at"] is not None for h in history)  # sent != delivered


def test_outbox_transient_retry_backoff_then_delivered(led):
    deposit(led)
    state = {"fail": True}
    seen = []

    def send(payload):
        seen.append(payload["dedup_key"])
        if state["fail"]:
            raise TransientDeliveryError("network")

    assert led.dispatch_outbox(send, now=T0) == 0
    n = len(seen)
    led.dispatch_outbox(send, now=T0 + 1)  # inside backoff: nothing resent
    assert len(seen) == n
    state["fail"] = False
    assert led.dispatch_outbox(send, now=T0 + 100) > 0
    assert all(h["state"] == "delivered" for h in led.outbox_history(U))


def test_ledger_append_only_and_reversal(led):
    deposit(led)
    tx_id = led.conn.execute(
        "SELECT tx_id FROM ledger_tx WHERE kind='deposit_credit'").fetchone()[0]
    with pytest.raises(sqlite3.Error):
        led.conn.execute("UPDATE ledger_entries SET delta=1")
    led.conn.rollback()
    with pytest.raises(LedgerError):
        led.reverse_tx(tx_id, "", "admin", now=T0)
    led.reverse_tx(tx_id, "wrong credit, test", "admin", now=T0)
    assert led.balances(U)["available"] == 0
    assert led.verify() == []
    with pytest.raises(sqlite3.Error):  # cannot reverse twice
        led.reverse_tx(tx_id, "again", "admin", now=T0)
    led.conn.rollback()


def test_solvency_halt_latches(led):
    deposit(led)
    led.hot_wallet_balance_nano = NANO  # must be slightly MORE than owed
    assert led.check_solvency(now=T0) is False
    assert led.stops()["halt_solvency"] is True
    with pytest.raises(LedgerError):
        led.request_withdrawal(U, NANO // 2, WALLET, "w1", now=T0)
    led.hot_wallet_balance_nano = 100 * NANO
    led.clear_solvency_halt("admin", now=T0)
    assert led.stops()["halt_solvency"] is False


def test_game_hold_buckets_and_verify(led):
    deposit(led)
    led.hold_for_game(U, NANO // 4, "g1", now=T0)
    bal = led.balances(U)
    assert bal["held_for_game"] == NANO // 4
    assert bal["available"] == NANO - NANO // 4
    led.release_game_hold(U, NANO // 4, "g1", now=T0)
    assert led.balances(U)["available"] == NANO
    assert led.verify() == []


def test_money_must_be_int_nano(led):
    for bad in (1.5, True, "100", 0, -5):
        with pytest.raises(LedgerError):
            led.create_deposit_intent(U, bad, f"bad{bad}", now=T0)


def test_startup_gate_newer_schema_refused(tmp_path):
    db = str(tmp_path / "led.sqlite")
    UnifiedLedger(db)
    conn = sqlite3.connect(db)
    conn.execute("PRAGMA user_version=99")
    conn.commit(); conn.close()
    with pytest.raises(LedgerError):
        UnifiedLedger(db)


def test_startup_gate_legacy_unknown_schema_refused(tmp_path):
    db = str(tmp_path / "old.sqlite")
    conn = sqlite3.connect(db)
    conn.execute("CREATE TABLE balances(user_id INTEGER)")
    conn.commit(); conn.close()
    with pytest.raises(LedgerError):  # migrate on a copy, never open silently
        UnifiedLedger(db)


def test_startup_gate_foreign_key_damage_refused(tmp_path):
    db = str(tmp_path / "fk.sqlite")
    led = UnifiedLedger(db)
    led.bind_wallet(U, WALLET, now=T0)
    led.conn.execute("PRAGMA foreign_keys=OFF")
    led.conn.execute(
        "INSERT INTO ledger_entries(tx_id,user_id,account,delta) "
        "VALUES(99999,?, 'available', 1)", (U,))
    led.conn.close()
    with pytest.raises(LedgerError):
        UnifiedLedger(db)


def test_outbox_max_attempts_and_needs_bot_start(led):
    deposit(led)

    def send(payload):
        raise TransientDeliveryError("network")

    now = T0
    for _ in range(10):
        led.dispatch_outbox(send, now=now)
        now += 4000
    history = led.outbox_history(U)
    assert all(h["state"] == "failed_permanent" for h in history)
    assert all(h["attempts"] <= 8 for h in history)
    assert all(h["needs_bot_start"] for h in history)
    assert all(h["delivered_at"] is None for h in history)


def test_outbox_payload_audience_and_destination(led):
    intent = led.create_deposit_intent(U, NANO, "d1", now=T0)
    view = {"tx_hash": "tx1", "amount_nano": NANO, "from_wallet": WALLET,
            "to_wallet": led.treasury, "final": True}
    led.observe_deposit(intent["correlation_id"], view, None, now=T0)  # alert
    sent = []
    led.dispatch_outbox(sent.append, now=T0)
    for payload in sent:  # sender knows who + which text
        assert "user_id" in payload and "topic" in payload
        assert payload["audience"] in ("user", "admin")
    alerts = [p for p in sent if p["topic"] == "alert"]
    assert alerts and all(p["audience"] == "admin" for p in alerts)
    history = led.outbox_history(U)  # admin alerts never in user history
    assert all(json.loads(h["payload"])["audience"] == "user" for h in history)


# ---------- audit fixes ----------
def test_wallet_binding_unique_across_users(led):
    with pytest.raises(LedgerError):
        led.bind_wallet(99, WALLET, now=T0)  # shared wallet = deposit steal


def test_emergency_off_keeps_individual_stop_and_renotifies(led):
    led.set_stop("stop_games", True, "admin", now=T0)
    led.emergency_stop(True, "admin", now=T0)
    assert led.stops()["stop_deposits"] is True
    led.emergency_stop(False, "admin", now=T0)
    assert led.stops()["stop_games"] is True       # individual stop survives
    assert led.stops()["stop_deposits"] is False
    led.emergency_stop(True, "admin", now=T0)
    led.emergency_stop(False, "admin", now=T0)
    rows = led.conn.execute(
        "SELECT COUNT(*) FROM outbox WHERE topic='switch' "
        "AND correlation_id='emergency'").fetchone()[0]
    assert rows == 4  # every cycle notifies, none swallowed by dedup


def test_deposit_credit_blocked_during_stop_then_credits_once(led):
    intent = led.create_deposit_intent(U, NANO, "d-stop", now=T0)
    led.mark_submitted(U, intent["correlation_id"], now=T0)
    view = {"tx_hash": "tx-stop", "amount_nano": NANO, "from_wallet": WALLET,
            "to_wallet": led.treasury, "final": True}
    led.emergency_stop(True, "admin", now=T0)
    out = led.observe_deposit(intent["correlation_id"], view, dict(view), now=T0)
    assert out["status"] != "confirmed"
    assert led.balances(U)["available"] == 0
    led.emergency_stop(False, "admin", now=T0)
    out = led.observe_deposit(intent["correlation_id"], view, dict(view), now=T0)
    assert out["status"] == "confirmed"
    assert led.balances(U)["available"] == NANO
    assert led.verify() == []


def test_approve_blocked_by_stop_and_wallet_rebind(led):
    deposit(led)
    wd = led.request_withdrawal(U, NANO // 2, WALLET, "w-stop", now=T0)
    led.set_stop("stop_withdrawals", True, "admin", now=T0)
    with pytest.raises(LedgerError):
        led.approve_withdrawal(wd["withdrawal_id"], "admin", now=T0)
    led.set_stop("stop_withdrawals", False, "admin", now=T0)
    led.bind_wallet(U, "MOCK_WALLET_NEW", now=T0)
    with pytest.raises(LedgerError):
        led.approve_withdrawal(wd["withdrawal_id"], "admin", now=T0)
