"""Deposit watcher: separate process seam over UnifiedLedger (MOCK ONLY).

Reads two independent RPC sources, builds the two views in the exact shape
ledger.observe_deposit(correlation_id, view_a, view_b) already expects and
hands them over. Credit logic is NOT rewritten here: actual-amount credit,
anti-replay, RPC-dispute latch, stop switches and finality all stay
inside the ledger.

Safety rules of this layer:
- A source outage/timeout/stale head moves no money and does not latch the
  ledger's rpc_dispute; the intent is simply retried on a later poll.
- Lag: if either source's head is older than lag_threshold seconds (or its
  seq falls behind the other source by more than lag_seq), auto-credit
  pauses and an alert is recorded; nothing is observed until sources are
  fresh again.
- Persistent cursor: the last fully processed head seq and every credited
  correlation_id survive restart, so resume after outage never re-credits
  (the ledger also refuses double credit by tx_hash).
- Expiry sweeper runs ledger.expire_intents each poll; late deposits credit the
  actual received amount; dust/excess alert for manual review.
"""
import time

from .providers import canonical_address
from .rpc import RpcUnavailable
from .state import WatcherState

OPEN_STATUSES = ("created", "awaiting_network", "pending")


class DepositWatcher:
    def __init__(self, ledger, source_a, source_b, state=None,
                 lag_threshold=120, lag_seq=50, clock=None):
        self.ledger = ledger
        self.source_a = source_a
        self.source_b = source_b
        self.state = state or WatcherState()
        self.lag_threshold = lag_threshold
        self.lag_seq = lag_seq
        self.clock = clock or (lambda: int(time.time()))

    def _open_intents(self, now=None):
        marks = ",".join("?" * len(OPEN_STATUSES))
        rows = [dict(r) for r in self.ledger.conn.execute(
            f"SELECT * FROM deposit_intents WHERE status IN ({marks}) "
            "ORDER BY created_at", OPEN_STATUSES)]
        # Late-arrival watch: expired intents stay visible to the watcher
        # for 7 days so money sent after expiry alerts for manual review
        # instead of vanishing silently. Never auto-credited (ledger).
        if now is not None:
            rows += [dict(r) for r in self.ledger.conn.execute(
                "SELECT * FROM deposit_intents WHERE status='expired' "
                "AND expires_at>? ORDER BY created_at", (now - 7 * 86400,))]
        return rows

    def _lag_ok(self, now, events):
        try:
            head_a, head_b = self.source_a.head(), self.source_b.head()
        except RpcUnavailable:
            events.append(self.state.alert("rpc_outage", "head", now))
            return None
        for name, head in (("a", head_a), ("b", head_b)):
            if now - head["seen_at"] > self.lag_threshold:
                events.append(self.state.alert(
                    "rpc_lag", f"source_{name}_stale", now))
                return None
        if abs(head_a["seq"] - head_b["seq"]) > self.lag_seq:
            events.append(self.state.alert("rpc_lag", "seq_gap", now))
            return None
        return min(head_a["seq"], head_b["seq"])

    @staticmethod
    def _canonical(view, intent):
        """Reconcile raw vs friendly address forms and hash case between
        the two providers, so format differences never latch rpc_dispute.
        Addresses equal to the intent's (in any form) become the intent
        strings the ledger checks exactly; others become canonical raw,
        which still mismatches and only alerts."""
        if view is None:
            return None
        out = dict(view)
        out["tx_hash"] = str(out.get("tx_hash", "")).lower()
        for key, expected in (("from_wallet", intent["wallet_address"]),
                              ("to_wallet", intent["destination"])):
            canon = canonical_address(out.get(key))
            if canon is not None and canon == canonical_address(expected):
                out[key] = expected
            elif canon is not None:
                out[key] = canon
        return out

    def poll_once(self, now=None):
        """One sweep. Returns list of event dicts (alerts + intent results)."""
        now = self.clock() if now is None else now
        events = []
        expired = self.ledger.expire_intents(now=now)
        if expired:
            events.append({"kind": "expired", "count": expired, "at": now})
        head_seq = self._lag_ok(now, events)
        if head_seq is None:
            return events  # outage/lag: no auto-credit this round
        for intent in self._open_intents(now=now):
            cid = intent["correlation_id"]
            if self.state.was_processed(cid) and \
                    intent["status"] in ("confirmed", "failed"):
                continue  # open/expired re-observed: ledger is idempotent
            try:
                view_a = self.source_a.deposit_view(cid)
                view_b = self.source_b.deposit_view(cid)
            except RpcUnavailable:
                events.append(self.state.alert("rpc_outage", cid, now))
                continue  # retry next poll; cursor does not skip it
            if view_a is None and view_b is None:
                continue  # not seen yet on either source: normal waiting
            if (view_a is None) != (view_b is None):
                # Indexers lag each other by seconds on mainnet. One-sided
                # visibility is waiting, NOT an RPC dispute: never latch.
                events.append({"kind": "waiting_second_source",
                               "correlation_id": cid, "at": now})
                continue
            if bool(view_a.get("final")) != bool(view_b.get("final")):
                events.append({"kind": "waiting_finality",
                               "correlation_id": cid, "at": now})
                continue
            view_a = self._canonical(view_a, intent)
            view_b = self._canonical(view_b, intent)
            result = self.ledger.observe_deposit(cid, view_a, view_b, now=now)
            events.append({"kind": "observed", "correlation_id": cid,
                           "status": result["status"], "at": now,
                           "credited_amount_nano":
                               result.get("credited_amount_nano")})
            if result["status"] in ("confirmed", "failed"):
                self.state.mark_processed(cid)
        self.state.advance_cursor(head_seq)
        return events

    def run_forever(self, interval=15, max_rounds=None):  # pragma: no cover
        rounds = 0
        while max_rounds is None or rounds < max_rounds:
            self.poll_once()
            rounds += 1
            time.sleep(interval)
