"""Casino adapter tests (test/mock only). Fixture style matches test_unified."""
import pytest

from unified.core import NANO, LedgerError, UnifiedLedger
from casino_test.adapter import CENT_NANO, CasinoLedgerAdapter

T0 = 1_800_000_000
U, V = 42, 43
WALLET = "MOCK_WALLET_U42"
WALLET_V = "MOCK_WALLET_U43"


@pytest.fixture()
def ad():
    ledger = UnifiedLedger(hot_wallet_balance_nano=100 * NANO)
    a = CasinoLedgerAdapter(ledger, enabled=True)
    a.mock_bind_wallet(U, WALLET, now=T0)
    a.mock_bind_wallet(V, WALLET_V, now=T0)
    return a


def funded(ad, cents=100, user=U, req="d1", tx="tx1"):
    """Mock-deposit `cents` (default 1.00 test unit = per-tx cap)."""
    out = ad.mock_deposit(user, cents, req, tx, now=T0)
    assert out["status"] == "confirmed"
    return out


def total_user_nano(ad, user=U):
    return sum(ad.balances_nano(user).values())


# ---------- flag / play-coin path ----------
def test_disabled_by_default_play_coin_path_untouched():
    ledger = UnifiedLedger(hot_wallet_balance_nano=100 * NANO)
    a = CasinoLedgerAdapter(ledger)  # enabled=False is the default
    assert a.get_balance_cents(U) == 200  # store.js START_COINS
    a.hold_bet(U, 50, "b1", now=T0)
    assert a.get_balance_cents(U) == 150
    with pytest.raises(LedgerError):
        a.hold_bet(U, 151, "b2", now=T0)
    # Ledger never touched: no users, no entries, no liabilities.
    assert ledger.liabilities() == 0
    assert ledger.conn.execute(
        "SELECT COUNT(*) FROM ledger_entries").fetchone()[0] == 0
    with pytest.raises(LedgerError):
        a.mock_deposit(U, 100, "d1", "tx1", now=T0)


# ---------- mock deposit ----------
def test_duplicate_deposit_does_not_double_credit(ad):
    funded(ad)
    again = ad.mock_deposit(U, 100, "d1", "tx1", now=T0)  # same request id
    assert again["status"] == "confirmed"
    assert ad.get_balance_cents(U) == 100
    # Same tx_hash replayed under a fresh intent: never credited again.
    replay = ad.mock_deposit(U, 50, "d2", "tx1", now=T0)
    assert replay["status"] != "confirmed"
    assert ad.get_balance_cents(U) == 100
    assert ad.verify() == []


def test_deposit_caps_locked_1_3_10(ad):
    with pytest.raises(LedgerError):  # per-tx cap 1.00
        ad.mock_deposit(U, 101, "big", "txbig", now=T0)
    with pytest.raises(LedgerError):  # minimum 0.10
        ad.mock_deposit(U, 9, "small", "txsmall", now=T0)
    funded(ad, req="c1", tx="ctx1")
    funded(ad, req="c2", tx="ctx2")
    funded(ad, req="c3", tx="ctx3")  # user daily 3.00 reached
    with pytest.raises(LedgerError):
        ad.mock_deposit(U, 10, "c4", "ctx4", now=T0)
    assert ad.get_balance_cents(U) == 300
    assert ad.verify() == []


# ---------- bet hold / settle / refund ----------
def test_bet_hold_settle_win_conserves_total(ad):
    funded(ad)
    before = total_user_nano(ad)
    ad.hold_bet(U, 40, "m1:42", now=T0)
    bal = ad.balances_nano(U)
    assert bal["available"] == 60 * CENT_NANO
    assert bal["held_for_game"] == 40 * CENT_NANO
    assert ad.get_balance_cents(U) == 60  # held stake not spendable
    ad.settle_bet("m1:42", 90, now=T0)  # win: stake back + 50 profit
    bal = ad.balances_nano(U)
    assert bal["available"] == 150 * CENT_NANO
    assert bal["held_for_game"] == 0
    # User gained exactly the 50-cent profit; house paid it (zero-sum).
    assert total_user_nano(ad) - before == 50 * CENT_NANO
    assert ad.verify() == []


def test_bet_settle_lose_and_push_and_partial(ad):
    funded(ad)
    ad.hold_bet(U, 30, "lose", now=T0)
    ad.settle_bet("lose", 0, now=T0)
    assert ad.get_balance_cents(U) == 70
    ad.hold_bet(U, 30, "push", now=T0)
    ad.settle_bet("push", 30, now=T0)
    assert ad.get_balance_cents(U) == 70
    ad.hold_bet(U, 30, "rake", now=T0)
    ad.settle_bet("rake", 27, now=T0)  # partial payout, 3 to house
    assert ad.get_balance_cents(U) == 67
    assert ad.balances_nano(U)["held_for_game"] == 0
    assert ad.verify() == []


def test_bet_refund_returns_stake(ad):
    funded(ad)
    ad.hold_bet(U, 25, "cancelled", now=T0)
    ad.refund_bet("cancelled", now=T0)
    assert ad.get_balance_cents(U) == 100
    assert ad.balances_nano(U)["held_for_game"] == 0
    assert ad.verify() == []


def test_bet_idempotency_keys(ad):
    funded(ad)
    ad.hold_bet(U, 40, "dup", now=T0)
    ad.hold_bet(U, 40, "dup", now=T0)  # replay: no second hold
    assert ad.balances_nano(U)["held_for_game"] == 40 * CENT_NANO
    with pytest.raises(LedgerError):  # same id, different stake
        ad.hold_bet(U, 41, "dup", now=T0)
    ad.settle_bet("dup", 40, now=T0)
    ad.settle_bet("dup", 40, now=T0)  # replay: no second payout
    assert ad.get_balance_cents(U) == 100
    with pytest.raises(LedgerError):
        ad.settle_bet("dup", 41, now=T0)
    with pytest.raises(LedgerError):  # settled bet cannot be refunded
        ad.refund_bet("dup", now=T0)
    assert ad.verify() == []


def test_two_player_pot_conserves(ad):
    funded(ad, req="du", tx="txu")
    funded(ad, user=V, req="dv", tx="txv")
    ad.hold_bet(U, 50, "pot:42", now=T0)
    ad.hold_bet(V, 50, "pot:43", now=T0)
    ad.settle_bet("pot:42", 100, now=T0)  # winner takes pot
    ad.settle_bet("pot:43", 0, now=T0)
    assert ad.get_balance_cents(U) == 150
    assert ad.get_balance_cents(V) == 50
    assert total_user_nano(ad, U) + total_user_nano(ad, V) == 200 * CENT_NANO
    assert ad.verify() == []


def test_hold_rejects_insufficient_and_bad_amounts(ad):
    funded(ad, cents=50)
    with pytest.raises(LedgerError):
        ad.hold_bet(U, 51, "too-big", now=T0)
    for bad in (0, -5, 1.5, "10", True):
        with pytest.raises(LedgerError):
            ad.hold_bet(U, bad, f"bad-{bad!r}", now=T0)
    assert ad.get_balance_cents(U) == 50
    assert ad.verify() == []


# ---------- mock withdrawal ----------
def test_withdrawal_holds_funds_no_double_spend(ad):
    funded(ad)
    wd = ad.mock_withdrawal_request(U, 70, WALLET, "w1", now=T0)
    bal = ad.balances_nano(U)
    assert bal["available"] == 30 * CENT_NANO
    assert bal["held_for_withdrawal"] == 70 * CENT_NANO
    with pytest.raises(LedgerError):  # held funds cannot be bet
        ad.hold_bet(U, 31, "bet-held", now=T0)
    with pytest.raises(LedgerError):  # ... nor withdrawn twice
        ad.mock_withdrawal_request(U, 31, WALLET, "w2", now=T0)
    # Double click, same client_request_id: one request, one hold.
    again = ad.mock_withdrawal_request(U, 70, WALLET, "w1", now=T0)
    assert again["withdrawal_id"] == wd["withdrawal_id"]
    assert ad.balances_nano(U)["held_for_withdrawal"] == 70 * CENT_NANO
    # Manual admin approval, then mock sign + settle.
    ad.admin_approve_withdrawal(wd["withdrawal_id"], "amir", now=T0)
    out = ad.mock_sign_and_settle_withdrawal(wd["withdrawal_id"], now=T0)
    assert out["status"] == "confirmed"
    assert ad.get_balance_cents(U) == 30
    assert ad.balances_nano(U)["held_for_withdrawal"] == 0
    assert ad.verify() == []


def test_withdrawal_reject_returns_funds(ad):
    funded(ad)
    wd = ad.mock_withdrawal_request(U, 100, WALLET, "w1", now=T0)
    ad.admin_reject_withdrawal(wd["withdrawal_id"], "amir", now=T0)
    assert ad.get_balance_cents(U) == 100
    assert ad.balances_nano(U)["held_for_withdrawal"] == 0
    assert ad.verify() == []


def test_withdrawal_only_to_connected_wallet(ad):
    funded(ad)
    with pytest.raises(LedgerError):
        ad.mock_withdrawal_request(U, 10, "SOMEONE_ELSE", "w1", now=T0)
    assert ad.get_balance_cents(U) == 100
    assert ad.verify() == []


# ---------- emergency stop ----------
def test_emergency_stop_blocks_all_but_returns_funds(ad):
    funded(ad)
    ad.hold_bet(U, 20, "in-play", now=T0)
    ad.emergency_stop(True, "amir", now=T0)
    with pytest.raises(LedgerError):  # deposits blocked
        ad.mock_deposit(U, 10, "d-stop", "tx-stop", now=T0)
    with pytest.raises(LedgerError):  # withdrawals blocked
        ad.mock_withdrawal_request(U, 10, WALLET, "w-stop", now=T0)
    with pytest.raises(LedgerError):  # new games blocked
        ad.hold_bet(U, 10, "new-bet", now=T0)
    ad.refund_bet("in-play", now=T0)  # returning funds still works
    assert ad.get_balance_cents(U) == 100
    ad.emergency_stop(False, "amir", now=T0)
    ad.hold_bet(U, 10, "after-stop", now=T0)
    assert ad.balances_nano(U)["held_for_game"] == 10 * CENT_NANO
    assert ad.verify() == []


# ---------- ledger sum equals balances ----------
def test_ledger_sum_equals_balances_after_mixed_flow(ad):
    funded(ad, req="m1", tx="mtx1")
    funded(ad, user=V, req="m2", tx="mtx2")
    ad.hold_bet(U, 60, "mix:42", now=T0)
    ad.hold_bet(V, 60, "mix:43", now=T0)
    ad.settle_bet("mix:42", 115, now=T0)  # pot minus 5 rake
    ad.settle_bet("mix:43", 0, now=T0)
    wd = ad.mock_withdrawal_request(U, 55, WALLET, "mw1", now=T0)
    ad.admin_approve_withdrawal(wd["withdrawal_id"], "amir", now=T0)
    ad.mock_sign_and_settle_withdrawal(wd["withdrawal_id"], now=T0)
    assert ad.verify() == []  # includes ledger-sum == balances per bucket
    # Conservation across every account incl. house/external.
    total = ad.ledger.conn.execute(
        "SELECT COALESCE(SUM(delta),0) FROM ledger_entries").fetchone()[0]
    assert total == 0
    assert ad.ledger.liabilities() == \
        total_user_nano(ad, U) + total_user_nano(ad, V)


# ---------- house prize (wheel) ----------
def test_prize_credit_idempotent_and_stop_blocked(ad):
    funded(ad)
    ad.credit_prize(U, 5, "wheel:2026-12-30", now=T0)
    ad.credit_prize(U, 5, "wheel:2026-12-30", now=T0)  # replay: no double
    assert ad.get_balance_cents(U) == 105
    with pytest.raises(LedgerError):
        ad.credit_prize(U, 3, "wheel:2026-12-30", now=T0)  # reused id
    ad.emergency_stop(True, "amir", now=T0)
    with pytest.raises(LedgerError):
        ad.credit_prize(U, 5, "wheel:next", now=T0)
    assert ad.get_balance_cents(U) == 105
    assert ad.verify() == []
