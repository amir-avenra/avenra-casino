"""Deposit+withdrawal completion base (TEST/MOCK ONLY, no real money).

Built by us on the latest casino-test code; external AI reviews gaps only.
Credit/settle logic stays in unified.core — this package only observes,
verifies proofs, queues admin approval and reconciles.
"""
from .deposit_watcher import DepositWatcher
from .rpc import HttpRpcSource, MockRpcSource, RpcUnavailable
from .state import StateError, WatcherState
from .tonconnect import (NonceStore, TonProofVerifier, build_manifest,
                         connect_payload, deposit_tx_payload)
from .withdrawal_watcher import (AdminApprovalQueue, WithdrawalWatcher,
                                 ledger_sum_equals_balances, reconcile)

__all__ = ["DepositWatcher", "WithdrawalWatcher", "AdminApprovalQueue",
           "MockRpcSource", "HttpRpcSource", "RpcUnavailable",
           "WatcherState", "StateError", "NonceStore", "TonProofVerifier",
           "build_manifest", "connect_payload", "deposit_tx_payload",
           "reconcile", "ledger_sum_equals_balances"]
