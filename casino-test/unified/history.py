"""Read-only unified history (deposit / withdrawal / game) for one user.

Reads the real ledger tables only; never writes, expires or moves money.
Each item carries a `detail` block; a field is present only when the ledger
actually holds it (no admin ids, reasons or signatures are exposed).
Amounts are signed integer nano GRAM. USD is NOT computed here: it is a
display-only equivalent added by the client from the current price.
"""
import re

from .core import BUCKETS, LedgerError, UnifiedLedger

FILTERS = ("all", "deposit", "withdraw", "game")
MAX_LIMIT = 50

# Status codes shown as chips in the Mini App:
# done / waiting (awaiting confirmation) / review / rejected / expired
_DEPOSIT_STATUS = {"created": "waiting", "awaiting_network": "waiting",
                   "pending": "review", "confirmed": "done",
                   "failed": "rejected", "expired": "expired"}
_WITHDRAW_STATUS = {"requested": "waiting", "approved": "review",
                    "signing": "review", "confirmed": "done",
                    "rejected": "rejected", "failed": "rejected"}
_GAMES = {"poker": "پوکر", "hokm": "حکم", "nardi": "تخته‌نرد",
          "penalty": "پنالتی", "race": "مسابقهٔ ماشین", "crash": "کرش",
          "trade": "مسابقهٔ ترید"}
_SEED_PREFIX = "phone-test-fund-"

_INDEX_SQL = """
SELECT ts, key FROM (
  SELECT created_at AS ts, 'd:'||correlation_id AS key, 'deposit' AS cat
    FROM deposit_intents WHERE user_id=:u
  UNION ALL
  SELECT created_at, 'w:'||withdrawal_id, 'withdraw'
    FROM withdrawals WHERE user_id=:u
  UNION ALL
  SELECT MAX(t.created_at), 'g:'||t.correlation_id, 'game'
    FROM ledger_tx t JOIN ledger_entries e ON e.tx_id=t.tx_id
    WHERE e.user_id=:u AND t.kind IN
      ('game_hold','game_release','game_settle','game_prize')
      AND t.correlation_id NOT GLOB 'bet:nardi:*:cube[0-9]*'
    GROUP BY t.correlation_id
  UNION ALL
  SELECT t.created_at, 'r:'||t.tx_id,
         CASE WHEN o.kind LIKE 'deposit%' THEN 'deposit'
              WHEN o.kind LIKE 'withdrawal%' THEN 'withdraw'
              ELSE 'game' END
    FROM ledger_tx t JOIN ledger_tx o ON o.tx_id=t.reverses_tx_id
    WHERE t.kind='reversal' AND EXISTS(
      SELECT 1 FROM ledger_entries e WHERE e.tx_id=t.tx_id AND e.user_id=:u)
)
WHERE (:f='all' OR cat=:f)
  AND (:cts IS NULL OR ts<:cts OR (ts=:cts AND key<:ckey))
ORDER BY ts DESC, key DESC LIMIT :n
"""


def _item(key, category, title, amount, status, ts, note="", counted=True,
          **detail):
    return {"id": key, "category": category, "title": title,
            "amount_nano": amount, "status": status, "ts": ts,
            "note": note, "counted": counted,
            "detail": {k: v for k, v in detail.items() if v}}


def _status_times(conn, user_id, correlation_id, topic):
    """{status: time} of the state changes the ledger recorded (outbox)."""
    return {r["status"]: r["created_at"] for r in conn.execute(
        "SELECT status, created_at FROM outbox WHERE correlation_id=? "
        "AND user_id=? AND topic=?", (correlation_id, user_id, topic))}


def _steps(keys, done, mark, times):
    """First `done` steps are done, the next one is `mark` (current/failed),
    the rest are todo. A time is attached only if the ledger recorded it."""
    out = []
    for i, (key, source) in enumerate(keys):
        state = "done" if i < done else mark if i == done else "todo"
        step = {"key": key, "state": state}
        if state != "todo" and source in times:
            step["ts"] = times[source]
        out.append(step)
    return out


def _deposit_steps(status, raw, times):
    # Deposits have NO admin approval step: they are credited after finality.
    # (step, outbox status that dates it)
    seen = raw == "pending" or "pending" in times
    keys = [("created", "created"), ("network", "pending"),
            ("final", "confirmed")]
    if status == "done":
        return _steps(keys, 3, "current", times)
    done = 2 if seen else 1
    if status in ("rejected", "expired"):
        times = dict(times)
        end = times.get("expired" if status == "expired" else "failed")
        if end:
            times[keys[done][1]] = end
        else:
            times.pop(keys[done][1], None)
        return _steps(keys, done, "failed", times)
    return _steps(keys, done, "current", times)


def _withdraw_steps(raw, approved, times):
    keys = [("created", "requested"), ("admin", "approved"),
            ("network", "signing"), ("final", "confirmed")]
    if raw == "confirmed":
        return _steps(keys, 4, "current", times)
    # "signing" only means sending has started: not yet proven on chain.
    done = 2 if approved else 1
    if raw in ("rejected", "failed"):
        times = dict(times)
        end = times.get(raw)
        if end:
            times[keys[done][1]] = end
        return _steps(keys, done, "failed", times)
    return _steps(keys, done, "current", times)


def _deposit(conn, user_id, key, ref, ts, now):
    d = conn.execute("SELECT * FROM deposit_intents WHERE correlation_id=? "
                     "AND user_id=?", (ref, user_id)).fetchone()
    status = _DEPOSIT_STATUS[d["status"]]
    # Display only: an unswept, overdue intent reads as expired. No write.
    if d["status"] in ("created", "awaiting_network") and d["expires_at"] < now:
        status = "expired"
    amount = d["amount_nano"]
    if status == "done":
        credited = conn.execute(
            "SELECT SUM(e.delta) FROM ledger_tx t JOIN ledger_entries e "
            "ON e.tx_id=t.tx_id WHERE t.correlation_id=? AND e.user_id=? "
            "AND t.kind='deposit_credit' AND e.account='available'",
            (ref, user_id)).fetchone()[0]
        if credited is not None:
            amount = credited
    title = ("واریز آزمایشی"
             if d["client_request_id"].startswith(_SEED_PREFIX) else "واریز")
    note = "" if status == "done" else (
        "هنوز به موجودی اضافه نشده" if status in ("waiting", "review")
        else "به موجودی اضافه نشد")
    return _item(
        key, "deposit", title, amount, status, ts, note, status == "done",
        ref=ref, comment=ref, from_wallet=d["wallet_address"],
        to_wallet=d["destination"],
        steps=_deposit_steps(status, d["status"],
                             _status_times(conn, user_id, ref, "deposit")))


def _withdrawal(conn, user_id, key, ref, ts):
    w = conn.execute("SELECT * FROM withdrawals WHERE withdrawal_id=? "
                     "AND user_id=?", (ref, user_id)).fetchone()
    status = _WITHDRAW_STATUS[w["status"]]
    if w["status"] == "failed" and w["reason"] == "manual_timeout_refund":
        status = "expired"
    note = {"done": "", "waiting": "مبلغ رزرو شده",
            "review": "مبلغ رزرو شده"}.get(status, "مبلغ به موجودی برگشت")
    cid = w["correlation_id"]
    times = _status_times(conn, user_id, cid, "withdrawal")
    times.setdefault("requested", w["created_at"])
    # The on-chain comment exists only for a manual send (= withdrawal id).
    manual = w["signature"] == UnifiedLedger.MANUAL_SIGNATURE
    approved = bool(w["approved_by"]) or w["status"] in ("approved", "signing")
    return _item(
        key, "withdraw", "برداشت", -w["amount_nano"], status, ts, note,
        status not in ("rejected", "expired"), ref=ref,
        comment=ref if manual else None, to_wallet=w["destination"],
        steps=_withdraw_steps(w["status"], approved, times))


def _game(conn, user_id, key, ref, ts):
    # Nardi cube extras are separate bet ids (…:cube2) of the SAME match:
    # fold them into the base row so history shows one net match row.
    rows = conn.execute(
        "SELECT t.kind, e.account, e.delta FROM ledger_tx t "
        "JOIN ledger_entries e ON e.tx_id=t.tx_id "
        "WHERE (t.correlation_id=? OR t.correlation_id GLOB ?) "
        "AND e.user_id=?",
        (ref, ref + ":cube[0-9]*" if ref.startswith("bet:nardi:")
         else ref + "\x00nomatch", user_id)).fetchall()
    # Net result = change across all of the user's buckets (hold/release move
    # money between buckets and so net to zero). Reversals are separate rows.
    net = sum(r["delta"] for r in rows
              if r["kind"] != "reversal" and r["account"] in BUCKETS)
    held = sum(r["delta"] for r in rows if r["account"] == "held_for_game")
    kinds = {r["kind"] for r in rows}
    if ref.startswith("prize:"):
        return _item(key, "game", "جایزهٔ گردونه", net, "done", ts, ref=ref)
    title = _GAMES.get(ref[4:].split(":")[0], "بازی") if ref.startswith("bet:") \
        else "بازی"
    if held > 0 and not kinds & {"game_settle", "game_release"}:
        return _item(key, "game", title, -held, "review", ts,
                     "بازی در جریان؛ شرط رزرو شده", ref=ref)
    note = "شرط برگشت داده شد" if "game_release" in kinds else (
        "برد" if net > 0 else "باخت" if net < 0 else "مساوی")
    return _item(key, "game", title, net, "done", ts, note, ref=ref)


def _reversal(conn, user_id, key, ref, ts):
    t = conn.execute(
        "SELECT o.kind, t.correlation_id FROM ledger_tx t JOIN ledger_tx o "
        "ON o.tx_id=t.reverses_tx_id WHERE t.tx_id=?", (ref,)).fetchone()
    net = sum(r["delta"] for r in conn.execute(
        "SELECT account, delta FROM ledger_entries WHERE tx_id=? AND user_id=?",
        (ref, user_id)) if r["account"] in BUCKETS)
    category = ("deposit" if t["kind"].startswith("deposit") else
                "withdraw" if t["kind"].startswith("withdrawal") else "game")
    return _item(key, category, "اصلاح دفتر", net, "done", ts, "اصلاح توسط مدیر",
                 ref=t["correlation_id"])


def user_history(ledger, user_id, filter="all", cursor=None, limit=10, now=None):
    """-> {"items": [...newest first], "next": cursor or None}."""
    if type(user_id) is not int:
        raise LedgerError("bad_user")
    if filter not in FILTERS:
        raise LedgerError("bad_filter")
    if type(limit) is not int:
        raise LedgerError("bad_limit")
    limit = max(1, min(limit, MAX_LIMIT))
    cts = ckey = None
    if cursor is not None:
        m = re.fullmatch(r"(\d{1,12})\|([dwgr]:.{1,200})", str(cursor))
        if not m:
            raise LedgerError("bad_cursor")
        cts, ckey = int(m.group(1)), m.group(2)
    now = ledger._now(now)
    conn = ledger.conn
    rows = conn.execute(_INDEX_SQL, {"u": user_id, "f": filter, "cts": cts,
                                     "ckey": ckey, "n": limit + 1}).fetchall()
    items = []
    for row in rows[:limit]:
        ts, key = row["ts"], row["key"]
        kind, ref = key[0], key[2:]
        if kind == "d":
            items.append(_deposit(conn, user_id, key, ref, ts, now))
        elif kind == "w":
            items.append(_withdrawal(conn, user_id, key, ref, ts))
        elif kind == "g":
            items.append(_game(conn, user_id, key, ref, ts))
        else:
            items.append(_reversal(conn, user_id, key, int(ref), ts))
    nxt = None
    if len(rows) > limit:
        nxt = f"{items[-1]['ts']}|{items[-1]['id']}"
    return {"items": items, "next": nxt}
