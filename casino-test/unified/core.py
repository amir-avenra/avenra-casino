"""Unified deposit+withdrawal ledger (TEST / MOCK ONLY).

One SQLite database, one append-only double-entry ledger, one set of stop
switches and one outbox for both sides. No real RPC, wallet, key or network.

Locked decisions (Amir / Kian, Team Core 2026-12-30):
- Money is integer nano only. Balances: available / held_for_game /
  held_for_withdrawal. Ledger is append-only; fixes are reversal rows that
  reference the original and carry reason + actor.
- Test caps: per transaction 1, per user rolling-24h 3, whole system
  rolling-24h 10 (test units); minimum deposit 0.1; deposit intent TTL 15 min.
- A pending withdrawal lives inside held_for_withdrawal and is never counted
  twice. Double click = same client_request_id = one request. The hot wallet
  must hold slightly more than total liabilities.
- RPC disagreement stops ALL credits and alerts; it never reopens by itself,
  only an admin clears it manually. Credit only after finality, with
  comment + wallet match and a unique tx_hash; the ACTUAL received amount
  is credited (network fee may make it e.g. 0.0999 for a 0.1 request),
  bounded by min-credit and the caps, excess alerted for manual review.
- Withdrawal only to the connected wallet, only after manual admin approval;
  the signer is a mock, separate from the game API.
- One stop source: stop_deposits / stop_withdrawals / stop_games.
  emergency_stop closes all three from either side.
- One outbox, dedup key = correlation_id + status, amount_nano in every
  payload. "Sent" != "delivered": a permanent 403 (bot not started/blocked)
  is never retried forever and never recorded as delivered; the status stays
  visible in the in-app history. Retry only transient errors, with backoff.
- Withdrawal state "requested" IS the admin queue (no second message);
  "signing" includes broadcast. Deposit states:
  created -> awaiting_network -> pending -> confirmed / failed / expired.
"""
import base64
import json
import os
import struct
import sqlite3
import time
import uuid

NANO = 1_000_000_000
DAY = 86400

# Locked test caps (nano).
PER_TX = 1 * NANO
USER_DAILY = 3 * NANO
GLOBAL_DAILY = 10 * NANO
MIN_DEPOSIT = NANO // 10
MIN_CREDIT = NANO // 100  # 0.01: below this, dust -> manual review
INTENT_TTL = 900

def caps_from_env(env=None):
    """Caps/TTL from env. Real-deposit test mode is tiny by default:
    0.01-100 TON per tx (inclusive; Amir cap 2026-12-30), 100 TON user and 100 TON global per rolling 24h,
    60-minute intent. Explicit *_NANO env values override (int only),
    except the real-mode minimum can never shrink the range above 0.01."""
    env = os.environ if env is None else env
    real = (env.get("PAYMENT_REAL_DEPOSIT_TEST") == "1"
            or env.get("PAYMENT_REAL_WITHDRAWAL_TEST") == "1")
    def val(name, default):
        raw = (env.get(name) or "").strip()
        if not raw: return default
        if not raw.isdigit() or int(raw) <= 0: raise LedgerError("payment_cap_env_invalid")
        return int(raw)
    return {
        "per_tx_cap": val("PAYMENT_PER_TX_CAP_NANO", 100*NANO if real else PER_TX),
        "user_daily_cap": val("PAYMENT_USER_DAILY_CAP_NANO", 100*NANO if real else USER_DAILY),
        "global_daily_cap": val("PAYMENT_GLOBAL_DAILY_CAP_NANO", 100*NANO if real else GLOBAL_DAILY),
        "min_deposit": min(val("PAYMENT_MIN_DEPOSIT_NANO", NANO//100 if real else MIN_DEPOSIT), NANO//100) if real else val("PAYMENT_MIN_DEPOSIT_NANO", MIN_DEPOSIT),
        # Real-money intent deadline is 60 minutes, never 60 seconds:
        # a stray env override (e.g. 60) must not shrink it.
        "intent_ttl": max(3600, val("PAYMENT_INTENT_TTL_SECONDS", 3600)) if real
                      else val("PAYMENT_INTENT_TTL_SECONDS", INTENT_TTL),
        # Real withdrawal: same 0.01-100 GRAM band as real deposit.
        "min_withdrawal": NANO // 100 if real else 0,
        "withdrawal_ttl": max(3600, val("PAYMENT_WITHDRAWAL_TTL_SECONDS", 3600))
                          if real else INTENT_TTL,
        # Withdrawal caps are separate and tighter than deposit caps
        # (Amir 2026-12-30): real defaults 10 GRAM per withdrawal,
        # 20 GRAM per user per rolling 24h, 50 GRAM whole system.
        # Manual admin approval stays mandatory regardless of amount.
        "withdrawal_per_tx_cap": val("PAYMENT_WITHDRAWAL_PER_TX_CAP_NANO", 10*NANO if real else PER_TX),
        "withdrawal_user_daily_cap": val("PAYMENT_WITHDRAWAL_USER_DAILY_CAP_NANO", 20*NANO if real else USER_DAILY),
        "withdrawal_global_daily_cap": val("PAYMENT_WITHDRAWAL_GLOBAL_DAILY_CAP_NANO", 50*NANO if real else GLOBAL_DAILY),
        # Large-amount / large-balance admin alert thresholds (real):
        # withdrawal >= 5 GRAM or user total balance >= 20 GRAM alerts.
        "withdrawal_alert_amount": val("PAYMENT_WITHDRAWAL_ALERT_AMOUNT_NANO", 5*NANO if real else PER_TX),
        "balance_alert_amount": val("PAYMENT_BALANCE_ALERT_AMOUNT_NANO", 20*NANO if real else 10*NANO),
    }

BUCKETS = ("available", "held_for_game", "held_for_withdrawal")
STOPS = ("stop_deposits", "stop_withdrawals", "stop_games")


class LedgerError(Exception):
    """Domain error; str(exc) is a stable machine-readable code."""


class PermanentDeliveryError(Exception):
    """e.g. Telegram 403: user never started the payment bot, or blocked it."""


class TransientDeliveryError(Exception):
    """Temporary network error; safe to retry with backoff."""


class MockSigner:
    """Separate mock signer. Never holds a real key."""

    def __init__(self, fail=False):
        self.fail = fail
        self.calls = []

    def sign(self, withdrawal_id, amount_nano, destination):
        self.calls.append((withdrawal_id, amount_nano, destination))
        if self.fail:
            raise LedgerError("signer_unavailable")
        return "mock_sig_" + uuid.uuid4().hex[:16]


SCHEMA = """
CREATE TABLE IF NOT EXISTS users(
  user_id INTEGER PRIMARY KEY, wallet_address TEXT,
  wallet_canonical TEXT, wallet_bound_at INTEGER, wallet_verified_at INTEGER,
  pending_wallet_address TEXT, pending_wallet_canonical TEXT,
  pending_wallet_requested_at INTEGER, pending_wallet_confirmed INTEGER,
  wallet_change_available_at INTEGER) STRICT;
CREATE TABLE IF NOT EXISTS balances(
  user_id INTEGER PRIMARY KEY REFERENCES users(user_id),
  available INTEGER NOT NULL DEFAULT 0 CHECK(available>=0),
  held_for_game INTEGER NOT NULL DEFAULT 0 CHECK(held_for_game>=0),
  held_for_withdrawal INTEGER NOT NULL DEFAULT 0 CHECK(held_for_withdrawal>=0)) STRICT;
CREATE TABLE IF NOT EXISTS ledger_tx(
  tx_id INTEGER PRIMARY KEY, kind TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE, correlation_id TEXT NOT NULL,
  reverses_tx_id INTEGER UNIQUE REFERENCES ledger_tx(tx_id),
  reason TEXT, actor TEXT NOT NULL, created_at INTEGER NOT NULL,
  CHECK(reverses_tx_id IS NULL OR length(trim(coalesce(reason,'')))>0)) STRICT;
CREATE TABLE IF NOT EXISTS ledger_entries(
  entry_id INTEGER PRIMARY KEY, tx_id INTEGER NOT NULL REFERENCES ledger_tx(tx_id),
  user_id INTEGER REFERENCES users(user_id),
  account TEXT NOT NULL CHECK(account IN
    ('available','held_for_game','held_for_withdrawal','external','house')),
  delta INTEGER NOT NULL CHECK(delta<>0),
  CHECK((user_id IS NULL)=(account IN ('external','house')))) STRICT;
CREATE TABLE IF NOT EXISTS switches(
  name TEXT PRIMARY KEY CHECK(name IN
    ('stop_deposits','stop_withdrawals','stop_games','rpc_dispute','halt_solvency')),
  is_on INTEGER NOT NULL CHECK(is_on IN (0,1))) STRICT;
INSERT OR IGNORE INTO switches VALUES
  ('stop_deposits',0),('stop_withdrawals',0),('stop_games',0),
  ('rpc_dispute',0),('halt_solvency',0);
CREATE TABLE IF NOT EXISTS deposit_intents(
  correlation_id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(user_id),
  client_request_id TEXT NOT NULL, wallet_address TEXT NOT NULL,
  destination TEXT NOT NULL, amount_nano INTEGER NOT NULL CHECK(amount_nano>0),
  status TEXT NOT NULL CHECK(status IN
    ('created','awaiting_network','pending','confirmed','failed','expired')),
  tx_hash TEXT UNIQUE, reason TEXT,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  UNIQUE(user_id, client_request_id)) STRICT;
CREATE TABLE IF NOT EXISTS withdrawals(
  withdrawal_id TEXT PRIMARY KEY, correlation_id TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(user_id),
  client_request_id TEXT NOT NULL, amount_nano INTEGER NOT NULL CHECK(amount_nano>0),
  destination TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN
    ('requested','approved','signing','confirmed','failed','rejected')),
  approved_by TEXT, signature TEXT, reason TEXT,
  tx_hash TEXT, expires_at INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE(user_id, client_request_id)) STRICT;
CREATE TABLE IF NOT EXISTS outbox(
  outbox_id INTEGER PRIMARY KEY, dedup_key TEXT NOT NULL UNIQUE,
  topic TEXT NOT NULL, correlation_id TEXT NOT NULL, user_id INTEGER,
  status TEXT NOT NULL, payload TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK(state IN ('pending','delivered','failed_permanent')),
  attempts INTEGER NOT NULL DEFAULT 0, next_retry_at INTEGER NOT NULL DEFAULT 0,
  sent_at INTEGER, delivered_at INTEGER, created_at INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS emergency_state(
  id INTEGER PRIMARY KEY CHECK(id=1), is_on INTEGER NOT NULL CHECK(is_on IN (0,1))) STRICT;
INSERT OR IGNORE INTO emergency_state VALUES (1,0);
CREATE TABLE IF NOT EXISTS audit_log(
  audit_id INTEGER PRIMARY KEY, action TEXT NOT NULL, actor TEXT NOT NULL,
  detail TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
CREATE TRIGGER IF NOT EXISTS lt_no_upd BEFORE UPDATE ON ledger_tx
  BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TRIGGER IF NOT EXISTS lt_no_del BEFORE DELETE ON ledger_tx
  BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TRIGGER IF NOT EXISTS le_no_upd BEFORE UPDATE ON ledger_entries
  BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TRIGGER IF NOT EXISTS le_no_del BEFORE DELETE ON ledger_entries
  BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TRIGGER IF NOT EXISTS au_no_upd BEFORE UPDATE ON audit_log
  BEGIN SELECT RAISE(ABORT,'append-only'); END;
CREATE TRIGGER IF NOT EXISTS au_no_del BEFORE DELETE ON audit_log
  BEGIN SELECT RAISE(ABORT,'append-only'); END;
"""


def _require_nano(amount):
    if type(amount) is not int or amount <= 0:  # rejects bool/float/str
        raise LedgerError("amount_must_be_positive_int_nano")
    return amount


SCHEMA_VERSION = 3
WALLET_CHANGE_COOLDOWN = DAY
MAX_DELIVERY_ATTEMPTS = 8


def _crc16_xmodem(data):
    crc = 0
    for b in data:
        crc ^= b << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if crc & 0x8000 else (crc << 1) & 0xFFFF
    return crc


def canonical_wallet(address):
    """Canonical wc:hex for a valid TON address, else None (mock/invalid)."""
    if not isinstance(address, str) or not address:
        return None
    try:
        if ":" in address:
            wc_s, hexpart = address.split(":", 1)
            wc = int(wc_s); raw = bytes.fromhex(hexpart)
            if len(raw) != 32 or wc not in (-1, 0):
                return None
            return f"{wc}:{raw.hex()}"
        if len(address) != 48:
            return None
        raw = base64.urlsafe_b64decode(address + "=" * (-len(address) % 4))
        if len(raw) != 36 or raw[0] & 0x7F not in (0x11, 0x51):
            return None
        if _crc16_xmodem(raw[:34]) != struct.unpack(">H", raw[34:36])[0]:
            return None
        return f"{struct.unpack('>b', raw[1:2])[0]}:{raw[2:34].hex()}"
    except Exception:
        return None


def _is_mock_wallet(address):
    return not address or str(address).startswith(("TESTWALLET", "MOCK"))


def _same_wallet(a, b):
    if not a or not b:
        return False
    ca, cb = canonical_wallet(a), canonical_wallet(b)
    return ca == cb if ca and cb else a == b


class UnifiedLedger:
    def __init__(self, db_path=":memory:", treasury="MOCK_TREASURY",
                 hot_wallet_balance_nano=10 ** 15, clock=None, caps=None):
        self.conn = sqlite3.connect(db_path, isolation_level=None, check_same_thread=False)  # service serializes with a lock
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA foreign_keys=ON")
        self.conn.execute("PRAGMA recursive_triggers=ON")
        self._startup_gate()
        self.conn.executescript(SCHEMA)
        self._migrate()
        self.conn.execute(f"PRAGMA user_version={SCHEMA_VERSION}")
        self.conn.commit()
        self.treasury = treasury
        self.hot_wallet_balance_nano = hot_wallet_balance_nano
        self.clock = clock or (lambda: int(time.time()))
        caps = caps or {}
        self.per_tx_cap = caps.get("per_tx_cap", PER_TX)
        self.user_daily_cap = caps.get("user_daily_cap", USER_DAILY)
        self.global_daily_cap = caps.get("global_daily_cap", GLOBAL_DAILY)
        self.min_deposit = caps.get("min_deposit", MIN_DEPOSIT)
        self.min_credit = caps.get("min_credit", MIN_CREDIT)
        self.intent_ttl = caps.get("intent_ttl", INTENT_TTL)
        self.min_withdrawal = caps.get("min_withdrawal", 0)
        self.withdrawal_ttl = caps.get("withdrawal_ttl", INTENT_TTL)
        self.withdrawal_per_tx_cap = caps.get("withdrawal_per_tx_cap", self.per_tx_cap)
        self.withdrawal_user_daily_cap = caps.get("withdrawal_user_daily_cap", self.user_daily_cap)
        self.withdrawal_global_daily_cap = caps.get("withdrawal_global_daily_cap", self.global_daily_cap)
        self.withdrawal_alert_amount = caps.get("withdrawal_alert_amount", 5*NANO)
        self.balance_alert_amount = caps.get("balance_alert_amount", 20*NANO)

    def _startup_gate(self):
        """Fail-closed before any money path opens (Thersa, msg 809):
        unknown/newer schema = full stop; legacy tables without a version
        must be migrated on a copy after backup, never opened silently;
        any integrity / foreign-key error stops the money path."""
        version = self.conn.execute("PRAGMA user_version").fetchone()[0]
        tables = {r[0] for r in self.conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table'")}
        if version > SCHEMA_VERSION:
            raise LedgerError("schema_newer_than_code")
        if version == 0 and tables:
            raise LedgerError("schema_unknown_migrate_on_copy")
        if version not in (0, 1, 2, SCHEMA_VERSION):
            raise LedgerError("schema_unknown")
        if version in (1, 2, SCHEMA_VERSION):
            expected = {"users", "balances", "ledger_tx", "ledger_entries",
                        "switches", "deposit_intents", "withdrawals",
                        "outbox", "audit_log"}
            if not expected.issubset(tables):
                raise LedgerError("schema_tables_missing")
        integrity = [r[0] for r in self.conn.execute("PRAGMA integrity_check")]
        if integrity != ["ok"]:
            raise LedgerError("integrity_check_failed")
        if self.conn.execute("PRAGMA foreign_key_check").fetchall():
            raise LedgerError("foreign_key_check_failed")

    def _migrate(self):
        """Additive migrations. v2: withdrawal tx/deadline. v3: per-user
        wallet binding (canonical uniqueness, pending change + cooldown).
        Existing users keep their wallet; a mock/empty binding with a
        confirmed deposit migrates to that proven sender wallet (Amir)."""
        wcols = {r[1] for r in self.conn.execute("PRAGMA table_info(withdrawals)")}
        ucols = {r[1] for r in self.conn.execute("PRAGMA table_info(users)")}
        with self._tx():
            if "tx_hash" not in wcols:
                self.conn.execute("ALTER TABLE withdrawals ADD COLUMN tx_hash TEXT")
            if "expires_at" not in wcols:
                self.conn.execute("ALTER TABLE withdrawals ADD COLUMN expires_at INTEGER")
            self.conn.execute(
                "CREATE UNIQUE INDEX IF NOT EXISTS withdrawals_tx_hash_uq "
                "ON withdrawals(tx_hash) WHERE tx_hash IS NOT NULL")
            for col, typ in (("wallet_canonical", "TEXT"),
                             ("wallet_bound_at", "INTEGER"),
                             ("wallet_verified_at", "INTEGER"),
                             ("pending_wallet_address", "TEXT"),
                             ("pending_wallet_canonical", "TEXT"),
                             ("pending_wallet_requested_at", "INTEGER"),
                             ("pending_wallet_confirmed", "INTEGER"),
                             ("wallet_change_available_at", "INTEGER")):
                if col not in ucols:
                    self.conn.execute(f"ALTER TABLE users ADD COLUMN {col} {typ}")
            # Backfill canonical + migrate mock/empty from confirmed deposit.
            for row in self.conn.execute(
                    "SELECT user_id,wallet_address FROM users").fetchall():
                uid, wallet = row[0], row[1]
                dep = self.conn.execute(
                    "SELECT wallet_address,created_at FROM deposit_intents "
                    "WHERE user_id=? AND status='confirmed' "
                    "ORDER BY created_at DESC LIMIT 1", (uid,)).fetchone()
                verified_at = None
                if _is_mock_wallet(wallet) and dep and canonical_wallet(dep[0]):
                    wallet, verified_at = dep[0], dep[1]
                elif dep and _same_wallet(wallet, dep[0]):
                    verified_at = dep[1]
                self.conn.execute(
                    "UPDATE users SET wallet_address=?,wallet_canonical=?,"
                    "wallet_bound_at=COALESCE(wallet_bound_at,?),"
                    "wallet_verified_at=COALESCE(wallet_verified_at,?) "
                    "WHERE user_id=?",
                    (wallet, canonical_wallet(wallet),
                     dep[1] if dep else None, verified_at, uid))
            self.conn.execute(
                "CREATE UNIQUE INDEX IF NOT EXISTS users_wallet_canonical_uq "
                "ON users(wallet_canonical) WHERE wallet_canonical IS NOT NULL")
            self.conn.execute(
                "CREATE UNIQUE INDEX IF NOT EXISTS users_pending_wallet_uq "
                "ON users(pending_wallet_canonical) "
                "WHERE pending_wallet_canonical IS NOT NULL")

    # ---------- internals ----------
    def _now(self, now):
        return self.clock() if now is None else now

    def _tx(self):
        return _Tx(self.conn)

    def _audit(self, action, actor, detail, now):
        self.conn.execute(
            "INSERT INTO audit_log(action,actor,detail,created_at) VALUES(?,?,?,?)",
            (action, str(actor), json.dumps(detail, ensure_ascii=False), now))

    def _emit(self, topic, correlation_id, status, amount_nano, user_id, now, dedup_suffix=None, **extra):
        """One outbox row per correlation_id+status; amount always present.
        audience: alerts/switches are admin-only, never sent to the user or
        shown in the user's mini-app history (Daniel, msg 813)."""
        audience = "admin" if topic in ("alert", "switch") else "user"
        payload = {"amount_nano": amount_nano, "status": status, "topic": topic,
                   "user_id": user_id, "audience": audience,
                   "correlation_id": correlation_id, **extra}
        self.conn.execute(
            "INSERT OR IGNORE INTO outbox(dedup_key,topic,correlation_id,user_id,"
            "status,payload,created_at) VALUES(?,?,?,?,?,?,?)",
            (f"{correlation_id}:{status}" + (f":{dedup_suffix}" if dedup_suffix else ""),
             topic, correlation_id, user_id, status,
             json.dumps(payload, ensure_ascii=False), now))

    def _emergency(self):
        try:
            row = self.conn.execute(
                "SELECT is_on FROM emergency_state WHERE id=1").fetchone()
        except Exception:
            return False
        return bool(row and row[0])

    def _switch(self, name):
        raw = bool(self.conn.execute(
            "SELECT is_on FROM switches WHERE name=?", (name,)).fetchone()[0])
        # Emergency is its own flag OR'd over the three stops: turning
        # emergency off must not clear an individually-set stop.
        if name in STOPS and self._emergency():
            return True
        return raw

    def _set_switch(self, name, on, actor, now):
        self.conn.execute("UPDATE switches SET is_on=? WHERE name=?", (int(on), name))
        self._audit("switch", actor, {"name": name, "on": bool(on)}, now)
        # Unique dedup per event: a second emergency cycle must notify
        # again, not be swallowed by the first cycle's outbox row.
        self._emit("switch", name, "on" if on else "off", 0, None, now,
                   dedup_suffix=uuid.uuid4().hex)

    def _ensure_user(self, user_id):
        self.conn.execute("INSERT OR IGNORE INTO users(user_id) VALUES(?)", (user_id,))
        self.conn.execute(
            "INSERT OR IGNORE INTO balances(user_id) VALUES(?)", (user_id,))

    def _post(self, kind, idempotency_key, correlation_id, entries, actor, now,
              reverses=None, reason=None):
        """entries: list of (user_id|None, account, delta); must sum to zero."""
        if sum(d for _, _, d in entries) != 0:
            raise LedgerError("ledger_not_balanced")
        cur = self.conn.execute(
            "INSERT INTO ledger_tx(kind,idempotency_key,correlation_id,"
            "reverses_tx_id,reason,actor,created_at) VALUES(?,?,?,?,?,?,?)",
            (kind, idempotency_key, correlation_id, reverses, reason, str(actor), now))
        tx_id = cur.lastrowid
        for user_id, account, delta in entries:
            self.conn.execute(
                "INSERT INTO ledger_entries(tx_id,user_id,account,delta) VALUES(?,?,?,?)",
                (tx_id, user_id, account, delta))
            if account in BUCKETS:
                self._ensure_user(user_id)
                self.conn.execute(
                    f"UPDATE balances SET {account}={account}+? WHERE user_id=?",
                    (delta, user_id))
        return tx_id

    # Mock seed funding (tools/fund_test_user.py: three 1-unit mock
    # deposits = $3 test balance) is NOT a user deposit and must not
    # consume the daily deposit caps — otherwise the seeded admin hits
    # user_daily_cap on the very first real /deposit 0.1 test.
    SEED_REQUEST_PREFIX = "phone-test-fund-"

    def _check_caps(self, table, user_id, amount, now, dead_statuses, caps=None):
        per_tx, user_daily, global_daily = caps or (
            self.per_tx_cap, self.user_daily_cap, self.global_daily_cap)
        if amount > per_tx:
            raise LedgerError("per_tx_cap")
        dead = ",".join("?" * len(dead_statuses))
        seed = " AND client_request_id NOT LIKE ?"
        seed_arg = self.SEED_REQUEST_PREFIX + "%"
        mine = self.conn.execute(
            f"SELECT COALESCE(SUM(amount_nano),0) FROM {table} WHERE user_id=? "
            f"AND created_at>? AND status NOT IN ({dead}){seed}",
            (user_id, now - DAY, *dead_statuses, seed_arg)).fetchone()[0]
        if mine + amount > user_daily:
            raise LedgerError("user_daily_cap")
        total = self.conn.execute(
            f"SELECT COALESCE(SUM(amount_nano),0) FROM {table} WHERE created_at>? "
            f"AND status NOT IN ({dead}){seed}",
            (now - DAY, *dead_statuses, seed_arg)).fetchone()[0]
        if total + amount > global_daily:
            raise LedgerError("global_daily_cap")

    # ---------- users / wallet ----------
    def _wallet_row(self, user_id):
        self._ensure_user(user_id)
        return self.conn.execute(
            "SELECT * FROM users WHERE user_id=?", (user_id,)).fetchone()

    def _wallet_claimed_by_other(self, user_id, address):
        canon = canonical_wallet(address)
        if canon:
            row = self.conn.execute(
                "SELECT user_id FROM users WHERE user_id<>? AND "
                "(wallet_canonical=? OR pending_wallet_canonical=?)",
                (user_id, canon, canon)).fetchone()
        else:
            row = self.conn.execute(
                "SELECT user_id FROM users WHERE user_id<>? AND "
                "(wallet_address=? OR pending_wallet_address=?)",
                (user_id, address, address)).fetchone()
        return row is not None

    def _activate_due_wallet_change(self, user_id, now):
        row = self._wallet_row(user_id)
        if (row["pending_wallet_address"] and row["pending_wallet_confirmed"]
                and row["wallet_change_available_at"] is not None
                and now >= row["wallet_change_available_at"]):
            if self._wallet_claimed_by_other(user_id, row["pending_wallet_address"]):
                raise LedgerError("wallet_already_bound")
            self.conn.execute(
                "UPDATE users SET wallet_address=?,wallet_canonical=?,"
                "wallet_bound_at=?,wallet_verified_at=NULL,"
                "pending_wallet_address=NULL,pending_wallet_canonical=NULL,"
                "pending_wallet_requested_at=NULL,pending_wallet_confirmed=NULL,"
                "wallet_change_available_at=NULL WHERE user_id=?",
                (row["pending_wallet_address"], row["pending_wallet_canonical"],
                 now, user_id))
            self._audit("wallet_change_activated", user_id,
                        {"wallet": row["pending_wallet_address"]}, now)
            return True
        return False

    def bind_wallet(self, user_id, wallet_address, now=None, verified=False):
        """Direct bind (ownership proof / first bind / admin migration).
        One canonical wallet = one user, including pending claims."""
        now = self._now(now)
        with self._tx():
            row = self._wallet_row(user_id)
            if wallet_address and self._wallet_claimed_by_other(user_id, wallet_address):
                raise LedgerError("wallet_already_bound")
            changed = not _same_wallet(row["wallet_address"], wallet_address)
            self.conn.execute(
                "UPDATE users SET wallet_address=?,wallet_canonical=?,"
                "wallet_bound_at=CASE WHEN ? THEN ? ELSE wallet_bound_at END,"
                "wallet_verified_at=CASE WHEN ? THEN ? "
                "WHEN ? THEN NULL ELSE wallet_verified_at END,"
                "pending_wallet_address=NULL,pending_wallet_canonical=NULL,"
                "pending_wallet_requested_at=NULL,pending_wallet_confirmed=NULL,"
                "wallet_change_available_at=NULL WHERE user_id=?",
                (wallet_address, canonical_wallet(wallet_address),
                 int(changed), now, int(verified), now, int(changed), user_id))
            self._audit("bind_wallet", user_id, {"wallet": wallet_address}, now)
        return self.wallet_status(user_id, now=now)

    def wallet_status(self, user_id, now=None):
        now = self._now(now)
        if self.conn.in_transaction:
            self._activate_due_wallet_change(user_id, now)
            row = self._wallet_row(user_id)
        else:
            with self._tx():
                self._activate_due_wallet_change(user_id, now)
                row = self._wallet_row(user_id)
        wallet = None if _is_mock_wallet(row["wallet_address"]) else row["wallet_address"]
        return {
            "user_id": user_id, "wallet_address": wallet,
            "wallet_canonical": row["wallet_canonical"] if wallet else None,
            "bound_at": row["wallet_bound_at"] if wallet else None,
            "verified": bool(wallet and row["wallet_verified_at"]),
            "verified_at": row["wallet_verified_at"] if wallet else None,
            "pending_wallet_address": row["pending_wallet_address"],
            "pending_requested_at": row["pending_wallet_requested_at"],
            "pending_confirmed": bool(row["pending_wallet_confirmed"]),
            "change_available_at": row["wallet_change_available_at"],
            "withdrawal_caps": {
                "per_tx_nano": self.withdrawal_per_tx_cap,
                "user_daily_nano": self.withdrawal_user_daily_cap,
                "global_daily_nano": self.withdrawal_global_daily_cap,
            },
        }

    def request_wallet_change(self, user_id, wallet_address, now=None,
                              cooldown=WALLET_CHANGE_COOLDOWN):
        """First real wallet binds immediately (proof by first deposit).
        Replacing a real wallet only creates a pending claim: the user
        must /confirmwallet, then a 24h cooldown runs (or admin approves
        early) before deposit/withdrawal switch to the new wallet."""
        now = self._now(now)
        if not wallet_address:
            raise LedgerError("wallet_invalid")
        with self._tx():
            self._activate_due_wallet_change(user_id, now)
            row = self._wallet_row(user_id)
            current = row["wallet_address"]
            if _same_wallet(current, wallet_address):
                return {**self.wallet_status(user_id, now=now),
                        "result": "already_bound"}
            if self._wallet_claimed_by_other(user_id, wallet_address):
                raise LedgerError("wallet_already_bound")
            if _is_mock_wallet(current):
                self.conn.execute(
                    "UPDATE users SET wallet_address=?,wallet_canonical=?,"
                    "wallet_bound_at=?,wallet_verified_at=NULL WHERE user_id=?",
                    (wallet_address, canonical_wallet(wallet_address), now, user_id))
                self._audit("bind_wallet", user_id,
                            {"wallet": wallet_address, "first": True}, now)
                result = "bound"
            else:
                self.conn.execute(
                    "UPDATE users SET pending_wallet_address=?,"
                    "pending_wallet_canonical=?,pending_wallet_requested_at=?,"
                    "pending_wallet_confirmed=0,wallet_change_available_at=NULL "
                    "WHERE user_id=?",
                    (wallet_address, canonical_wallet(wallet_address), now, user_id))
                self._audit("wallet_change_requested", user_id,
                            {"wallet": wallet_address}, now)
                result = "pending_confirmation"
        return {**self.wallet_status(user_id, now=now), "result": result}

    def confirm_wallet_change(self, user_id, now=None,
                              cooldown=WALLET_CHANGE_COOLDOWN):
        now = self._now(now)
        with self._tx():
            row = self._wallet_row(user_id)
            if not row["pending_wallet_address"]:
                raise LedgerError("wallet_change_not_pending")
            if self._wallet_claimed_by_other(user_id, row["pending_wallet_address"]):
                raise LedgerError("wallet_already_bound")
            if not row["pending_wallet_confirmed"]:
                self.conn.execute(
                    "UPDATE users SET pending_wallet_confirmed=1,"
                    "wallet_change_available_at=? WHERE user_id=?",
                    (now + cooldown, user_id))
                self._audit("wallet_change_confirmed", user_id,
                            {"wallet": row["pending_wallet_address"],
                             "available_at": now + cooldown}, now)
            self._activate_due_wallet_change(user_id, now)
        return {**self.wallet_status(user_id, now=now),
                "result": "confirmed"}

    def cancel_wallet_change(self, user_id, now=None):
        now = self._now(now)
        with self._tx():
            row = self._wallet_row(user_id)
            if not row["pending_wallet_address"]:
                raise LedgerError("wallet_change_not_pending")
            self.conn.execute(
                "UPDATE users SET pending_wallet_address=NULL,"
                "pending_wallet_canonical=NULL,pending_wallet_requested_at=NULL,"
                "pending_wallet_confirmed=NULL,wallet_change_available_at=NULL "
                "WHERE user_id=?", (user_id,))
            self._audit("wallet_change_cancelled", user_id, {}, now)
        return {**self.wallet_status(user_id, now=now), "result": "cancelled"}

    def approve_wallet_change(self, user_id, admin, now=None):
        """Manual review: admin activates a confirmed pending change early."""
        now = self._now(now)
        with self._tx():
            row = self._wallet_row(user_id)
            if not row["pending_wallet_address"] or not row["pending_wallet_confirmed"]:
                raise LedgerError("wallet_change_not_pending")
            if self._wallet_claimed_by_other(user_id, row["pending_wallet_address"]):
                raise LedgerError("wallet_already_bound")
            self.conn.execute(
                "UPDATE users SET wallet_change_available_at=? WHERE user_id=?",
                (now, user_id))
            self._audit("wallet_change_admin_approved", admin,
                        {"user_id": user_id,
                         "wallet": row["pending_wallet_address"]}, now)
            self._activate_due_wallet_change(user_id, now)
        return {**self.wallet_status(user_id, now=now),
                "result": "admin_approved"}

    def bound_wallet(self, user_id, now=None):
        status = self.wallet_status(user_id, now=now)
        if status["wallet_address"]:
            return status["wallet_address"]
        # Preserve mock-seed behaviour for existing mock tests/flows.
        row = self._wallet_row(user_id)
        return row["wallet_address"]

    def bind_wallet_from_confirmed_deposit(self, user_id, now=None):
        """Withdrawal destination = user's own bound wallet; migrate a
        mock/empty binding from their confirmed deposit sender. A real
        bound wallet is never silently replaced."""
        now = self._now(now)
        current = self.wallet_status(user_id, now=now)["wallet_address"]
        if current:
            return current
        row = self.conn.execute(
            "SELECT wallet_address FROM deposit_intents WHERE user_id=? "
            "AND status='confirmed' ORDER BY created_at DESC LIMIT 1",
            (user_id,)).fetchone()
        if row is None or not canonical_wallet(row[0]):
            return self.bound_wallet(user_id, now=now)
        try:
            self.bind_wallet(user_id, row[0], now=now, verified=True)
        except LedgerError:
            return self.bound_wallet(user_id, now=now)
        return row[0]

    def balances(self, user_id):
        self._ensure_user(user_id)
        if not self.conn.in_transaction:
            self.conn.commit()
        row = self.conn.execute(
            "SELECT available,held_for_game,held_for_withdrawal FROM balances "
            "WHERE user_id=?", (user_id,)).fetchone()
        return dict(row)

    def liabilities(self):
        return self.conn.execute(
            "SELECT COALESCE(SUM(available+held_for_game+held_for_withdrawal),0) "
            "FROM balances").fetchone()[0]

    # ---------- stop switches (single source) ----------
    def set_stop(self, name, on, actor, now=None):
        if name not in STOPS:
            raise LedgerError("unknown_stop")
        now = self._now(now)
        with self._tx():
            self._set_switch(name, on, actor, now)

    def emergency_stop(self, on, actor, now=None):
        """From either side: closes deposits, withdrawals and games together."""
        now = self._now(now)
        with self._tx():
            self.conn.execute(
                "INSERT OR IGNORE INTO emergency_state VALUES (1,0)")
            self.conn.execute("UPDATE emergency_state SET is_on=? WHERE id=1",
                              (int(bool(on)),))
            self._audit("emergency_stop", actor, {"on": bool(on)}, now)
            self._emit("switch", "emergency", "on" if on else "off", 0,
                       None, now, dedup_suffix=uuid.uuid4().hex)

    def stops(self):
        out = {r["name"]: bool(r["is_on"]) for r in
               self.conn.execute("SELECT name,is_on FROM switches")}
        if self._emergency():
            for name in STOPS:
                out[name] = True
        out["emergency"] = self._emergency()
        return out

    # ---------- deposits ----------
    def create_deposit_intent(self, user_id, amount_nano, client_request_id, now=None, sender_wallet=None):
        _require_nano(amount_nano)
        now = self._now(now)
        with self._tx():
            self._ensure_user(user_id)
            old = self.conn.execute(
                "SELECT * FROM deposit_intents WHERE user_id=? AND client_request_id=?",
                (user_id, client_request_id)).fetchone()
            if old:
                if old["amount_nano"] != amount_nano:
                    raise LedgerError("request_id_reused")
                return dict(old)
            if self._switch("stop_deposits"):
                raise LedgerError("deposits_stopped")
            self._activate_due_wallet_change(user_id, now)
            bound = self._wallet_row(user_id)["wallet_address"]
            if sender_wallet and self._wallet_claimed_by_other(user_id, sender_wallet):
                raise LedgerError("wallet_already_bound")
            if sender_wallet and not _is_mock_wallet(bound) and \
                    not _same_wallet(bound, sender_wallet):
                raise LedgerError("wallet_mismatch")
            wallet = bound if not _is_mock_wallet(bound) else (sender_wallet or bound)
            if not wallet:
                raise LedgerError("wallet_not_connected")
            if amount_nano < self.min_deposit:
                raise LedgerError("below_minimum")
            # Lazy-expire stale intents so they stop counting toward caps
            # even if no sweep job ever runs.
            for stale in self.conn.execute(
                    "SELECT * FROM deposit_intents WHERE status IN "
                    "('created','awaiting_network') AND expires_at<?",
                    (now,)).fetchall():
                self._move_intent(stale, "expired", now, "ttl")
            self._check_caps("deposit_intents", user_id, amount_nano, now,
                             ("failed", "expired"))
            cid = "dep_" + uuid.uuid4().hex
            self.conn.execute(
                "INSERT INTO deposit_intents VALUES(?,?,?,?,?,?,'created',NULL,NULL,?,?)",
                (cid, user_id, client_request_id, wallet, self.treasury,
                 amount_nano, now, now + self.intent_ttl))
            self._emit("deposit", cid, "created", amount_nano, user_id, now)
            return dict(self._intent(cid))

    def _intent(self, cid):
        return self.conn.execute(
            "SELECT * FROM deposit_intents WHERE correlation_id=?", (cid,)).fetchone()

    def mark_submitted(self, user_id, correlation_id, now=None):
        now = self._now(now)
        with self._tx():
            intent = self._intent(correlation_id)
            if intent is None or intent["user_id"] != user_id:
                raise LedgerError("intent_not_found")
            if intent["status"] == "created":
                if self._switch("stop_deposits"):
                    raise LedgerError("deposits_stopped")
                if now > intent["expires_at"]:
                    self._move_intent(intent, "expired", now, "ttl")
                    raise LedgerError("intent_expired")
                self._move_intent(intent, "awaiting_network", now)
            return dict(self._intent(correlation_id))

    def _move_intent(self, intent, status, now, reason=None, tx_hash=None,
                     amount_nano=None, **extra):
        self.conn.execute(
            "UPDATE deposit_intents SET status=?,reason=?,"
            "tx_hash=COALESCE(?,tx_hash) WHERE correlation_id=?",
            (status, reason, tx_hash, intent["correlation_id"]))
        self._emit("deposit", intent["correlation_id"], status,
                   intent["amount_nano"] if amount_nano is None else amount_nano,
                   intent["user_id"], now, reason=reason, **extra)

    def expire_intents(self, now=None):
        now = self._now(now)
        n = 0
        with self._tx():
            for intent in self.conn.execute(
                    "SELECT * FROM deposit_intents WHERE status IN "
                    "('created','awaiting_network') AND expires_at<?", (now,)).fetchall():
                # Atomic claim: only the sweeper that actually flips the
                # status emits the expiry notification (exactly once,
                # even with watcher + lazy-expire racing).
                cur = self.conn.execute(
                    "UPDATE deposit_intents SET status='expired',reason='ttl' "
                    "WHERE correlation_id=? AND status IN "
                    "('created','awaiting_network') AND expires_at<?",
                    (intent["correlation_id"], now))
                if cur.rowcount == 1:
                    self._emit("deposit", intent["correlation_id"], "expired",
                               intent["amount_nano"], intent["user_id"], now,
                               reason="ttl")
                    n += 1
        return n

    def _deposit_cap_room(self, intent, now):
        """Room left under per-tx / user-daily / global-daily caps for this
        intent, counting other live intents (not seed, not dead, not self)."""
        seed = self.SEED_REQUEST_PREFIX + "%"
        def used(user):
            q = ("SELECT COALESCE(SUM(amount_nano),0) FROM deposit_intents "
                 "WHERE created_at>? AND status NOT IN ('failed','expired') "
                 "AND client_request_id NOT LIKE ? AND correlation_id<>?")
            args = [now - DAY, seed, intent["correlation_id"]]
            if user:
                q += " AND user_id=?"; args.append(intent["user_id"])
            return self.conn.execute(q, args).fetchone()[0]
        return max(0, min(self.per_tx_cap,
                          self.user_daily_cap - used(True),
                          self.global_daily_cap - used(False)))

    def observe_deposit(self, correlation_id, view_a, view_b, now=None):
        """Two RPC views of the same tx (comment = correlation_id). Each view
        is None or dict(tx_hash, amount_nano, from_wallet, to_wallet, final).
        Credits the ACTUAL received amount once both sources agree it is
        final and comment/from/to match: a wallet that deducts its network
        fee (0.1 requested -> 0.0999 received) still credits 0.0999, never
        the requested amount when less arrived. Bounds: below min_credit
        (0.01) is dust -> manual review, no credit; above the cap room only
        the room is credited and the excess is alerted for manual review.
        Late arrival after expiry credits the same way (money is already in
        the treasury wallet; expiry is a UX deadline, not a forfeiture)."""
        now = self._now(now)
        with self._tx():
            intent = self._intent(correlation_id)
            if intent is None:
                raise LedgerError("intent_not_found")
            if intent["status"] in ("confirmed", "failed"):
                return dict(intent)  # replay: no double credit, ever
            if self._switch("rpc_dispute"):
                return dict(intent)  # latched until an admin clears it
            if view_a != view_b:
                self._set_switch("rpc_dispute", True, "system", now)
                self._emit("alert", correlation_id, "rpc_disagreement",
                           intent["amount_nano"], intent["user_id"], now)
                return dict(self._intent(correlation_id))
            view = view_a
            if view is None:
                return dict(intent)
            other = self.conn.execute(
                "SELECT correlation_id FROM deposit_intents WHERE tx_hash=?",
                (view["tx_hash"],)).fetchone()
            if other and other[0] != correlation_id:
                self._emit("alert", correlation_id, "tx_replay",
                           intent["amount_nano"], intent["user_id"], now)
                return dict(intent)
            if view["from_wallet"] != intent["wallet_address"] or \
                    view["to_wallet"] != intent["destination"]:
                self._emit("alert", correlation_id, "wallet_mismatch",
                           intent["amount_nano"], intent["user_id"], now)
                return dict(intent)
            actual = view["amount_nano"]
            if type(actual) is not int or actual <= 0:
                self._emit("alert", correlation_id, "amount_invalid_review",
                           intent["amount_nano"], intent["user_id"], now)
                return dict(intent)
            if not view["final"]:
                if intent["status"] in ("created", "awaiting_network"):
                    self._move_intent(intent, "pending", now,
                                      tx_hash=view["tx_hash"])
                return dict(self._intent(correlation_id))
            if actual < self.min_credit:
                self._emit("alert", correlation_id,
                           "amount_below_minimum_review",
                           actual, intent["user_id"], now,
                           requested_amount_nano=intent["amount_nano"],
                           received_amount_nano=actual)
                return dict(intent)
            if self._switch("stop_deposits"):
                return dict(intent)  # later observe credits exactly once
            credit = min(actual, self._deposit_cap_room(intent, now))
            if credit < self.min_credit:
                self._emit("alert", correlation_id, "deposit_cap_review",
                           actual, intent["user_id"], now,
                           requested_amount_nano=intent["amount_nano"],
                           received_amount_nano=actual)
                return dict(intent)
            excess = actual - credit
            late = now > intent["expires_at"] or intent["status"] == "expired"
            self._post("deposit_credit", f"credit:{view['tx_hash']}",
                       correlation_id,
                       [(None, "external", -credit),
                        (intent["user_id"], "available", credit)],
                       "system", now)
            # amount_nano becomes the credited amount so cap sums and the
            # confirmed message reflect money actually credited.
            self.conn.execute(
                "UPDATE deposit_intents SET amount_nano=? "
                "WHERE correlation_id=?", (credit, correlation_id))
            # Confirmed sender = ownership proof for this user's wallet.
            urow = self._wallet_row(intent["user_id"])
            if _is_mock_wallet(urow["wallet_address"]) and \
                    canonical_wallet(intent["wallet_address"]) and \
                    not self._wallet_claimed_by_other(
                        intent["user_id"], intent["wallet_address"]):
                self.conn.execute(
                    "UPDATE users SET wallet_address=?,wallet_canonical=?,"
                    "wallet_bound_at=?,wallet_verified_at=? WHERE user_id=?",
                    (intent["wallet_address"],
                     canonical_wallet(intent["wallet_address"]), now, now,
                     intent["user_id"]))
            elif _same_wallet(urow["wallet_address"], intent["wallet_address"]):
                self.conn.execute(
                    "UPDATE users SET wallet_verified_at=? WHERE user_id=?",
                    (now, intent["user_id"]))
            self._move_intent(
                intent, "confirmed", now, tx_hash=view["tx_hash"],
                amount_nano=credit,
                requested_amount_nano=intent["amount_nano"],
                received_amount_nano=actual,
                credited_amount_nano=credit,
                excess_amount_nano=excess, late=late)
            if excess:
                self._emit("alert", correlation_id, "deposit_excess_review",
                           excess, intent["user_id"], now,
                           received_amount_nano=actual,
                           credited_amount_nano=credit,
                           excess_amount_nano=excess)
            out = dict(self._intent(correlation_id))
            out.update(requested_amount_nano=intent["amount_nano"],
                       received_amount_nano=actual,
                       credited_amount_nano=credit,
                       excess_amount_nano=excess, late=late)
            return out

    def resolve_rpc_dispute(self, admin, now=None):
        """Manual admin reopen only; agreement of the sources never does it."""
        now = self._now(now)
        with self._tx():
            self._set_switch("rpc_dispute", False, admin, now)

    # ---------- withdrawals ----------
    def withdrawal_history(self, status=None, limit=20):
        """Admin queue/history rows, newest first. status filters:
        pending=requested, approved=approved/signing(sent), or a raw
        status (confirmed/rejected/failed)."""
        q = "SELECT * FROM withdrawals"
        args = []
        if status == "pending":
            q += " WHERE status='requested'"
        elif status == "approved":
            q += " WHERE status IN ('approved','signing')"
        elif status:
            q += " WHERE status=?"; args.append(status)
        q += " ORDER BY created_at DESC, withdrawal_id DESC LIMIT ?"
        args.append(max(1, min(int(limit), 100)))
        return [dict(r) for r in self.conn.execute(q, args)]

    def request_withdrawal(self, user_id, amount_nano, destination,
                           client_request_id, now=None):
        _require_nano(amount_nano)
        now = self._now(now)
        with self._tx():
            self._ensure_user(user_id)
            old = self.conn.execute(
                "SELECT * FROM withdrawals WHERE user_id=? AND client_request_id=?",
                (user_id, client_request_id)).fetchone()
            if old:  # double click with the same id: one request only
                if old["amount_nano"] != amount_nano or old["destination"] != destination:
                    raise LedgerError("request_id_reused")
                return dict(old)
            if self._switch("stop_withdrawals") or self._switch("halt_solvency"):
                raise LedgerError("withdrawals_stopped")
            self._activate_due_wallet_change(user_id, now)
            wallet = self._wallet_row(user_id)["wallet_address"]
            if not wallet or not _same_wallet(destination, wallet):
                raise LedgerError("wallet_mismatch")
            destination = wallet
            if amount_nano < self.min_withdrawal:
                raise LedgerError("below_minimum_withdrawal")
            self._check_caps("withdrawals", user_id, amount_nano, now,
                             ("rejected", "failed"),
                             caps=(self.withdrawal_per_tx_cap,
                                   self.withdrawal_user_daily_cap,
                                   self.withdrawal_global_daily_cap))
            bal = self.balances(user_id)
            if bal["available"] < amount_nano:
                raise LedgerError("insufficient_available")
            wid = "wd_" + uuid.uuid4().hex
            cid = "wdc_" + uuid.uuid4().hex
            self.conn.execute(
                "INSERT INTO withdrawals(withdrawal_id,correlation_id,user_id,"
                "client_request_id,amount_nano,destination,status,created_at,"
                "updated_at) VALUES(?,?,?,?,?,?,'requested',?,?)",
                (wid, cid, user_id, client_request_id, amount_nano, destination,
                 now, now))
            # Pending withdrawal lives inside held_for_withdrawal (not double).
            self._post("withdrawal_hold", f"hold:{wid}", cid,
                       [(user_id, "available", -amount_nano),
                        (user_id, "held_for_withdrawal", amount_nano)],
                       user_id, now)
            # "requested" is the admin queue; exactly one message.
            self._emit("withdrawal", cid, "requested", amount_nano, user_id, now)
            out = dict(self._withdrawal(wid))
            total_balance = sum(self.balances(user_id).values())
            out["large_alert"] = bool(
                amount_nano >= self.withdrawal_alert_amount
                or total_balance >= self.balance_alert_amount)
            out["user_total_balance_nano"] = total_balance
            if out["large_alert"]:
                self._emit("alert", cid, "large_withdrawal", amount_nano,
                           user_id, now, user_total_balance_nano=total_balance)
            return out

    def _withdrawal(self, wid):
        return self.conn.execute(
            "SELECT * FROM withdrawals WHERE withdrawal_id=?", (wid,)).fetchone()

    def _move_withdrawal(self, wd, status, now, reason=None):
        self.conn.execute(
            "UPDATE withdrawals SET status=?,reason=?,updated_at=? WHERE withdrawal_id=?",
            (status, reason, now, wd["withdrawal_id"]))
        self._emit("withdrawal", wd["correlation_id"], status,
                   wd["amount_nano"], wd["user_id"], now, reason=reason,
                   manual=wd["signature"] == self.MANUAL_SIGNATURE
                   if "signature" in wd.keys() else False)

    def _return_held(self, wd, now, actor, kind):
        self._post(kind, f"{kind}:{wd['withdrawal_id']}", wd["correlation_id"],
                   [(wd["user_id"], "held_for_withdrawal", -wd["amount_nano"]),
                    (wd["user_id"], "available", wd["amount_nano"])], actor, now)

    def approve_withdrawal(self, withdrawal_id, admin, now=None):
        now = self._now(now)
        with self._tx():
            wd = self._withdrawal(withdrawal_id)
            if wd is None:
                raise LedgerError("withdrawal_not_found")
            if wd["status"] == "approved":
                return dict(wd)  # approve replay: idempotent
            if wd["status"] != "requested":
                raise LedgerError("illegal_transition")
            if self._switch("stop_withdrawals"):
                raise LedgerError("withdrawals_stopped")
            wallet = self._wallet_row(wd["user_id"])["wallet_address"]
            if not _same_wallet(wallet, wd["destination"]):
                raise LedgerError("wallet_mismatch")
            self.conn.execute(
                "UPDATE withdrawals SET approved_by=? WHERE withdrawal_id=?",
                (str(admin), withdrawal_id))
            self._move_withdrawal(wd, "approved", now)
            self._audit("approve", admin, {"withdrawal": withdrawal_id}, now)
            return dict(self._withdrawal(withdrawal_id))

    def reject_withdrawal(self, withdrawal_id, admin, reason="rejected_by_admin",
                          now=None):
        now = self._now(now)
        with self._tx():
            wd = self._withdrawal(withdrawal_id)
            if wd is None:
                raise LedgerError("withdrawal_not_found")
            if wd["status"] not in ("requested", "approved"):
                raise LedgerError("illegal_transition")  # never after signing
            self._return_held(wd, now, admin, "withdrawal_reject_return")
            self._move_withdrawal(wd, "rejected", now, reason)
            return dict(self._withdrawal(withdrawal_id))

    def check_solvency(self, now=None):
        """Hot wallet must hold slightly more than liabilities; latch if not."""
        now = self._now(now)
        owed = self.liabilities()
        ok = type(self.hot_wallet_balance_nano) is int and \
            (self.hot_wallet_balance_nano > owed or owed == 0)
        if not ok:
            with self._tx():
                if not self._switch("halt_solvency"):
                    self._set_switch("halt_solvency", True, "system", now)
                    self._emit("alert", "solvency", "halt", owed, None, now)
        return ok

    def clear_solvency_halt(self, admin, now=None):
        now = self._now(now)
        if not self.check_solvency(now):
            raise LedgerError("still_insolvent")
        with self._tx():
            self._set_switch("halt_solvency", False, admin, now)

    def sign_withdrawal(self, withdrawal_id, signer, now=None):
        """Approved -> signing (includes broadcast). Signer failure leaves the
        request approved and retryable; funds never get stuck in signing."""
        now = self._now(now)
        if not self.check_solvency(now):
            raise LedgerError("insolvent")
        with self._tx():
            wd = self._withdrawal(withdrawal_id)
            if wd is None:
                raise LedgerError("withdrawal_not_found")
            if wd["status"] == "signing":
                return dict(wd)
            if wd["status"] != "approved":
                raise LedgerError("illegal_transition")
            if self._switch("stop_withdrawals") or self._switch("halt_solvency"):
                raise LedgerError("withdrawals_stopped")
            wallet = self._wallet_row(wd["user_id"])["wallet_address"]
            if not _same_wallet(wallet, wd["destination"]):
                raise LedgerError("wallet_mismatch")
            signature = signer.sign(withdrawal_id, wd["amount_nano"], wd["destination"])
            self.conn.execute(
                "UPDATE withdrawals SET signature=? WHERE withdrawal_id=?",
                (signature, withdrawal_id))
            self._move_withdrawal(wd, "signing", now)
            return dict(self._withdrawal(withdrawal_id))

    MANUAL_SIGNATURE = "manual:awaiting_owner_signature"

    def begin_manual_withdrawal(self, withdrawal_id, admin, now=None):
        """Approved -> signing WITHOUT any key on the server: Amir himself
        sends from the hot-wallet app with comment = withdrawal_id.
        The watcher settles only when both RPC sources see that exact
        outgoing tx final. Deadline = withdrawal_ttl (60 min real mode);
        after it, the watcher refunds only if both sources see no tx."""
        now = self._now(now)
        if not self.check_solvency(now):
            raise LedgerError("insolvent")
        with self._tx():
            wd = self._withdrawal(withdrawal_id)
            if wd is None:
                raise LedgerError("withdrawal_not_found")
            if wd["status"] == "signing" and \
                    wd["signature"] == self.MANUAL_SIGNATURE:
                return dict(wd)  # idempotent: same instructions again
            if wd["status"] != "approved":
                raise LedgerError("illegal_transition")
            if self._switch("stop_withdrawals") or self._switch("halt_solvency"):
                raise LedgerError("withdrawals_stopped")
            wallet = self._wallet_row(wd["user_id"])["wallet_address"]
            if not _same_wallet(wallet, wd["destination"]):
                raise LedgerError("wallet_mismatch")
            self.conn.execute(
                "UPDATE withdrawals SET signature=?,expires_at=? "
                "WHERE withdrawal_id=?",
                (self.MANUAL_SIGNATURE, now + self.withdrawal_ttl,
                 withdrawal_id))
            self._move_withdrawal(wd, "signing", now)
            self._audit("manual_signing_started", admin,
                        {"withdrawal": withdrawal_id,
                         "expires_at": now + self.withdrawal_ttl}, now)
            return dict(self._withdrawal(withdrawal_id))

    def expire_manual_withdrawal(self, withdrawal_id, now=None):
        """Timeout refund. Caller (watcher) must first confirm BOTH RPC
        sources see no matching tx; this only flips state + returns the
        held amount exactly once."""
        now = self._now(now)
        with self._tx():
            wd = self._withdrawal(withdrawal_id)
            if wd is None:
                raise LedgerError("withdrawal_not_found")
            if wd["status"] != "signing" or \
                    wd["signature"] != self.MANUAL_SIGNATURE:
                raise LedgerError("illegal_transition")
            if not wd["expires_at"] or now <= wd["expires_at"]:
                raise LedgerError("not_expired")
            self._return_held(wd, now, "system",
                              "withdrawal_timeout_return")
            self._move_withdrawal(wd, "failed", now, "manual_timeout_refund")
            self._audit("manual_withdrawal_timeout_refund", "system",
                        {"withdrawal": withdrawal_id}, now)
            return dict(self._withdrawal(withdrawal_id))

    def settle_withdrawal(self, withdrawal_id, outcome, now=None,
                          tx_hash=None):
        """outcome: 'confirmed' | 'failed' (chain definitively will not run)
        | 'unknown' (stay in signing, no refund)."""
        now = self._now(now)
        with self._tx():
            wd = self._withdrawal(withdrawal_id)
            if wd is None:
                raise LedgerError("withdrawal_not_found")
            if wd["status"] in ("confirmed", "failed"):
                return dict(wd)
            if wd["status"] != "signing":
                raise LedgerError("illegal_transition")
            if outcome == "unknown":
                return dict(wd)
            if outcome == "confirmed":
                if tx_hash:
                    self.conn.execute(
                        "UPDATE withdrawals SET tx_hash=? "
                        "WHERE withdrawal_id=?",
                        (str(tx_hash).lower(), withdrawal_id))
                self._post("withdrawal_payout", f"payout:{withdrawal_id}",
                           wd["correlation_id"],
                           [(wd["user_id"], "held_for_withdrawal", -wd["amount_nano"]),
                            (None, "external", wd["amount_nano"])], "system", now)
                self._move_withdrawal(wd, "confirmed", now)
            elif outcome == "failed":
                self._return_held(wd, now, "system", "withdrawal_failed_return")
                self._move_withdrawal(wd, "failed", now, "chain_failed")
            else:
                raise LedgerError("bad_outcome")
            return dict(self._withdrawal(withdrawal_id))

    # ---------- game holds ----------
    def hold_for_game(self, user_id, amount_nano, correlation_id, now=None):
        _require_nano(amount_nano)
        now = self._now(now)
        with self._tx():
            if self._switch("stop_games"):
                raise LedgerError("games_stopped")
            if self.balances(user_id)["available"] < amount_nano:
                raise LedgerError("insufficient_available")
            return self._post("game_hold", f"game_hold:{correlation_id}",
                              correlation_id,
                              [(user_id, "available", -amount_nano),
                               (user_id, "held_for_game", amount_nano)], user_id, now)

    def release_game_hold(self, user_id, amount_nano, correlation_id, now=None):
        _require_nano(amount_nano)
        now = self._now(now)
        with self._tx():
            return self._post("game_release", f"game_release:{correlation_id}",
                              correlation_id,
                              [(user_id, "held_for_game", -amount_nano),
                               (user_id, "available", amount_nano)], "system", now)

    # ---------- corrections ----------
    def reverse_tx(self, tx_id, reason, actor, now=None):
        if not reason or not str(reason).strip():
            raise LedgerError("reason_required")
        now = self._now(now)
        with self._tx():
            orig = self.conn.execute(
                "SELECT * FROM ledger_tx WHERE tx_id=?", (tx_id,)).fetchone()
            if orig is None:
                raise LedgerError("tx_not_found")
            entries = [(r["user_id"], r["account"], -r["delta"]) for r in
                       self.conn.execute(
                           "SELECT * FROM ledger_entries WHERE tx_id=?", (tx_id,))]
            return self._post("reversal", f"reversal:{tx_id}",
                              orig["correlation_id"], entries, actor, now,
                              reverses=tx_id, reason=reason)

    # ---------- outbox ----------
    def dispatch_outbox(self, send, now=None, limit=100):
        """send(payload_dict) -> None on delivered; raise
        PermanentDeliveryError (403) or TransientDeliveryError otherwise.
        Sent != delivered; permanent failures are never retried."""
        now = self._now(now)
        delivered = 0
        rows = self.conn.execute(
            "SELECT * FROM outbox WHERE state='pending' AND next_retry_at<=? "
            "ORDER BY outbox_id LIMIT ?", (now, limit)).fetchall()
        for row in rows:
            payload = json.loads(row["payload"])
            payload["outbox_id"] = row["outbox_id"]
            payload["dedup_key"] = row["dedup_key"]
            with self._tx():
                # Atomic claim with a lease: concurrent dispatchers
                # (bot poll + command) cannot both send the same row.
                # Crash mid-send retries after the lease; the sender's
                # persistent leg-dedup prevents a visible duplicate.
                cur = self.conn.execute(
                    "UPDATE outbox SET sent_at=?,attempts=attempts+1,"
                    "next_retry_at=? WHERE outbox_id=? AND state='pending' "
                    "AND next_retry_at<=?",
                    (now, now + 120, row["outbox_id"], now))
                claimed = cur.rowcount == 1
            if not claimed:
                continue
            try:
                send(payload)
            except Exception as exc:
                permanent = isinstance(exc, PermanentDeliveryError) or \
                    getattr(exc, "status_code", None) == 403 or \
                    getattr(exc, "permanent", False)  # Daniel bot bad payload
                if permanent or row["attempts"] + 1 >= MAX_DELIVERY_ATTEMPTS:
                    # 403, or transient retries exhausted (Daniel: max 8):
                    # undeliverable, never counted as notified.
                    with self._tx():
                        self.conn.execute(
                            "UPDATE outbox SET state='failed_permanent' "
                            "WHERE outbox_id=?", (row["outbox_id"],))
                else:
                    backoff = min(3600, 30 * (2 ** row["attempts"]))
                    retry_after = getattr(exc, "retry_after", None)  # Telegram 429
                    if isinstance(retry_after, int) and retry_after > backoff:
                        backoff = min(86400, retry_after)
                    with self._tx():
                        self.conn.execute(
                            "UPDATE outbox SET next_retry_at=? WHERE outbox_id=?",
                            (now + backoff, row["outbox_id"]))
            else:
                with self._tx():
                    self.conn.execute(
                        "UPDATE outbox SET state='delivered',delivered_at=? "
                        "WHERE outbox_id=?", (now, row["outbox_id"]))
                delivered += 1
        return delivered

    def outbox_history(self, user_id):
        """In-app history: visible even when Telegram delivery permanently
        failed (bot not started / blocked)."""
        history = [dict(r) for r in self.conn.execute(
            "SELECT outbox_id,topic,correlation_id,status,payload,state,attempts,"
            "sent_at,delivered_at,created_at FROM outbox WHERE user_id=? "
            "ORDER BY outbox_id", (user_id,))]
        history = [r for r in history
                   if json.loads(r["payload"]).get("audience", "user") == "user"]
        for row in history:
            # Mini-app shows the status + "start the payment bot" invite.
            row["needs_bot_start"] = row["state"] == "failed_permanent"
        return history

    # ---------- verification ----------
    def verify(self):
        problems = []
        for r in self.conn.execute(
                "SELECT tx_id,SUM(delta) s FROM ledger_entries GROUP BY tx_id"):
            if r["s"] != 0:
                problems.append(f"tx {r['tx_id']} not zero-sum")
        for user in self.conn.execute("SELECT user_id FROM users"):
            uid = user[0]
            bal = self.balances(uid)
            for bucket in BUCKETS:
                ledger_sum = self.conn.execute(
                    "SELECT COALESCE(SUM(delta),0) FROM ledger_entries "
                    "WHERE user_id=? AND account=?", (uid, bucket)).fetchone()[0]
                if ledger_sum != bal[bucket]:
                    problems.append(f"user {uid} {bucket}: ledger {ledger_sum} "
                                    f"!= balance {bal[bucket]}")
            pending = self.conn.execute(
                "SELECT COALESCE(SUM(amount_nano),0) FROM withdrawals WHERE "
                "user_id=? AND status IN ('requested','approved','signing')",
                (uid,)).fetchone()[0]
            if pending != bal["held_for_withdrawal"]:
                problems.append(f"user {uid} held_for_withdrawal "
                                f"{bal['held_for_withdrawal']} != pending {pending}")
        return problems


class _Tx:
    def __init__(self, conn):
        self.conn = conn

    def __enter__(self):
        self.conn.execute("BEGIN IMMEDIATE")
        return self.conn

    def __exit__(self, exc_type, exc, tb):
        if exc_type is None:
            self.conn.execute("COMMIT")
        else:
            self.conn.execute("ROLLBACK")
        return False
