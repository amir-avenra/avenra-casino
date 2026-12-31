"""Casino <-> unified-ledger adapter (TEST / MOCK ONLY, no real money).

Connects the casino's game-balance operations to the unified ledger's
available / held_for_game / held_for_withdrawal buckets, while keeping the
existing play-coin path (src/store.js getCoins/addCoins, integer cents in
balances.json) untouched by default.

Flag: the adapter is DISABLED unless constructed with enabled=True (the HTTP
service only does that when CASINO_LEDGER_TEST=1). Disabled = every call
routes to an in-memory play-coin emulation with the same semantics as
store.js (start 200 cents, addCoins returns None on invalid/negative), and
the ledger is never touched.

Units: casino balance is GRAM; amounts are integer cents of GRAM
(0.01 GRAM); 1 GRAM = 100 cents = NANO nano, so a 0.05 GRAM deposit
credits exactly 5 cents / 50_000_000 nano. No USD conversion.
No float ever touches money.

Game flow per bet (bet_id is the idempotency key, e.g. match_id+user_id):
  hold_bet(user, stake_cents, bet_id)     available -> held_for_game
  settle_bet(bet_id, payout_cents)        held_for_game -> available payout;
                                          profit paid by house, shortfall
                                          (rake / partial payout) to house
  refund_bet(bet_id)                      held_for_game -> available stake
Repeating any call with the same bet_id and same parameters is a no-op
returning the recorded bet; reusing bet_id with different parameters is an
error. Settle/refund stay allowed during emergency stop (returning player
funds must never be blocked); new holds/deposits/withdrawals are blocked by
the ledger's stop switches.

Mock deposit/withdrawal wrap the ledger flows unchanged: deposit intent ->
mock network observation (two agreeing mock RPC views, final) -> credit;
withdrawal request (holds funds) -> manual admin approval -> mock signer ->
settle. Caps 1/3/10, minimum 0.1 and 15-minute intent TTL stay locked in
the ledger core. Nothing here talks to TON, a wallet, Telegram or HTTP
except the separate test service module.
"""
import time

from unified.core import NANO, LedgerError, MockSigner
from payment_completion.tonconnect import deposit_tx_payload
from unified.history import user_history

CENT_NANO = NANO // 100
START_COINS = 200  # mirrors src/store.js START_COINS (2.00 GRAM)

_BETS_SCHEMA = """
CREATE TABLE IF NOT EXISTS casino_bets(
  bet_id TEXT PRIMARY KEY, user_id INTEGER NOT NULL,
  stake_nano INTEGER NOT NULL CHECK(stake_nano>0),
  payout_nano INTEGER,
  status TEXT NOT NULL CHECK(status IN ('held','settled','refunded')),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS casino_prizes(
  prize_id TEXT PRIMARY KEY, user_id INTEGER NOT NULL,
  amount_nano INTEGER NOT NULL CHECK(amount_nano>0),
  created_at INTEGER NOT NULL) STRICT;
"""


def _cents_to_nano(cents, allow_zero=False):
    if type(cents) is not int or cents < 0 or (cents == 0 and not allow_zero):
        raise LedgerError("amount_must_be_positive_int_cents")
    return cents * CENT_NANO


class CasinoLedgerAdapter:
    def __init__(self, ledger, enabled=False):
        self.ledger = ledger
        self.enabled = bool(enabled)
        self._play_coins = {}  # disabled-mode emulation of balances.json
        self._play_bets = {}   # disabled-mode bet records (idempotency)
        if self.enabled:
            self.ledger.conn.executescript(_BETS_SCHEMA)
            self.ledger.conn.commit()

    # ---------- play-coin path (default, ledger untouched) ----------
    def _pc_get(self, user_id):
        return self._play_coins.setdefault(user_id, START_COINS)

    def _pc_add(self, user_id, delta):
        if type(delta) is not int:
            return None
        now = self._pc_get(user_id) + delta
        if now < 0:
            return None
        self._play_coins[user_id] = now
        return now

    # ---------- balances ----------
    def get_balance_cents(self, user_id):
        """Casino-visible balance: available only (held funds are in play /
        pending withdrawal and must not be spendable twice)."""
        if not self.enabled:
            return self._pc_get(user_id)
        return self.ledger.balances(user_id)["available"] // CENT_NANO

    def balances_nano(self, user_id):
        if not self.enabled:
            raise LedgerError("ledger_test_disabled")
        return self.ledger.balances(user_id)

    # ---------- history (read-only, real ledger only) ----------
    def history(self, user_id, filter="all", cursor=None, limit=10, now=None):
        if not self.enabled:
            raise LedgerError("ledger_test_disabled")
        return user_history(self.ledger, user_id, filter=filter,
                            cursor=cursor, limit=limit, now=now)

    # ---------- game bets ----------
    def _bet(self, bet_id):
        row = self.ledger.conn.execute(
            "SELECT * FROM casino_bets WHERE bet_id=?", (bet_id,)).fetchone()
        return dict(row) if row else None

    def hold_bet(self, user_id, stake_cents, bet_id, now=None):
        stake = _cents_to_nano(stake_cents)
        if not self.enabled:
            old = self._play_bets.get(bet_id)
            if old:
                if old["user_id"] != user_id or old["stake_cents"] != stake_cents:
                    raise LedgerError("bet_id_reused")
                if old["status"] != "held":
                    raise LedgerError("bet_already_terminal")
                return dict(old)  # replay: no second deduction
            if self._pc_add(user_id, -stake_cents) is None:
                raise LedgerError("insufficient_available")
            self._play_bets[bet_id] = {"bet_id": bet_id, "user_id": user_id,
                                       "stake_cents": stake_cents,
                                       "status": "held", "mode": "play_coin"}
            return dict(self._play_bets[bet_id])
        old = self._bet(bet_id)
        if old:
            if old["user_id"] != user_id or old["stake_nano"] != stake:
                raise LedgerError("bet_id_reused")
            if old["status"] != "held":
                # Replaying a settled/refunded bet must not look like a
                # fresh hold — the caller would run a free bet.
                raise LedgerError("bet_already_terminal")
            return old  # idempotent replay: no second hold
        now = self.ledger._now(now)
        # ONE transaction: ledger hold + bet row. A crash between them used
        # to strand the stake in held_for_game with no bet to refund.
        with self.ledger._tx():
            if self.ledger.stops().get("stop_games"):
                raise LedgerError("games_stopped")
            if self.ledger.balances(user_id)["available"] < stake:
                raise LedgerError("insufficient_available")
            self.ledger._post("game_hold", f"game_hold:bet:{bet_id}",
                              f"bet:{bet_id}",
                              [(user_id, "available", -stake),
                               (user_id, "held_for_game", stake)], user_id, now)
            self.ledger.conn.execute(
                "INSERT INTO casino_bets VALUES(?,?,?,NULL,'held',?,?)",
                (bet_id, user_id, stake, now, now))
        return self._bet(bet_id)

    def settle_bet(self, bet_id, payout_cents, now=None):
        """payout_cents = total returned to player (0 = lost, stake = push,
        >stake = win incl. stake). Profit comes from / shortfall goes to
        the house account, so every ledger tx stays zero-sum."""
        payout = _cents_to_nano(payout_cents, allow_zero=True)
        if not self.enabled:
            raise LedgerError("ledger_test_disabled")
        bet = self._bet(bet_id)
        if bet is None:
            raise LedgerError("bet_not_found")
        if bet["status"] == "settled":
            if bet["payout_nano"] != payout:
                raise LedgerError("bet_id_reused")
            return bet  # idempotent replay
        if bet["status"] != "held":
            raise LedgerError("illegal_transition")
        # Payout ceiling: no game pays >100x stake (crash auto-cash cap is
        # 50x). A caller bug (nano as cents, double-added stake) must not
        # mint money from the house silently.
        if payout > bet["stake_nano"] * 100:
            raise LedgerError("payout_too_large")
        self._check_match_pot(bet, payout)
        now = self.ledger._now(now)
        user_id, stake = bet["user_id"], bet["stake_nano"]
        entries = [(user_id, "held_for_game", -stake)]
        if payout:
            entries.append((user_id, "available", payout))
        diff = stake - payout  # >0 house keeps, <0 house pays profit
        if diff:
            entries.append((None, "house", diff))
        with self.ledger._tx():
            self.ledger._post("game_settle", f"game_settle:bet:{bet_id}",
                              f"bet:{bet_id}", entries, "system", now)
            self.ledger.conn.execute(
                "UPDATE casino_bets SET status='settled',payout_nano=?,"
                "updated_at=? WHERE bet_id=?", (payout, now, bet_id))
        return self._bet(bet_id)

    # 1v1/4p match pot conservation: total paid out (settles + refunds)
    # for one match can never exceed the pot. bet_id = game:match:user[:x]
    _POT_GAMES = {"penalty", "race", "trade", "nardi", "hokm"}

    def _check_match_pot(self, bet, payout_nano):
        parts = bet["bet_id"].split(":")
        if len(parts) < 3 or parts[0] not in self._POT_GAMES:
            return
        prefix = parts[0] + ":" + parts[1] + ":"
        rows = self.ledger.conn.execute(
            "SELECT user_id, stake_nano, payout_nano, status FROM casino_bets"
            " WHERE bet_id LIKE ?", (prefix + "%",)).fetchall()
        per_user = {}
        paid_out = 0
        for r in rows:
            per_user[r["user_id"]] = per_user.get(r["user_id"], 0) + r["stake_nano"]
            if r["status"] in ("settled", "refunded"):
                paid_out += r["payout_nano"] or 0
        if parts[0] == "hokm":
            cap = sum(per_user.values())          # 4 stakes in, 4 out
        else:
            cap = 2 * max(per_user.values())      # pot = 2x each side's paid
        if paid_out + payout_nano > cap:
            raise LedgerError("match_pot_exceeded")

    def refund_bet(self, bet_id, now=None):
        if not self.enabled:
            old = self._play_bets.get(bet_id)
            if old is None:
                raise LedgerError("bet_not_found")
            if old["status"] == "refunded":
                return dict(old)
            if old["status"] != "held":
                raise LedgerError("illegal_transition")
            self._pc_add(old["user_id"], old["stake_cents"])
            old["status"] = "refunded"
            return dict(old)
        bet = self._bet(bet_id)
        if bet is None:
            raise LedgerError("bet_not_found")
        if bet["status"] == "refunded":
            return bet  # idempotent replay
        if bet["status"] != "held":
            raise LedgerError("illegal_transition")
        self._check_match_pot(bet, bet["stake_nano"])
        now = self.ledger._now(now)
        # ONE transaction: release + status (crash between them stranded
        # the bet 'held' with zero held funds).
        with self.ledger._tx():
            self.ledger._post("game_release", f"game_release:bet:{bet_id}",
                              f"bet:{bet_id}",
                              [(bet["user_id"], "held_for_game", -bet["stake_nano"]),
                               (bet["user_id"], "available", bet["stake_nano"])],
                              "system", now)
            self.ledger.conn.execute(
                "UPDATE casino_bets SET status='refunded',payout_nano=?,"
                "updated_at=? WHERE bet_id=?", (bet["stake_nano"], now, bet_id))
        return self._bet(bet_id)

    def refund_all_held(self, now=None):
        """Startup reconciliation: refund every still-held bet. The casino
        calls this on boot in test mode — match state is in-memory, so any
        held bet at boot belongs to a match that no longer exists and
        would otherwise lock the stake forever. Idempotent per bet."""
        if not self.enabled:
            raise LedgerError("ledger_test_disabled")
        rows = self.ledger.conn.execute(
            "SELECT bet_id FROM casino_bets WHERE status='held'").fetchall()
        refunded = []
        for r in rows:
            self.refund_bet(r["bet_id"], now=now)
            refunded.append(r["bet_id"])
        return refunded

    # ---------- house prize (wheel: no stake, prize from house) ----------
    def credit_prize(self, user_id, amount_cents, prize_id, now=None):
        """Idempotent house->available prize credit (wheel spin). Replay
        never double-pays; not stop-blocked (spin already decided)."""
        amount = _cents_to_nano(amount_cents)
        if amount_cents > 100:  # wheel prizes are 3/5c; cap mint-by-bug
            raise LedgerError("prize_too_large")
        if not self.enabled:
            raise LedgerError("ledger_test_disabled")
        row = self.ledger.conn.execute(
            "SELECT * FROM casino_prizes WHERE prize_id=?",
            (prize_id,)).fetchone()
        if row:
            old = dict(row)
            if old["user_id"] != user_id or old["amount_nano"] != amount:
                raise LedgerError("prize_id_reused")
            return old
        # No stop check here: the spin was already decided/recorded (the
        # casino checks stop before spinning). Blocking the credit would
        # lose a won prize with no way to respin; like settle/refund of an
        # in-flight game, paying it out is always allowed.
        now = self.ledger._now(now)
        with self.ledger._tx():
            self.ledger._post("game_prize", f"game_prize:{prize_id}",
                              f"prize:{prize_id}",
                              [(None, "house", -amount),
                               (user_id, "available", amount)],
                              "system", now)
            self.ledger.conn.execute(
                "INSERT INTO casino_prizes VALUES(?,?,?,?)",
                (prize_id, user_id, amount, now))
        return dict(self.ledger.conn.execute(
            "SELECT * FROM casino_prizes WHERE prize_id=?",
            (prize_id,)).fetchone())

    def stops(self):
        if not self.enabled:
            raise LedgerError("ledger_test_disabled")
        return self.ledger.stops()

    # ---------- mock deposit (intent -> mock network -> credit) ----------
    def mock_bind_wallet(self, user_id, wallet_address, now=None):
        if not self.enabled:
            raise LedgerError("ledger_test_disabled")
        self.ledger.bind_wallet(user_id, wallet_address, now=now)

    def wallet_status(self, user_id, now=None):
        if not self.enabled: raise LedgerError("ledger_test_disabled")
        self.ledger.bind_wallet_from_confirmed_deposit(user_id, now=now)
        out = self.ledger.wallet_status(user_id, now=now)
        # Read-only, for the wallet page breakdown (display only).
        out["balances_nano"] = self.ledger.balances(user_id)
        # Server clock, so the countdown does not depend on the phone's clock.
        out["server_now"] = int(now if now is not None else time.time())
        return out

    def set_wallet(self, user_id, wallet_address, now=None):
        if not self.enabled: raise LedgerError("ledger_test_disabled")
        from payment_completion.providers import validate_ton_address
        if validate_ton_address(wallet_address) is None:
            raise LedgerError("wallet_invalid")
        return self.ledger.request_wallet_change(user_id, wallet_address, now=now)

    def confirm_wallet(self, user_id, now=None):
        if not self.enabled: raise LedgerError("ledger_test_disabled")
        return self.ledger.confirm_wallet_change(user_id, now=now)

    def cancel_wallet(self, user_id, now=None):
        if not self.enabled: raise LedgerError("ledger_test_disabled")
        return self.ledger.cancel_wallet_change(user_id, now=now)

    def create_deposit(self, user_id, amount_nano, client_request_id, now=None):
        if not self.enabled: raise LedgerError("ledger_test_disabled")
        if type(amount_nano) is not int: raise LedgerError("bad_amount")
        self.ledger.bind_wallet_from_confirmed_deposit(user_id, now=now)
        intent = self.ledger.create_deposit_intent(
            user_id, amount_nano, client_request_id, now=now)
        out = self.ledger.mark_submitted(user_id, intent["correlation_id"], now=now)
        # TON Connect sendTransaction request (display/transport only):
        # wallet opens prefilled, user only confirms; watcher still credits
        # the actual received amount from the bound wallet by comment.
        out = dict(out)
        out["tonconnect"] = deposit_tx_payload(out, out["expires_at"])
        return out

    def request_withdrawal_nano(self, user_id, amount_nano, client_request_id, now=None):
        if not self.enabled: raise LedgerError("ledger_test_disabled")
        if type(amount_nano) is not int: raise LedgerError("bad_amount")
        dest = self.ledger.bind_wallet_from_confirmed_deposit(user_id, now=now)
        if not dest: raise LedgerError("wallet_not_connected")
        return self.ledger.request_withdrawal(
            user_id, amount_nano, dest, client_request_id, now=now)

    def mock_deposit(self, user_id, amount_cents, client_request_id,
                     tx_hash, now=None, final=True):
        """Full mock deposit: intent + submitted + two agreeing mock RPC
        views. Replaying the same client_request_id/tx_hash never
        double-credits (ledger guarantees)."""
        if not self.enabled:
            raise LedgerError("ledger_test_disabled")
        amount = _cents_to_nano(amount_cents)
        intent = self.ledger.create_deposit_intent(
            user_id, amount, client_request_id, now=now)
        if intent["status"] == "confirmed":
            return intent
        self.ledger.mark_submitted(user_id, intent["correlation_id"], now=now)
        view = {"tx_hash": tx_hash, "amount_nano": amount,
                "from_wallet": intent["wallet_address"],
                "to_wallet": intent["destination"], "final": final}
        return self.ledger.observe_deposit(
            intent["correlation_id"], view, dict(view), now=now)

    # ---------- mock withdrawal (hold -> admin approval -> mock sign) ----------
    def mock_withdrawal_request(self, user_id, amount_cents, destination,
                                client_request_id, now=None):
        if not self.enabled:
            raise LedgerError("ledger_test_disabled")
        return self.ledger.request_withdrawal(
            user_id, _cents_to_nano(amount_cents), destination,
            client_request_id, now=now)

    def admin_approve_withdrawal(self, withdrawal_id, admin, now=None):
        if not self.enabled:
            raise LedgerError("ledger_test_disabled")
        return self.ledger.approve_withdrawal(withdrawal_id, admin, now=now)

    def admin_reject_withdrawal(self, withdrawal_id, admin, now=None):
        if not self.enabled:
            raise LedgerError("ledger_test_disabled")
        return self.ledger.reject_withdrawal(withdrawal_id, admin, now=now)

    def mock_sign_and_settle_withdrawal(self, withdrawal_id, now=None,
                                        outcome="confirmed"):
        if not self.enabled:
            raise LedgerError("ledger_test_disabled")
        self.ledger.sign_withdrawal(withdrawal_id, MockSigner(), now=now)
        return self.ledger.settle_withdrawal(withdrawal_id, outcome, now=now)

    # ---------- stops / verification ----------
    def emergency_stop(self, on, actor, now=None):
        if not self.enabled:
            raise LedgerError("ledger_test_disabled")
        self.ledger.emergency_stop(on, actor, now=now)

    def verify(self):
        """Ledger self-check + conservation: every account (users, house,
        external) summed over all entries must be exactly zero, and the
        balances table must equal the ledger sums (ledger.verify)."""
        if not self.enabled:
            raise LedgerError("ledger_test_disabled")
        problems = list(self.ledger.verify())
        total = self.ledger.conn.execute(
            "SELECT COALESCE(SUM(delta),0) FROM ledger_entries").fetchone()[0]
        if total != 0:
            problems.append(f"conservation: all entries sum to {total}")
        held_bets = self.ledger.conn.execute(
            "SELECT COALESCE(SUM(stake_nano),0) FROM casino_bets "
            "WHERE status='held'").fetchone()[0]
        held_bal = self.ledger.conn.execute(
            "SELECT COALESCE(SUM(held_for_game),0) FROM balances").fetchone()[0]
        if held_bets != held_bal:
            problems.append(f"held bets {held_bets} != held_for_game {held_bal}")
        return problems
