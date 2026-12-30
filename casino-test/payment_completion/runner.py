"""One-round runner wiring deposit + withdrawal watchers (MOCK ONLY).

    PAYMENT_MOCK_RPC=1 CASINO_LEDGER_TEST_DB=/path/test.db \
        python3 -m payment_completion.runner --once

Without PAYMENT_MOCK_RPC=1 it builds the two independent provider sources
(Toncenter for A, TonAPI for B) from env (PAYMENT_RPC_A_URL/_KEY,
PAYMENT_RPC_B_URL/_KEY, PAYMENT_HOT_WALLET); with no env configured every
poll reports rpc_outage and moves no money — fail closed by construction.
State files: PAYMENT_WATCHER_STATE_DIR (default ./watcher-state), holding
watcher cursors, ton_proof nonces and the admin approval queue.
--loop runs rounds forever (PAYMENT_WATCHER_INTERVAL seconds, default 15);
start-test.sh only starts it when PAYMENT_WATCHERS=1 (test flag).
"""
import argparse
import json
import os
import time

from unified.core import NANO, UnifiedLedger, caps_from_env

from .deposit_watcher import DepositWatcher
from .providers import TonApiSource, ToncenterSource, hot_wallet_from_env
from .rpc import MockRpcSource
from .tonconnect import NonceStore
from .state import WatcherState
from .withdrawal_watcher import (AdminApprovalQueue, WithdrawalWatcher,
                                 reconcile)


def build(now=None):
    now = int(time.time()) if now is None else now
    db = os.environ.get("CASINO_LEDGER_TEST_DB", ":memory:")
    # Test hot/receiving wallet: env only, no code default. Unset keeps
    # the mock treasury; an invalid configured address fails closed.
    treasury = hot_wallet_from_env() or "MOCK_TREASURY"
    ledger = UnifiedLedger(db, treasury=treasury,
                           hot_wallet_balance_nano=100 * NANO,
                           caps=caps_from_env())
    # Watchers share the test DB with the ledger service: WAL + busy
    # timeout so concurrent polls never fail on a locked database.
    ledger.conn.execute("PRAGMA journal_mode=WAL")
    ledger.conn.execute("PRAGMA busy_timeout=5000")
    state_dir = os.environ.get("PAYMENT_WATCHER_STATE_DIR", "watcher-state")
    os.makedirs(state_dir, exist_ok=True)
    if os.environ.get("PAYMENT_MOCK_RPC") == "1":
        source_a = MockRpcSource("a", seq=0, seen_at=now)
        source_b = MockRpcSource("b", seq=0, seen_at=now)
    else:
        source_a, source_b = ToncenterSource("a"), TonApiSource("b")
    deposit = DepositWatcher(
        ledger, source_a, source_b,
        state=WatcherState(os.path.join(state_dir, "deposit.json")))
    withdrawal = WithdrawalWatcher(
        ledger, source_a, source_b,
        state=WatcherState(os.path.join(state_dir, "withdrawal.json")))
    # Persistent nonce store + admin queue live beside watcher state so a
    # restart cannot resurrect consumed nonces/buttons (fail closed on
    # corrupt files). Admin id from env; queue unused until payment bot
    # wiring, but its state seam is ready and tested.
    nonces = NonceStore(path=os.path.join(state_dir, "nonces.json"))
    admin_queue = AdminApprovalQueue(
        ledger, os.environ.get("PAYMENT_ADMIN_ID", ""),
        state_path=os.path.join(state_dir, "admin-queue.json"))
    return ledger, deposit, withdrawal, source_a, nonces, admin_queue


def real_withdrawal():
    return os.environ.get("PAYMENT_REAL_WITHDRAWAL_TEST") == "1"


def deposit_only():
    return (os.environ.get("PAYMENT_DEPOSIT_ONLY") == "1"
            or (os.environ.get("PAYMENT_REAL_DEPOSIT_TEST") == "1"
                and not real_withdrawal()))

def run_once(now=None):
    now = int(time.time()) if now is None else now
    ledger, deposit, withdrawal, source_a, _n, _q = build(now=now)
    if deposit_only():
        # Real-network smallest test: deposits only. No withdrawal
        # watcher, no solvency reconcile against mock liabilities,
        # no signing path is even polled.
        return {"deposit": deposit.poll_once(now=now),
                "mode": "real_deposit_only"
                if os.environ.get("PAYMENT_REAL_DEPOSIT_TEST") == "1"
                else "deposit_only"}
    events = {"deposit": deposit.poll_once(now=now),
              "withdrawal": withdrawal.poll_once(now=now)}
    if real_withdrawal():
        # Real manual-signing stage: observe + settle only. No solvency
        # reconcile against test liabilities (mock seed balance is not
        # backed 1:1 on-chain) and no signing path exists here.
        events["mode"] = "real_deposit_withdrawal_manual_sign"
        return events
    try:
        events["reconciliation"] = reconcile(
            ledger, source_a.account_balance_nano(), now=now)
    except Exception as exc:  # outage: report, never guess a balance
        events["reconciliation"] = {"error": type(exc).__name__}
    return events


def run_loop(interval=None):  # pragma: no cover - exercised via --once
    interval = int(os.environ.get("PAYMENT_WATCHER_INTERVAL", "15")) \
        if interval is None else interval
    while True:
        print(json.dumps(run_once(), ensure_ascii=False, default=str),
              flush=True)
        time.sleep(interval)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--once", action="store_true")
    parser.add_argument("--loop", action="store_true")
    args = parser.parse_args()
    if args.loop:
        run_loop()
    else:
        print(json.dumps(run_once(), ensure_ascii=False, default=str))
