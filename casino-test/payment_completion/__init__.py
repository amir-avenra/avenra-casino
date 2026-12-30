"""Deposit+withdrawal completion base (TEST/MOCK ONLY, no real money).

Built by us on the latest casino-test code; external AI reviews gaps only.
Credit/settle logic stays in unified.core — this package only observes,
verifies proofs, queues admin approval and reconciles.
"""
from .deposit_watcher import DepositWatcher
from .providers import (TonApiSource, ToncenterSource, canonical_address,
                        hot_wallet_from_env, validate_ton_address)
from .telegram_auth import verify_init_data
from .ton_cell import comment_payload_b64, decode_comment_boc
from .rpc import HttpRpcSource, MockRpcSource, RpcUnavailable
from .state import StateError, WatcherState
from .tonconnect import (NonceStore, TonProofVerifier, build_manifest,
                         connect_payload, deposit_tx_payload, manifest_url,
                         public_base_url, tonconnect_domain)
from .withdrawal_watcher import (AdminApprovalQueue, WithdrawalWatcher,
                                 ledger_sum_equals_balances, reconcile)

__all__ = ["DepositWatcher", "WithdrawalWatcher", "AdminApprovalQueue",
           "MockRpcSource", "HttpRpcSource", "RpcUnavailable",
           "WatcherState", "StateError", "NonceStore", "TonProofVerifier",
           "build_manifest", "connect_payload", "deposit_tx_payload",
           "public_base_url", "manifest_url", "tonconnect_domain",
           "reconcile", "ledger_sum_equals_balances",
           "ToncenterSource", "TonApiSource", "canonical_address",
           "validate_ton_address", "hot_wallet_from_env",
           "comment_payload_b64", "decode_comment_boc", "verify_init_data"]
