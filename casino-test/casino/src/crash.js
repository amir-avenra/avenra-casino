// Server-authoritative crash game (TEST COPY ONLY, wired behind
// CASINO_LEDGER_TEST=1 in server.js; never instantiated when the flag is
// off, so the current client-only play-coin crash demo is untouched).
//
// Round loop: waiting (betting open) -> running (multiplier grows) ->
// crashed (seed revealed) -> waiting...
//
// Provably-fair style commit/reveal: before each round the server picks a
// secret seed and publishes commitment = sha256(seed). The crash point is
// derived deterministically from sha256(seed + ':crash'), so after the
// round anyone can check sha256(revealedSeed) === commitment and re-derive
// the crash point. Formula matches the old client demo: 3% instant crash
// at x1.00, otherwise 0.97/(1-r) floored to 2 decimals, capped at x50.
//
// Money never lives here: hooks supplied by server.js hold/settle/refund
// each bet through the unified-ledger adapter under the idempotency key
// crash:<roundId>:<userId>:<attempt> (attempt is unique per placed bet,
// so cancel-then-re-bet in the same round is a fresh hold, never a replay
// of the refunded one). Cash-out payout = floor(stake * multiplier),
// profit paid by the house account inside the adapter; crash before
// cash-out settles at 0 (stake to house). Duplicate cash-out/settlement
// returns the recorded result and never pays twice. Emergency stop blocks
// new holds in the ledger (games_stopped); settling/refunding money
// already in a round is never blocked.
'use strict';
const crypto = require('crypto');

const CRASH_STAKES = [10, 25, 50, 100, 250]; // cents, mirrors client chips + room

function crashPointFromSeed(seed) {
  const h = crypto.createHash('sha256').update(seed + ':crash').digest('hex');
  const r = parseInt(h.slice(0, 13), 16) / 2 ** 52; // uniform [0,1)
  if (r < 0.03) return 1;
  return Math.min(Math.floor((0.97 / (1 - r)) * 100) / 100, 50);
}
function commitmentOf(seed) {
  return crypto.createHash('sha256').update(seed).digest('hex');
}

class CrashEngine {
  // hooks: { hold(userId, stake, betId), settle(betId, payout),
  //          refund(betId), onState(), onSettled(userId, stake, payout) }
  // opts: { waitMs, crashedMs, growth, tickMs, seedQueue (test only) }
  constructor(hooks, opts = {}) {
    this.hooks = hooks;
    this.waitMs = opts.waitMs ?? 4000;
    this.crashedMs = opts.crashedMs ?? 2600;
    this.growth = opts.growth ?? 0.115; // multiplier = exp(growth * seconds)
    this.tickMs = opts.tickMs ?? 50;
    this.seedQueue = Array.isArray(opts.seedQueue) ? [...opts.seedQueue] : [];
    this.roundSeq = 0;
    this.betSeq = 0; // unique attempt number per placed bet (see betId)
    this.history = []; // { roundId, crashPoint, seed, commitment }
    this.watchers = new Set();
    this.pendingSettles = []; // { bet, payout } retry queue (ledger hiccup)
    this.pendingRefunds = []; // bets whose cancel-refund failed
    this.timer = null;
    this._newRound();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this._tick(), this.tickMs);
    if (this.timer.unref) this.timer.unref();
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  _newRound() {
    this.roundSeq++;
    const seed = this.seedQueue.length
      ? this.seedQueue.shift()
      : crypto.randomBytes(32).toString('hex');
    this.round = {
      id: this.roundSeq,
      seed,
      commitment: commitmentOf(seed),
      crashPoint: crashPointFromSeed(seed),
      phase: 'waiting', // waiting | running | crashed
      phaseEndsAt: Date.now() + this.waitMs,
      startedAt: 0,
      bets: new Map(), // userId -> bet
    };
    // Bets queued during the previous round move into this one.
    if (this.nextBets) {
      for (const bet of this.nextBets.values()) {
        bet.roundId = this.round.id;
        bet.betId = `crash:${this.round.id}:${bet.userId}:${bet.seq}`;
        this.round.bets.set(bet.userId, bet);
      }
    }
    this.nextBets = new Map();
  }

  multiplier(now = Date.now()) {
    if (this.round.phase === 'waiting') return 1;
    if (this.round.phase === 'crashed') return this.round.crashPoint;
    const t = (now - this.round.startedAt) / 1000;
    return Math.floor(Math.exp(this.growth * t) * 100) / 100;
  }

  // Place (or replay) a bet. During waiting it joins this round; during
  // running/crashed it is held immediately for the next round, exactly
  // like the client demo's "bet for next round". One bet per user/round.
  async placeBet(userId, name, stake, autoCashAt) {
    if (!CRASH_STAKES.includes(stake)) return { error: 'bad_stake' };
    const auto = Number(autoCashAt);
    const target = this.round.phase === 'waiting' ? this.round.bets : this.nextBets;
    const existing = target.get(userId);
    if (existing) {
      if (existing.stake !== stake) return { error: 'already_bet' };
      return { ok: true, bet: this._betView(existing), replay: true };
    }
    const roundId = this.round.phase === 'waiting' ? this.round.id : this.round.id + 1;
    const seq = ++this.betSeq;
    const bet = {
      userId, name, stake, roundId, seq,
      betId: `crash:${roundId}:${userId}:${seq}`,
      autoCashAt: auto >= 1.01 && auto <= 50 ? Math.floor(auto * 100) / 100 : null,
      status: 'holding', // holding | held | cashed | crashed | cancelled
      cashMult: null, payout: null,
    };
    // Reserve the slot synchronously BEFORE the await: two concurrent
    // bets must not both hold (the loser's hold would be orphaned).
    target.set(userId, bet);
    try {
      await this.hooks.hold(userId, stake, bet.betId);
    } catch (e) {
      if (target.get(userId) === bet) target.delete(userId);
      throw e;
    }
    // Round moved while holding (waiting->running, or next-round map
    // swapped): joining now would risk nothing / orphan the hold.
    const stillValid = target.get(userId) === bet &&
      (target === this.nextBets || (this.round.phase === 'waiting' && this.round.id === roundId));
    if (!stillValid) {
      if (target.get(userId) === bet) target.delete(userId);
      await this.hooks.refund(bet.betId).catch((e) => console.error('[crash] late-bet refund failed:', e.message));
      return { error: 'round_moved' };
    }
    bet.status = 'held';
    this.hooks.onState();
    return { ok: true, bet: this._betView(bet) };
  }

  // Cancel before the round starts: full refund through the ledger.
  async cancelBet(userId) {
    const inCurrent = this.round.phase === 'waiting' && this.round.bets.get(userId);
    const bet = inCurrent || this.nextBets.get(userId);
    if (!bet || bet.status !== 'held') return { error: 'no_bet' };
    bet.status = 'cancelling';
    try {
      await this.hooks.refund(bet.betId);
    } catch (e) {
      // Keep the bet tracked and retry the refund; deleting first would
      // orphan the held stake forever.
      this.pendingRefunds.push(bet);
      console.error('[crash] cancel refund failed, queued:', e.message);
    }
    bet.status = 'cancelled';
    (inCurrent ? this.round.bets : this.nextBets).delete(userId);
    this.hooks.onState();
    return { ok: true, refunded: bet.stake };
  }

  // Cash out at the server's current multiplier. Marked synchronously
  // before any await, so a duplicate call can never settle twice.
  async cashOut(userId) {
    const bet = this.round.bets.get(userId);
    if (!bet) return { error: 'no_bet' };
    if (bet.status === 'cashed') {
      return { ok: true, payout: bet.payout, cashMult: bet.cashMult, replay: true };
    }
    if (this.round.phase !== 'running' || bet.status !== 'held') {
      return { error: 'not_running' };
    }
    const mult = this.multiplier();
    if (mult >= this.round.crashPoint) return { error: 'too_late' };
    bet.status = 'cashed';
    bet.cashMult = mult;
    bet.payout = Math.floor(bet.stake * mult);
    await this._settle(bet, bet.payout);
    this.hooks.onState();
    return { ok: true, payout: bet.payout, cashMult: mult };
  }

  async _settle(bet, payout) {
    if (bet._settling) return; // one in-flight settle per bet
    bet._settling = true;
    try {
      await this.hooks.settle(bet.betId, payout);
      if (!bet._settledNotified) {
        bet._settledNotified = true;
        if (this.hooks.onSettled) this.hooks.onSettled(bet.userId, bet.stake, payout);
      }
    } catch (e) {
      console.error('[crash] settle failed, queued for retry:', e.message);
      this.pendingSettles.push({ bet, payout });
    } finally {
      bet._settling = false;
    }
  }

  _tick() {
    const now = Date.now();
    // Retry settlements that failed (returning player money first).
    if (this.pendingSettles.length) {
      const retry = this.pendingSettles.splice(0);
      for (const { bet, payout } of retry) this._settle(bet, payout);
    }
    if (this.pendingRefunds.length) {
      const retry = this.pendingRefunds.splice(0);
      for (const bet of retry) {
        this.hooks.refund(bet.betId).catch(() => this.pendingRefunds.push(bet));
      }
    }
    const r = this.round;
    if (r.phase === 'waiting' && now >= r.phaseEndsAt) {
      r.phase = 'running';
      r.startedAt = now;
      this.hooks.onState();
    } else if (r.phase === 'running') {
      const mult = this.multiplier(now);
      // Auto cash-outs settle at their target, only if reached pre-crash.
      for (const bet of r.bets.values()) {
        if (bet.status === 'held' && bet.autoCashAt &&
            mult >= bet.autoCashAt && bet.autoCashAt < r.crashPoint) {
          bet.status = 'cashed';
          bet.cashMult = bet.autoCashAt;
          bet.payout = Math.floor(bet.stake * bet.autoCashAt);
          this._settle(bet, bet.payout).then(() => this.hooks.onState());
        }
      }
      if (mult >= r.crashPoint) {
        r.phase = 'crashed';
        r.phaseEndsAt = now + this.crashedMs;
        this.history.unshift({
          roundId: r.id, crashPoint: r.crashPoint,
          seed: r.seed, commitment: r.commitment,
        });
        this.history = this.history.slice(0, 10);
        for (const bet of r.bets.values()) {
          if (bet.status === 'held') {
            bet.status = 'crashed';
            bet.payout = 0;
            this._settle(bet, 0).then(() => this.hooks.onState());
          }
        }
      }
      this.hooks.onState();
    } else if (r.phase === 'crashed' && now >= r.phaseEndsAt) {
      this._newRound();
      this.hooks.onState();
    }
  }

  _betView(bet) {
    return {
      userId: bet.userId, name: bet.name, stake: bet.stake,
      roundId: bet.roundId, betId: bet.betId, status: bet.status,
      autoCashAt: bet.autoCashAt, cashMult: bet.cashMult, payout: bet.payout,
    };
  }

  stateFor(userId) {
    const r = this.round;
    const mine = r.bets.get(userId) || this.nextBets.get(userId) || null;
    return {
      enabled: true,
      roundId: r.id,
      phase: r.phase,
      multiplier: this.multiplier(),
      commitment: r.commitment, // published before the round runs
      // Seed + crash point are revealed only once the round has crashed.
      crashPoint: r.phase === 'crashed' ? r.crashPoint : null,
      seed: r.phase === 'crashed' ? r.seed : null,
      phaseEndsAt: r.phaseEndsAt,
      startedAt: r.startedAt, // running-phase start (0 until running)
      growth: this.growth, // page interpolates the multiplier between states
      serverNow: Date.now(), // page corrects its clock offset from this
      bets: [...r.bets.values()].map((b) => this._betView(b)),
      nextBets: [...this.nextBets.values()].map((b) => this._betView(b)),
      myBet: mine ? this._betView(mine) : null,
      history: this.history,
      stakes: CRASH_STAKES,
    };
  }
}

module.exports = { CrashEngine, CRASH_STAKES, crashPointFromSeed, commitmentOf };
