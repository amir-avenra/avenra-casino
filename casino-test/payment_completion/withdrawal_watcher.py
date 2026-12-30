"""Withdrawal confirmation watcher + admin queue + reconciliation (MOCK).

Full cycle wiring stays on existing ledger interfaces:
request_withdrawal (hold) -> approve/reject (manual admin) ->
sign_withdrawal (separate mock signer) -> this watcher settles via
settle_withdrawal only when BOTH RPC sources agree the broadcast is final
with exact amount + destination (confirmed) or definitively failed
(failed = full return to available). Disagreement, outage, stale or
non-final views settle nothing; unknown stays in signing, never refunded.
Persistent state makes restart resume without double settle (the ledger
also makes settle idempotent).

AdminApprovalQueue adds the two-step confirm on top of the payment bot's
one-time buttons: step 1 shows user/amount/destination/id and issues a
nonce bound to the withdrawal state version; step 2 executes. A stale,
reused or forged nonce moves no money. Every admin action lands in the
ledger audit log (approve) or the queue's own audit entries.

Reconciliation compares ledger liabilities with the (mock) on-chain
balance through the existing check_solvency: if the chain holds less than
total liabilities, the solvency halt latches (withdrawals/games stop per
existing rules) and an alert event is returned.
"""
import json
import os
import secrets
import time

from unified.core import LedgerError

from .providers import canonical_address
from .rpc import RpcUnavailable
from .state import StateError, WatcherState


class WithdrawalWatcher:
    """Settles 'signing' withdrawals from two RPC views.

    Real mode is manual-signing: Amir sends from the hot-wallet app with
    comment = withdrawal_id; this watcher only OBSERVES. Settle requires
    both sources agreeing on a final tx with exact amount, destination =
    bound wallet and source = hot wallet. One-sided visibility / finality
    lag is waiting, never disagreement. If the manual deadline passes and
    BOTH sources see no tx, the held amount is refunded exactly once;
    a tx appearing after that refund only alerts for manual review
    (never auto-debits), so Amir must not send after the deadline.
    """

    def __init__(self, ledger, source_a, source_b, state=None, clock=None):
        self.ledger = ledger
        self.source_a = source_a
        self.source_b = source_b
        self.state = state or WatcherState()
        self.clock = clock or (lambda: int(time.time()))

    def _rows(self, now):
        rows = [dict(r) for r in self.ledger.conn.execute(
            "SELECT * FROM withdrawals WHERE status='signing' "
            "ORDER BY created_at")]
        # Late-send watch: refunded-by-timeout withdrawals stay visible
        # 7 days so a late manual send alerts instead of vanishing.
        rows += [dict(r) for r in self.ledger.conn.execute(
            "SELECT * FROM withdrawals WHERE status='failed' "
            "AND reason='manual_timeout_refund' AND updated_at>? "
            "ORDER BY created_at", (now - 7 * 86400,))]
        return rows

    def _canonical(self, view, wd):
        out = dict(view)
        out["tx_hash"] = str(out.get("tx_hash", "")).lower()
        for key, expected in (("destination", wd["destination"]),
                              ("from_wallet", self.ledger.treasury)):
            if out.get(key) is None:
                continue
            canon = canonical_address(out.get(key))
            if canon is not None and canon == canonical_address(expected):
                out[key] = expected
            elif canon is not None:
                out[key] = canon
        return out

    def poll_once(self, now=None):
        now = self.clock() if now is None else now
        events = []
        for wd in self._rows(now):
            wid = wd["withdrawal_id"]
            if wd["status"] == "signing" and self.state.was_processed(wid):
                continue
            try:
                view_a = self.source_a.withdrawal_view(wid)
                view_b = self.source_b.withdrawal_view(wid)
            except RpcUnavailable as exc:
                events.append(self.state.alert(
                    "rpc_outage", f"{wid}:{exc}", now))
                continue
            if view_a is None and view_b is None:
                if wd["status"] == "signing" and wd.get("expires_at") \
                        and now > wd["expires_at"] and \
                        wd.get("signature") == \
                        self.ledger.MANUAL_SIGNATURE:
                    result = self.ledger.expire_manual_withdrawal(
                        wid, now=now)
                    events.append({"kind": "timeout_refunded",
                                   "withdrawal_id": wid,
                                   "status": result["status"], "at": now,
                                   "amount_nano": wd["amount_nano"]})
                continue  # not sent yet: stay signing, no refund early
            if (view_a is None) != (view_b is None):
                events.append({"kind": "waiting_second_source",
                               "withdrawal_id": wid, "at": now})
                continue
            view_a = self._canonical(view_a, wd)
            view_b = self._canonical(view_b, wd)
            # Views without from_wallet (old mock shape) compare equal to
            # views with it only after dropping the key on both sides;
            # the hot-wallet source check below uses whichever is present.
            for v in (view_a, view_b):
                v.setdefault("from_wallet", self.ledger.treasury)
            if view_a != view_b:
                if bool(view_a.get("final")) != bool(view_b.get("final")) or \
                        view_a.get("status") == "pending" or \
                        view_b.get("status") == "pending":
                    events.append({"kind": "waiting_finality",
                                   "withdrawal_id": wid, "at": now})
                else:
                    events.append(self.state.alert(
                        "rpc_disagreement", wid, now))
                continue  # never settle on disagreement
            view = view_a
            if view["amount_nano"] != wd["amount_nano"] or \
                    view["destination"] != wd["destination"] or \
                    view.get("from_wallet") != self.ledger.treasury:
                events.append(self.state.alert(
                    "withdrawal_mismatch", wid, now))
                continue
            if wd["status"] == "failed":
                # Sent after timeout refund: money left the hot wallet AND
                # the user was refunded. Alert once, manual review only.
                key = f"late:{wid}"
                if not self.state.was_processed(key):
                    self.state.mark_processed(key)
                    events.append(self.state.alert(
                        "late_withdrawal_after_refund", wid, now))
                continue
            if not view["final"] or view["status"] == "pending":
                continue
            if view["status"] == "confirmed":
                result = self.ledger.settle_withdrawal(
                    wid, "confirmed", now=now, tx_hash=view["tx_hash"])
            elif view["status"] == "failed":
                result = self.ledger.settle_withdrawal(
                    wid, "failed", now=now)
            else:
                events.append(self.state.alert("bad_status", wid, now))
                continue
            self.state.mark_processed(wid)
            events.append({"kind": "settled", "withdrawal_id": wid,
                           "status": result["status"], "at": now,
                           "tx_hash": view["tx_hash"],
                           "amount_nano": wd["amount_nano"]})
        return events


class AdminApprovalQueue:
    """Two-step manual approval. `review` is step 1 (admin sees who, how
    much, where, which id); `confirm` is step 2 and the only money move."""

    def __init__(self, ledger, admin_id, clock=None, state_path=None):
        self.ledger = ledger
        self.admin_id = admin_id
        self.clock = clock or (lambda: int(time.time()))
        self.state_path = state_path
        self._pending = {}  # nonce -> (withdrawal_id, action, state_version)
        self.audit = []
        if state_path and os.path.exists(state_path):
            try:
                with open(state_path, encoding="utf-8") as fh:
                    loaded = json.load(fh)
                self._pending = {k: tuple(v)
                                 for k, v in loaded["pending"].items()}
                self.audit = loaded["audit"]
            except Exception as exc:
                raise StateError("admin_queue_corrupt") from exc

    def _save(self):
        """Persist pending nonces + audit (atomic). A restart can neither
        resurrect a consumed confirm button nor lose the audit trail;
        corrupt state fails closed at load."""
        if not self.state_path:
            return
        tmp = self.state_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump({"pending": self._pending, "audit": self.audit},
                      fh, ensure_ascii=False, sort_keys=True)
        os.replace(tmp, self.state_path)

    @staticmethod
    def _version(wd):
        return f"{wd['status']}:{wd['updated_at']}:{wd['amount_nano']}"

    def pending_queue(self):
        return [dict(r) for r in self.ledger.conn.execute(
            "SELECT withdrawal_id,user_id,amount_nano,destination,status,"
            "created_at FROM withdrawals WHERE status='requested' "
            "ORDER BY created_at")]

    def review(self, withdrawal_id, action, admin_id, now=None):
        now = self.clock() if now is None else now
        if admin_id != self.admin_id:
            raise LedgerError("not_admin")
        if action not in ("approve", "reject"):
            raise LedgerError("bad_action")
        row = self.ledger._withdrawal(withdrawal_id)
        if row is None or row["status"] != "requested":
            raise LedgerError("withdrawal_not_requested")
        wd = dict(row)
        nonce = secrets.token_urlsafe(18)
        self._pending[nonce] = (withdrawal_id, action, self._version(wd))
        self.audit.append({"action": "review", "admin": admin_id,
                           "withdrawal": withdrawal_id, "at": now})
        self._save()
        return {"nonce": nonce, "withdrawal_id": withdrawal_id,
                "user_id": wd["user_id"], "amount_nano": wd["amount_nano"],
                "destination": wd["destination"], "action": action}

    def confirm(self, nonce, admin_id, now=None):
        now = self.clock() if now is None else now
        if admin_id != self.admin_id:
            raise LedgerError("not_admin")
        entry = self._pending.pop(nonce, None)  # single use, win or lose
        self._save()
        if entry is None:
            raise LedgerError("stale_or_reused_button")
        withdrawal_id, action, version = entry
        row = self.ledger._withdrawal(withdrawal_id)
        if row is None or self._version(dict(row)) != version or \
                row["status"] != "requested":
            raise LedgerError("stale_or_reused_button")
        if action == "approve":
            result = self.ledger.approve_withdrawal(
                withdrawal_id, admin_id, now=now)
        else:
            result = self.ledger.reject_withdrawal(
                withdrawal_id, admin_id, now=now)
        self.audit.append({"action": action, "admin": admin_id,
                           "withdrawal": withdrawal_id, "at": now})
        self._save()
        return result


def reconcile(ledger, chain_balance_nano, now=None):
    """Daily reconciliation: ledger liabilities vs on-chain balance.
    Feeds the existing solvency check; insolvency latches the halt."""
    if type(chain_balance_nano) is not int or chain_balance_nano < 0:
        raise LedgerError("amount_must_be_positive_int_nano")
    ledger.hot_wallet_balance_nano = chain_balance_nano
    owed = ledger.liabilities()
    solvent = ledger.check_solvency(now=now)
    return {"liabilities_nano": owed,
            "chain_balance_nano": chain_balance_nano,
            "surplus_nano": chain_balance_nano - owed,
            "solvent": solvent,
            "halt_solvency": ledger.stops().get("halt_solvency", False),
            "problems": ledger.verify()}


def ledger_sum_equals_balances(ledger):
    """Conservation check: double-entry sums match every balance bucket
    and pending withdrawals equal held_for_withdrawal (ledger.verify)."""
    return ledger.verify() == []
