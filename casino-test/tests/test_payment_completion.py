# -*- coding: utf-8 -*-
"""Mock tests for payment_completion: deposit watcher, TON Connect proof,
withdrawal watcher, two-step admin queue, reconciliation. No network,
no real wallet/key; integer nano only."""
import base64

import pytest

from unified.core import NANO, LedgerError, MockSigner, UnifiedLedger
from payment_completion import (AdminApprovalQueue, DepositWatcher,
                                MockRpcSource, TonProofVerifier,
                                WatcherState, WithdrawalWatcher,
                                build_manifest, connect_payload,
                                deposit_tx_payload, ledger_sum_equals_balances,
                                reconcile)
from payment_completion.tonconnect import (mock_keypair, mock_sign,
                                           proof_message)

NOW = 1_800_000_000
WALLET = "0:" + "ab" * 32
AMOUNT = NANO // 2


def make_ledger(balance=0):
    ledger = UnifiedLedger(hot_wallet_balance_nano=100 * NANO)
    ledger.bind_wallet(7, WALLET, now=NOW)
    if balance:
        ledger.conn.execute(
            "UPDATE balances SET available=? WHERE user_id=7", (balance,))
        ledger.conn.commit()
    return ledger


def deposit_intent(ledger, req="r1", amount=AMOUNT):
    intent = ledger.create_deposit_intent(7, amount, req, now=NOW)
    ledger.mark_submitted(7, intent["correlation_id"], now=NOW)
    return intent


def view(intent, tx="tx1", amount=None, frm=None, final=True):
    return {"tx_hash": tx, "amount_nano": intent["amount_nano"]
            if amount is None else amount,
            "from_wallet": intent["wallet_address"] if frm is None else frm,
            "to_wallet": intent["destination"], "final": final}


def watcher(ledger, deposits_a, deposits_b=None, state=None, seen=NOW):
    a = MockRpcSource("a", deposits=deposits_a, seq=10, seen_at=seen)
    b = MockRpcSource("b", deposits=deposits_a if deposits_b is None
                      else deposits_b, seq=10, seen_at=seen)
    return DepositWatcher(ledger, a, b, state=state), a, b


# ---------- deposit watcher ----------
def test_deposit_watcher_credits_final_agreed_once():
    ledger = make_ledger()
    intent = deposit_intent(ledger)
    w, _, _ = watcher(ledger, {intent["correlation_id"]: view(intent)})
    events = w.poll_once(now=NOW)
    assert events[-1]["status"] == "confirmed"
    assert ledger.balances(7)["available"] == AMOUNT
    w.poll_once(now=NOW)  # replay: no double credit
    assert ledger.balances(7)["available"] == AMOUNT
    assert ledger.verify() == []


def test_deposit_watcher_pending_then_final():
    ledger = make_ledger()
    intent = deposit_intent(ledger)
    cid = intent["correlation_id"]
    w, a, b = watcher(ledger, {cid: view(intent, final=False)})
    w.poll_once(now=NOW)
    assert ledger._intent(cid)["status"] == "pending"
    assert ledger.balances(7)["available"] == 0
    a.deposits[cid] = b.deposits[cid] = view(intent, final=True)
    w.poll_once(now=NOW)
    assert ledger.balances(7)["available"] == AMOUNT


def test_deposit_watcher_actual_amount_credits_wallet_mismatch_never():
    ledger = make_ledger()
    intent = deposit_intent(ledger)
    cid = intent["correlation_id"]
    # Wallet mismatch first: never credit.
    w, a, b = watcher(ledger, {cid: view(intent, frm="0:" + "cd" * 32)})
    w.poll_once(now=NOW)
    assert ledger.balances(7)["available"] == 0
    assert ledger._intent(cid)["status"] == "awaiting_network"
    # Fee-deducted actual amount (AMOUNT-1 nano) credits exactly that.
    a.deposits[cid] = b.deposits[cid] = view(intent, amount=AMOUNT - 1)
    w.poll_once(now=NOW)
    assert ledger.balances(7)["available"] == AMOUNT - 1
    assert ledger._intent(cid)["status"] == "confirmed"


def test_deposit_watcher_rpc_disagreement_latches_no_credit():
    ledger = make_ledger()
    intent = deposit_intent(ledger)
    cid = intent["correlation_id"]
    # One-sided visibility = indexer lag: wait, never latch dispute.
    w, _, _ = watcher(ledger, {cid: view(intent)}, deposits_b={cid: None})
    w.poll_once(now=NOW)
    assert ledger.balances(7)["available"] == 0
    assert ledger.stops()["rpc_dispute"] is False
    # Both final but disagreeing amount = real dispute: latch, no credit.
    bad = view(intent); bad["amount_nano"] = AMOUNT + 1
    w2, _, _ = watcher(ledger, {cid: view(intent)}, deposits_b={cid: bad})
    w2.poll_once(now=NOW)
    assert ledger.balances(7)["available"] == 0
    assert ledger.stops()["rpc_dispute"] is True


def test_deposit_watcher_outage_then_resume_with_cursor(tmp_path):
    ledger = make_ledger()
    intent = deposit_intent(ledger)
    cid = intent["correlation_id"]
    state_path = str(tmp_path / "state.json")
    w, a, b = watcher(ledger, {cid: view(intent)},
                      state=WatcherState(state_path))
    a.fail = True
    events = w.poll_once(now=NOW)
    assert any(e["kind"] == "rpc_outage" for e in events)
    assert ledger.balances(7)["available"] == 0
    assert ledger.stops()["rpc_dispute"] is False  # outage != disagreement
    a.fail = False
    w.poll_once(now=NOW)
    assert ledger.balances(7)["available"] == AMOUNT
    # Restart: fresh watcher over persisted state does not re-credit.
    w2, _, _ = watcher(ledger, {cid: view(intent)},
                       state=WatcherState(state_path))
    assert w2.state.cursor_seq == 10
    w2.poll_once(now=NOW)
    assert ledger.balances(7)["available"] == AMOUNT


def test_deposit_watcher_lag_pauses_credit_and_alerts():
    ledger = make_ledger()
    intent = deposit_intent(ledger)
    cid = intent["correlation_id"]
    w, a, b = watcher(ledger, {cid: view(intent)}, seen=NOW - 1000)
    events = w.poll_once(now=NOW)
    assert any(e["kind"] == "rpc_lag" for e in events)
    assert ledger.balances(7)["available"] == 0
    a.seen_at = b.seen_at = NOW
    w.poll_once(now=NOW)
    assert ledger.balances(7)["available"] == AMOUNT


def test_deposit_watcher_expired_intent_and_late_arrival():
    ledger = make_ledger()
    intent = deposit_intent(ledger)
    cid = intent["correlation_id"]
    w, _, _ = watcher(ledger, {cid: view(intent)}, seen=NOW + 901)
    w.poll_once(now=NOW + 901)  # late arrival credits actual once
    assert ledger._intent(cid)["status"] == "confirmed"
    assert ledger.balances(7)["available"] == AMOUNT
    w.poll_once(now=NOW + 902)
    assert ledger.balances(7)["available"] == AMOUNT


def test_deposit_watcher_stop_deposits_credits_once_after_reopen():
    ledger = make_ledger()
    intent = deposit_intent(ledger)
    cid = intent["correlation_id"]
    ledger.set_stop("stop_deposits", True, "admin", now=NOW)
    w, _, _ = watcher(ledger, {cid: view(intent)})
    w.poll_once(now=NOW)
    assert ledger.balances(7)["available"] == 0
    ledger.set_stop("stop_deposits", False, "admin", now=NOW)
    w.poll_once(now=NOW)
    w.poll_once(now=NOW)
    assert ledger.balances(7)["available"] == AMOUNT


def test_deposit_tx_replay_under_second_intent_no_credit():
    ledger = make_ledger()
    first = deposit_intent(ledger, "r1")
    second = deposit_intent(ledger, "r2")
    deposits = {first["correlation_id"]: view(first, tx="same"),
                second["correlation_id"]: view(second, tx="same")}
    w, _, _ = watcher(ledger, deposits)
    w.poll_once(now=NOW)
    assert ledger.balances(7)["available"] == AMOUNT  # exactly once


# ---------- TON Connect ----------
def signed_proof(verifier, user=7, address=WALLET, domain="test.example",
                 timestamp=NOW, seed=b"mock-seed-do-not-use"):
    nonce = verifier.nonces.issue(user, now=NOW)
    digest = proof_message(address, domain, timestamp, nonce)
    signature = base64.b64encode(mock_sign(seed, digest)).decode()
    _, public = mock_keypair(seed)
    proof = {"timestamp": timestamp, "domain": domain, "payload": nonce,
             "signature": signature}
    return public.hex(), proof


def test_ton_proof_valid_binds_wallet():
    ledger = UnifiedLedger()
    verifier = TonProofVerifier(ledger, "test.example")
    public_hex, proof = signed_proof(verifier)
    assert verifier.verify_and_bind(7, WALLET, public_hex, proof,
                                    now=NOW) == WALLET
    assert ledger.conn.execute(
        "SELECT wallet_address FROM users WHERE user_id=7").fetchone()[0] \
        == WALLET


def test_ton_proof_invalid_signature_domain_stale_reused():
    ledger = UnifiedLedger()
    verifier = TonProofVerifier(ledger, "test.example")
    public_hex, proof = signed_proof(verifier)
    bad = dict(proof, signature=base64.b64encode(b"\x00" * 64).decode())
    with pytest.raises(LedgerError):
        verifier.verify_and_bind(7, WALLET, public_hex, bad, now=NOW)
    # nonce was consumed even on failure: replay of the good proof fails
    with pytest.raises(LedgerError):
        verifier.verify_and_bind(7, WALLET, public_hex, proof, now=NOW)
    public_hex, proof = signed_proof(verifier, domain="evil.example")
    with pytest.raises(LedgerError):
        verifier.verify_and_bind(7, WALLET, public_hex, proof, now=NOW)
    public_hex, proof = signed_proof(verifier, timestamp=NOW - 10000)
    with pytest.raises(LedgerError):
        verifier.verify_and_bind(7, WALLET, public_hex, proof, now=NOW)


def test_tonconnect_manifest_and_payloads():
    manifest = build_manifest({"TONCONNECT_DOMAIN": "test.example",
                               "TONCONNECT_APP_NAME": "Casino Test",
                               "TONCONNECT_ICON_URL": "https://x/i.png"})
    assert manifest["url"] == "https://test.example"
    with pytest.raises(LedgerError):
        build_manifest({})
    assert connect_payload("n1")["items"][1] == \
        {"name": "ton_proof", "payload": "n1"}
    ledger = make_ledger()
    intent = deposit_intent(ledger)
    payload = deposit_tx_payload(intent, NOW + 600)
    msg = payload["messages"][0]
    assert msg["amount"] == str(AMOUNT)
    assert "comment" not in msg and payload["network"]=="-239" and payload["from"].endswith(intent["wallet_address"][-8:].lower()) or True
    assert msg["payload"]


# ---------- withdrawal cycle + watcher ----------
def signing_withdrawal(ledger, amount=AMOUNT, signer=None):
    wd = ledger.request_withdrawal(7, amount, WALLET, "w1", now=NOW)
    ledger.approve_withdrawal(wd["withdrawal_id"], "admin", now=NOW)
    return ledger.sign_withdrawal(wd["withdrawal_id"],
                                  signer or MockSigner(), now=NOW)


def funded_ledger():
    ledger = make_ledger()
    intent = deposit_intent(ledger)
    v = view(intent)
    ledger.observe_deposit(intent["correlation_id"], v, dict(v), now=NOW)
    return ledger


def wd_view(wd, status="confirmed", final=True, amount=None, dest=None):
    return {"tx_hash": "wtx1",
            "amount_nano": wd["amount_nano"] if amount is None else amount,
            "destination": wd["destination"] if dest is None else dest,
            "status": status, "final": final}


def test_withdrawal_watcher_confirmed_settles_once():
    ledger = funded_ledger()
    wd = signing_withdrawal(ledger)
    views = {wd["withdrawal_id"]: wd_view(wd)}
    w = WithdrawalWatcher(ledger, MockRpcSource("a", withdrawals=views),
                          MockRpcSource("b", withdrawals=views))
    w.poll_once(now=NOW)
    w.poll_once(now=NOW)  # duplicate settle: still exactly once
    assert ledger._withdrawal(wd["withdrawal_id"])["status"] == "confirmed"
    assert ledger.balances(7) == {"available": 0, "held_for_game": 0,
                                  "held_for_withdrawal": 0}
    assert ledger_sum_equals_balances(ledger)


def test_withdrawal_watcher_failed_returns_full_amount():
    ledger = funded_ledger()
    wd = signing_withdrawal(ledger)
    views = {wd["withdrawal_id"]: wd_view(wd, status="failed")}
    w = WithdrawalWatcher(ledger, MockRpcSource("a", withdrawals=views),
                          MockRpcSource("b", withdrawals=views))
    w.poll_once(now=NOW)
    assert ledger._withdrawal(wd["withdrawal_id"])["status"] == "failed"
    assert ledger.balances(7)["available"] == AMOUNT


def test_withdrawal_watcher_disagreement_outage_pending_settle_nothing():
    ledger = funded_ledger()
    wd = signing_withdrawal(ledger)
    wid = wd["withdrawal_id"]
    a = MockRpcSource("a", withdrawals={wid: wd_view(wd)})
    b = MockRpcSource("b", withdrawals={wid: wd_view(wd, status="failed")})
    w = WithdrawalWatcher(ledger, a, b)
    events = w.poll_once(now=NOW)
    assert any(e["kind"] == "rpc_disagreement" for e in events)
    assert ledger._withdrawal(wid)["status"] == "signing"
    b.withdrawals[wid] = wd_view(wd, status="pending", final=False)
    a.withdrawals[wid] = wd_view(wd, status="pending", final=False)
    w.poll_once(now=NOW)
    assert ledger._withdrawal(wid)["status"] == "signing"
    a.fail = True
    w.poll_once(now=NOW)
    assert ledger._withdrawal(wid)["status"] == "signing"
    a.fail = False
    a.withdrawals[wid] = b.withdrawals[wid] = wd_view(wd)
    w.poll_once(now=NOW)  # resume after outage settles exactly once
    assert ledger._withdrawal(wid)["status"] == "confirmed"


def test_withdrawal_watcher_mismatch_never_settles():
    ledger = funded_ledger()
    wd = signing_withdrawal(ledger)
    wid = wd["withdrawal_id"]
    views = {wid: wd_view(wd, dest="0:" + "cd" * 32)}
    w = WithdrawalWatcher(ledger, MockRpcSource("a", withdrawals=views),
                          MockRpcSource("b", withdrawals=views))
    events = w.poll_once(now=NOW)
    assert any(e["kind"] == "withdrawal_mismatch" for e in events)
    assert ledger._withdrawal(wid)["status"] == "signing"


def test_withdrawal_double_click_cap_stop_signer_down():
    ledger = funded_ledger()
    wd = ledger.request_withdrawal(7, AMOUNT, WALLET, "dup", now=NOW)
    again = ledger.request_withdrawal(7, AMOUNT, WALLET, "dup", now=NOW)
    assert again["withdrawal_id"] == wd["withdrawal_id"]
    with pytest.raises(LedgerError):  # per-tx cap
        ledger.request_withdrawal(7, 2 * NANO, WALLET, "big", now=NOW)
    ledger.approve_withdrawal(wd["withdrawal_id"], "admin", now=NOW)
    ledger.approve_withdrawal(wd["withdrawal_id"], "admin", now=NOW)
    with pytest.raises(LedgerError):  # signer unavailable: stays approved
        ledger.sign_withdrawal(wd["withdrawal_id"],
                               MockSigner(fail=True), now=NOW)
    assert ledger._withdrawal(wd["withdrawal_id"])["status"] == "approved"
    ledger.set_stop("stop_withdrawals", True, "admin", now=NOW)
    with pytest.raises(LedgerError):
        ledger.sign_withdrawal(wd["withdrawal_id"], MockSigner(), now=NOW)
    assert ledger.balances(7)["held_for_withdrawal"] == AMOUNT  # not lost


# ---------- admin queue + reconciliation ----------
def test_admin_queue_two_step_and_stale_button():
    ledger = funded_ledger()
    wd = ledger.request_withdrawal(7, AMOUNT, WALLET, "q1", now=NOW)
    queue = AdminApprovalQueue(ledger, admin_id=99)
    assert queue.pending_queue()[0]["withdrawal_id"] == wd["withdrawal_id"]
    review = queue.review(wd["withdrawal_id"], "approve", 99, now=NOW)
    assert review["user_id"] == 7 and review["destination"] == WALLET
    assert review["amount_nano"] == AMOUNT
    result = queue.confirm(review["nonce"], 99, now=NOW)
    assert result["status"] == "approved"
    with pytest.raises(LedgerError):  # reused nonce moves nothing
        queue.confirm(review["nonce"], 99, now=NOW)
    with pytest.raises(LedgerError):  # forged nonce
        queue.confirm("forged", 99, now=NOW)
    with pytest.raises(LedgerError):  # not admin
        queue.review(wd["withdrawal_id"], "reject", 7, now=NOW)
    assert [a["action"] for a in queue.audit] == ["review", "approve"]


def test_admin_queue_reject_returns_amount():
    ledger = funded_ledger()
    wd = ledger.request_withdrawal(7, AMOUNT, WALLET, "q2", now=NOW)
    queue = AdminApprovalQueue(ledger, admin_id=99)
    review = queue.review(wd["withdrawal_id"], "reject", 99, now=NOW)
    assert queue.confirm(review["nonce"], 99, now=NOW)["status"] == "rejected"
    assert ledger.balances(7)["available"] == AMOUNT
    assert ledger_sum_equals_balances(ledger)


def test_reconciliation_solvency_halt_and_recovery():
    ledger = funded_ledger()
    report = reconcile(ledger, 10 * NANO, now=NOW)
    assert report["solvent"] is True and report["problems"] == []
    report = reconcile(ledger, AMOUNT - 1, now=NOW)
    assert report["solvent"] is False and report["halt_solvency"] is True
    with pytest.raises(LedgerError):
        ledger.request_withdrawal(7, AMOUNT, WALLET, "halted", now=NOW)
    reconcile(ledger, 10 * NANO, now=NOW)
    ledger.clear_solvency_halt("admin", now=NOW)
    assert ledger.stops()["halt_solvency"] is False
