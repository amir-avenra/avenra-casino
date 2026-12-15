// Trading Race — Binary Options (مسابقه ترید) — online 1v1, server-authoritative.
// Both players start at the same time, each on their own screen, with
// unlimited analysis time. A trade is a prediction: will the BTC price be
// higher ('up') or lower ('down') exactly TRADE_EXPIRY_MS later? The server
// stamps the entry price from its own BTC feed (src/btc-feed.js) at entry
// and compares against the feed price at expiry — the client never supplies
// a price, so there is nothing to forge. Correct = 1 point, wrong = 0,
// exactly equal = void (no point, just enter again). One open trade per
// player at a time. First to TRADE_TARGET_POINTS points wins the whole pot
// (2 x stake), like penalty / race / nardi. No house cut, no cube: what a
// player can lose is always exactly the stake already escrowed.
// Stakes in cents: 10 / 25 / 50.
//
// Fairness notes:
//   * Entry is refused while the feed is stale — nobody enters at a price
//     the server cannot currently verify.
//   * If the feed is stale at the expiry moment, resolution waits up to
//     TRADE_FEED_WAIT_MS for a fresh price and then voids the trade
//     ('void-feed'). The server NEVER fabricates or guesses an exit price:
//     a void costs nobody a point, an invented price could cost the pot.
//   * The opponent's open-trade direction/entry price are never sent to the
//     other player (stateFor redacts them) — otherwise the second player
//     could copy or hedge the first player's trade for free.
//   * If both players reach the target at (nearly) the same moment, the
//     server's resolution order decides: the first resolution that reaches
//     the target finishes the match immediately.
//   * Disconnecting mid-match starts a TRADE_DISCONNECT_MS clock; not being
//     back in time forfeits ('left'). Each player has their own clock.
const TRADE_STAKES = [10, 25, 50];
const TRADE_TARGET_POINTS = 3;    // first to 3 points takes the pot
const TRADE_EXPIRY_MS = 60000;    // a trade settles exactly 60 s after entry
const TRADE_CANDLE_MS = 60000;    // chart candle size the client draws
const TRADE_DISCONNECT_MS = 120000; // 2 min to reconnect before forfeiting
const TRADE_FEED_WAIT_MS = 30000; // how long expiry resolution waits for a fresh price
const FEED_RETRY_MS = 500;        // re-check interval while waiting for the feed
const KEEP_HISTORY = 12;          // resolved trades kept per player

let _nextId = 1;

class TradeMatch {
  // opts: { priv, feed, targetPoints, expiryMs, disconnectMs, feedWaitMs,
  //         candleMs, feedRetryMs, vsBot, difficulty }
  // vsBot: solo match against the house bot (src/trade-bot.js). The bot is
  // a normal player here; stake 0 = free practice (priv, no stats/feed).
  // feed: { getPrice(): number|null, isFresh(): boolean } — the server BTC
  // feed; tests inject a mock. Without a feed no trade can ever be entered.
  constructor(stake, opts = {}) {
    this.id = 'tr' + (_nextId++) + '_' + Date.now().toString(36);
    this.stake = stake;
    this.paid = stake;      // what EACH player has paid in (fixed: no cube)
    this.priv = !!opts.priv; // friend match: unranked, not shown in the public feed
    this.vsBot = !!opts.vsBot;
    this.difficulty = opts.difficulty || null; // bot difficulty key, vsBot only
    this.feed = opts.feed || { getPrice: () => null, isFresh: () => false };
    this.targetPoints = opts.targetPoints || TRADE_TARGET_POINTS;
    this.expiryMs = opts.expiryMs || TRADE_EXPIRY_MS;
    this.disconnectMs = opts.disconnectMs || TRADE_DISCONNECT_MS;
    this.feedWaitMs = opts.feedWaitMs != null ? opts.feedWaitMs : TRADE_FEED_WAIT_MS;
    this.candleMs = opts.candleMs || TRADE_CANDLE_MS;
    this.feedRetryMs = opts.feedRetryMs || FEED_RETRY_MS;
    this.players = [];      // { userId, name, isBot, points, connected, open, last, history }
    this.phase = 'waiting'; // waiting | playing | finished
    this.winner = -1;
    this.result = null;     // { how: 'points' | 'resign' | 'left' }
    this.startedAt = 0;
    this._expiryTimers = [null, null];
    this._discTimers = [null, null];
    this.onState = null;
    this.onEnd = null;
  }

  get pot() { return 2 * this.paid; }

  addPlayer(userId, name, isBot) {
    if (this.players.length >= 2) return { ok: false, error: 'بازی پر است' };
    if (this.players.some((p) => p.userId === userId)) return { ok: false, error: 'قبلاً وارد شدی' };
    this.players.push({ userId, name, isBot: !!isBot, points: 0, connected: true, open: null, last: null, history: [] });
    return { ok: true };
  }
  isFull() { return this.players.length === 2; }
  idxOf(userId) { return this.players.findIndex((p) => p.userId === userId); }
  emit() { if (this.onState) this.onState(); }

  // Feed reads are guarded: a throwing feed must look like a dead feed,
  // never crash a match that has money on it.
  _price() {
    try {
      const p = this.feed.getPrice();
      return typeof p === 'number' && isFinite(p) && p > 0 ? p : null;
    } catch (e) { return null; }
  }
  _fresh() {
    try { return !!this.feed.isFresh(); } catch (e) { return false; }
  }

  start() {
    if (!this.isFull()) return { ok: false, error: 'حریف پیدا نشد' };
    if (this.phase !== 'waiting') return { ok: false, error: 'بازی شروع شده' };
    this.phase = 'playing';
    this.startedAt = Date.now();
    // A player who dropped before the start gets the same reconnect clock.
    this.players.forEach((p, i) => { if (!p.connected) this._armDisconnect(i); });
    this.emit();
    return { ok: true };
  }

  // Open a trade. Entry price is the server feed price right now; the trade
  // settles expiryMs later against the feed price then.
  enter(userId, dir) {
    if (this.phase !== 'playing') return { ok: false, error: 'بازی در جریان نیست' };
    const idx = this.idxOf(userId);
    if (idx < 0) return { ok: false, error: 'تو این بازی نیستی' };
    if (dir !== 'up' && dir !== 'down') return { ok: false, error: 'جهت معامله نامعتبر است' };
    const p = this.players[idx];
    if (p.open) return { ok: false, error: 'یک معامله باز داری؛ تا پایانش صبر کن' };
    const price = this._price();
    if (!this._fresh() || price == null) {
      return { ok: false, error: 'قیمت بیت‌کوین موقتاً قطع است؛ ورود به معامله متوقف شده' };
    }
    const now = Date.now();
    p.open = { dir, entryPrice: price, enteredAt: now, expiresAt: now + this.expiryMs };
    this._armExpiry(idx, this.expiryMs);
    this.emit();
    return { ok: true };
  }

  _armExpiry(idx, ms) {
    if (this._expiryTimers[idx]) clearTimeout(this._expiryTimers[idx]);
    this._expiryTimers[idx] = setTimeout(() => {
      this._expiryTimers[idx] = null;
      this._resolve(idx);
    }, ms);
  }

  // Expiry moment (and feed-wait retries). Settles the player's open trade.
  _resolve(idx) {
    if (this.phase !== 'playing') return;
    const p = this.players[idx];
    if (!p || !p.open) return;
    const open = p.open;
    const price = this._price();
    if (!this._fresh() || price == null) {
      // No verifiable price right now. Wait for the feed, up to feedWaitMs
      // past expiry; after that void the trade rather than invent a price.
      const waited = Date.now() - open.expiresAt;
      if (waited < this.feedWaitMs) {
        this._armExpiry(idx, Math.min(this.feedRetryMs, this.feedWaitMs - waited));
        return;
      }
      return this._settle(idx, null, 'void-feed');
    }
    if (price === open.entryPrice) return this._settle(idx, price, 'void');
    const correct = open.dir === 'up' ? price > open.entryPrice : price < open.entryPrice;
    this._settle(idx, price, correct ? 'win' : 'lose');
  }

  _settle(idx, exitPrice, result) {
    const p = this.players[idx];
    const open = p.open;
    p.open = null;
    const rec = {
      dir: open.dir, entryPrice: open.entryPrice, exitPrice,
      enteredAt: open.enteredAt, expiresAt: open.expiresAt,
      resolvedAt: Date.now(), result,
    };
    p.last = rec;
    p.history.push(rec);
    if (p.history.length > KEEP_HISTORY) p.history.splice(0, p.history.length - KEEP_HISTORY);
    if (result === 'win') p.points += 1;
    // Reaching the target ends the match on the spot — server order decides
    // if both players were about to score.
    if (p.points >= this.targetPoints) return this.finish(idx, 'points');
    this.emit();
  }

  resign(userId) {
    if (this.phase === 'finished') return { ok: false, error: 'بازی تمام شده' };
    const idx = this.idxOf(userId);
    if (idx < 0) return { ok: false, error: 'تو این بازی نیستی' };
    if (!this.isFull()) return { ok: false, error: 'بازی شروع نشده' };
    this.forfeitIdx(idx, 'resign');
    return { ok: true };
  }
  forfeit(userId) { return this.resign(userId); }
  forfeitIdx(idx, how) { this.finish(1 - idx, how); }

  playerDisconnected(userId) {
    if (this.phase === 'finished') return;
    const idx = this.idxOf(userId);
    if (idx < 0) return;
    this.players[idx].connected = false;
    // Mid-match the reconnect clock runs. A repeated disconnect event does
    // not restart it — the deadline is from when they actually vanished.
    if (this.phase === 'playing' && !this._discTimers[idx]) this._armDisconnect(idx);
    this.emit();
  }
  _armDisconnect(idx) {
    if (this._discTimers[idx]) clearTimeout(this._discTimers[idx]);
    this._discTimers[idx] = setTimeout(() => {
      this._discTimers[idx] = null;
      if (this.phase === 'playing' && !this.players[idx].connected) this.forfeitIdx(idx, 'left');
    }, this.disconnectMs);
  }
  playerReconnected(userId) {
    if (this.phase === 'finished') return;
    const idx = this.idxOf(userId);
    if (idx < 0) return;
    this.players[idx].connected = true;
    if (this._discTimers[idx]) { clearTimeout(this._discTimers[idx]); this._discTimers[idx] = null; }
    this.emit();
  }

  clearTimers() {
    for (let i = 0; i < 2; i++) {
      if (this._expiryTimers[i]) { clearTimeout(this._expiryTimers[i]); this._expiryTimers[i] = null; }
      if (this._discTimers[i]) { clearTimeout(this._discTimers[i]); this._discTimers[i] = null; }
    }
  }
  clearTimer() { this.clearTimers(); } // nardi-style alias for cleanup code

  finish(winnerIdx, how) {
    if (this.phase === 'finished') return; // onEnd (and payout) exactly once
    this.clearTimers();
    this.phase = 'finished';
    this.winner = winnerIdx;
    this.result = { how };
    // Any still-open trade is dead with the match; the pot settles whole.
    for (const p of this.players) p.open = null;
    this.emit();
    if (this.onEnd) this.onEnd(this);
  }

  stateFor(viewerId) {
    const myIdx = this.idxOf(viewerId);
    return {
      game: 'trade',
      mode: 'binary',
      matchId: this.id,
      stake: this.stake,
      pot: this.pot,
      priv: this.priv,
      vsBot: this.vsBot,
      difficulty: this.difficulty,
      phase: this.phase,
      myIdx,
      target: this.targetPoints,
      expiryMs: this.expiryMs,
      candleMs: this.candleMs,
      startedAt: this.startedAt,
      // Server clock at send time: the client derives its clock offset from
      // this, so countdowns stay right on a phone whose clock is off.
      now: Date.now(),
      feedFresh: this._fresh(),
      price: this._price(),
      winner: this.winner,
      result: this.result,
      players: this.players.map((p, i) => ({
        userId: p.userId,
        name: p.name,
        isBot: !!p.isBot,
        points: p.points,
        connected: p.connected,
        // Own open trade in full; the opponent's is redacted to timing only
        // (direction/entry price would let the viewer copy or hedge it).
        // Resolved trades (last/history) are public for both.
        open: !p.open ? null
          : i === myIdx ? Object.assign({}, p.open)
          : { enteredAt: p.open.enteredAt, expiresAt: p.open.expiresAt },
        last: p.last ? Object.assign({}, p.last) : null,
        history: p.history.map((h) => Object.assign({}, h)),
      })),
    };
  }
}

module.exports = {
  TradeMatch,
  TRADE_STAKES, TRADE_TARGET_POINTS, TRADE_EXPIRY_MS, TRADE_CANDLE_MS,
  TRADE_DISCONNECT_MS, TRADE_FEED_WAIT_MS,
};
