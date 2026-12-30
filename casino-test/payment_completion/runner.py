"""One-round runner wiring deposit + withdrawal watchers (MOCK ONLY).

    PAYMENT_MOCK_RPC=1 CASINO_LEDGER_TEST_DB=/path/test.db \
        python3 -m payment_completion.runner --once

Without PAYMENT_MOCK_RPC=1 it builds HttpRpcSource seams from env
(PAYMENT_RPC_A_URL / PAYMENT_RPC_B_URL); with no env configured every poll
reports rpc_outage and moves no money — fail closed by construction.
State files: PAYMENT_WATCHER_STATE_DIR (default ./watcher-state).
"""
import argparse
import json
import os
import time

from unified.core import NANO, UnifiedLedger

from .deposit_watcher import DepositWatcher
from .rpc import HttpRpcSource, MockRpcSource
from .state import WatcherState
from .withdrawal_watcher import WithdrawalWatcher, reconcile


def build(now=None):
    now = int(time.time()) if now is None else now
    db = os.environ.get("CASINO_LEDGER_TEST_DB", ":memory:")
    ledger = UnifiedLedger(db, hot_wallet_balance_nano=100 * NANO)
    state_dir = os.environ.get("PAYMENT_WATCHER_STATE_DIR", "watcher-state")
    os.makedirs(state_dir, exist_ok=True)
    if os.environ.get("PAYMENT_MOCK_RPC") == "1":
        source_a = MockRpcSource("a", seq=0, seen_at=now)
        source_b = MockRpcSource("b", seq=0, seen_at=now)
    else:
        source_a, source_b = HttpRpcSource("a"), HttpRpcSource("b")
    deposit = DepositWatcher(
        ledger, source_a, source_b,
        state=WatcherState(os.path.join(state_dir, "deposit.json")))
    withdrawal = WithdrawalWatcher(
        ledger, source_a, source_b,
        state=WatcherState(os.path.join(state_dir, "withdrawal.json")))
    return ledger, deposit, withdrawal, source_a


def run_once(now=None):
    now = int(time.time()) if now is None else now
    ledger, deposit, withdrawal, source_a = build(now=now)
    events = {"deposit": deposit.poll_once(now=now),
              "withdrawal": withdrawal.poll_once(now=now)}
    try:
        events["reconciliation"] = reconcile(
            ledger, source_a.account_balance_nano(), now=now)
    except Exception as exc:  # outage: report, never guess a balance
        events["reconciliation"] = {"error": type(exc).__name__}
    return events


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args()
    print(json.dumps(run_once(), ensure_ascii=False, default=str))
