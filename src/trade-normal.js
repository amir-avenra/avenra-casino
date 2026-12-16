// Trading Race — Normal Trading (ترید نرمال) — online 1v1, server-authoritative.
// Beside binary options: each player gets a virtual $100 balance and trades
// BTC long/short with leverage 1-100x, own margin, optional TP/SL, zero fees.
// First equity to reach $110 wins the whole pot; equity hitting zero is
// liquidation and loses immediately; 2-hour cap, higher equity wins,
// exact tie is a draw (winner -2, stakes refunded by settleMatch).
// Server feed price only; stale feed blocks opening (closing also needs a
// fresh price — never settle on a fabricated one). Opponent position is
// never sent: only balance/equity + progress to target.
// Cross-margin equity model: equity = realized balance + unrealized PnL,
// PnL = margin * leverage * dir * (price/entry - 1). Liquidation price is
// where equity = 0.
const { momentumSignal, normalizeDifficulty } = require('./trade-bot');

const NORMAL_START_BALANCE = 100;
const NORMAL_TARGET_BALANCE = 110;
const NORMAL_MAX_LEVERAGE = 100;
const NORMAL_MIN_MARGIN = 1; // dollars; below this balance a player can no longer trade
const NORMAL_TIME_CAP_MS = 2 * 60 * 60 * 1000;
const NORMAL_STAKES = [100, 300, 500]; // cents: $1 / $3 / $5 (binary stays 10/25/50)
const NORMAL_DISCONNECT_MS = 120000;
const NORMAL_TICK_MS = 250;
const KEEP_HISTORY = 12;
let _nextId = 1;

const round2 = (n) => Math.round(n * 100) / 100;

class TradeNormalMatch {
  constructor(stake, opts = {}) {
    this.id = 'tn' + (_nextId++) + '_' + Date.now().toString(36);
    this.stake = stake;
    this.paid = stake;
    this.priv = !!opts.priv;
    this.vsBot = !!opts.vsBot;
    this.difficulty = opts.difficulty || null;
    this.feed = opts.feed || { getPrice: () => null, isFresh: () => false };
    this.startBalance = opts.startBalance || NORMAL_START_BALANCE;
    this.targetBalance = opts.targetBalance || NORMAL_TARGET_BALANCE;
    this.timeCapMs = opts.timeCapMs || NORMAL_TIME_CAP_MS;
    this.disconnectMs = opts.disconnectMs || NORMAL_DISCONNECT_MS;
    this.tickMs = opts.tickMs || NORMAL_TICK_MS;
    this.feedWaitMs = opts.feedWaitMs != null ? opts.feedWaitMs : 30000;
    this.players = [];
    this.phase = 'waiting';
    this.winner = -1;
    this.result = null;
    this.startedAt = 0;
    this.endsAt = 0;
    this._tickTimer = null;
    this._capTimer = null;
    this._discTimers = [null, null];
    this._capWaitSince = 0;
    this.onState = null;
    this.onEnd = null;
  }
  get pot() { return 2 * this.paid; }
  addPlayer(userId, name, isBot) {
    if (this.players.length >= 2) return { ok: false, error: 'بازی پر است' };
    if (this.players.some((p) => p.userId === userId)) return { ok: false, error: 'قبلاً وارد شدی' };
    this.players.push({
      userId, name, isBot: !!isBot, connected: true,
      balance: this.startBalance, position: null, last: null, history: [],
    });
    return { ok: true };
  }
  isFull() { return this.players.length === 2; }
  idxOf(userId) { return this.players.findIndex((p) => p.userId === userId); }
  emit() { if (this.onState) this.onState(); }
  _price() {
    try { const p = this.feed.getPrice(); return typeof p === 'number' && isFinite(p) && p > 0 ? p : null; }
    catch (e) { return null; }
  }
  _fresh() { try { return !!this.feed.isFresh(); } catch (e) { return false; } }

  pnlAt(p, price) {
    if (!p.position || price == null) return 0;
    const pos = p.position;
    const dir = pos.dir === 'long' ? 1 : -1;
    return pos.margin * pos.leverage * dir * (price / pos.entryPrice - 1);
  }
  equityAt(p, price) { return p.balance + this.pnlAt(p, price); }
  targetPrice(p) {
    if (!p.position) return null;
    const pos = p.position;
    const dir = pos.dir === 'long' ? 1 : -1;
    // equity=target -> price/entry = 1 + dir * (target-balance)/(margin*leverage)
    const f = 1 + dir * ((this.targetBalance - p.balance) / (pos.margin * pos.leverage));
    return f > 0 ? pos.entryPrice * f : 0;
  }
  liquidationPrice(p) {
    if (!p.position) return null;
    const pos = p.position;
    const dir = pos.dir === 'long' ? 1 : -1;
    // equity=0 -> price/entry = 1 - dir * balance/(margin*leverage)
    const f = 1 - dir * (p.balance / (pos.margin * pos.leverage));
    return f > 0 ? pos.entryPrice * f : 0;
  }

  start() {
    if (!this.isFull()) return { ok: false, error: 'حریف پیدا نشد' };
    if (this.phase !== 'waiting') return { ok: false, error: 'بازی شروع شده' };
    this.phase = 'playing';
    this.startedAt = Date.now();
    this.endsAt = this.startedAt + this.timeCapMs;
    this.players.forEach((p, i) => { if (!p.connected) this._armDisconnect(i); });
    this._tickTimer = setInterval(() => this._tick(), this.tickMs);
    if (this._tickTimer.unref) this._tickTimer.unref();
    this._capTimer = setTimeout(() => this._timeCap(), this.timeCapMs);
    if (this._capTimer.unref) this._capTimer.unref();
    this.emit();
    return { ok: true };
  }

  _validateTpsl(dir, entry, tp, sl) {
    const out = { tp: null, sl: null };
    if (tp != null && tp !== '') {
      tp = Number(tp);
      if (!isFinite(tp) || tp <= 0) return { error: 'حد سود نامعتبر است' };
      if (dir === 'long' && tp <= entry) return { error: 'حد سود لانگ باید بالاتر از قیمت ورود (فعلی) باشد' };
      if (dir === 'short' && tp >= entry) return { error: 'حد سود شورت باید پایین‌تر از قیمت ورود باشد' };
      out.tp = tp;
    }
    if (sl != null && sl !== '') {
      sl = Number(sl);
      if (!isFinite(sl) || sl <= 0) return { error: 'حد ضرر نامعتبر است' };
      if (dir === 'long' && sl >= entry) return { error: 'حد ضرر لانگ باید پایین‌تر از قیمت ورود باشد' };
      if (dir === 'short' && sl <= entry) return { error: 'حد ضرر شورت باید بالاتر از قیمت ورود باشد' };
      out.sl = sl;
    }
    return out;
  }

  open(userId, opts = {}) {
    if (this.phase !== 'playing') return { ok: false, error: 'بازی در جریان نیست' };
    const idx = this.idxOf(userId);
    if (idx < 0) return { ok: false, error: 'تو این بازی نیستی' };
    const p = this.players[idx];
    if (p.position) return { ok: false, error: 'یک پوزیشن باز داری؛ اول ببندش' };
    const dir = opts.dir;
    if (dir !== 'long' && dir !== 'short') return { ok: false, error: 'جهت پوزیشن نامعتبر است' };
    const leverage = Number(opts.leverage);
    if (!isFinite(leverage) || leverage < 1 || leverage > NORMAL_MAX_LEVERAGE)
      return { ok: false, error: 'اهرم باید بین ۱ تا ۱۰۰ باشد' };
    const margin = round2(Number(opts.margin));
    if (!isFinite(margin) || margin <= 0) return { ok: false, error: 'مارجین نامعتبر است' };
    if (margin < NORMAL_MIN_MARGIN) return { ok: false, error: 'حداقل مارجین ۱ دلار است' };
    if (margin > p.balance + 1e-9) return { ok: false, error: 'مارجین بیشتر از موجودی توست' };
    const price = this._price();
    if (!this._fresh() || price == null)
      return { ok: false, error: 'قیمت بیت‌کوین موقتاً قطع است؛ باز کردن پوزیشن متوقف شده' };
    const v = this._validateTpsl(dir, price, opts.tp, opts.sl);
    if (v.error) return { ok: false, error: v.error };
    p.position = {
      dir, leverage: Math.round(leverage * 100) / 100, margin: round2(margin),
      entryPrice: price, openedAt: Date.now(), tp: v.tp, sl: v.sl,
    };
    this.emit();
    return { ok: true };
  }

  updateTpsl(userId, opts = {}) {
    const idx = this.idxOf(userId);
    if (idx < 0 || this.phase !== 'playing') return { ok: false, error: 'پوزیشن باز نداری' };
    const p = this.players[idx];
    if (!p.position) return { ok: false, error: 'پوزیشن باز نداری' };
    // Against the CURRENT price, not the entry: a level already behind the
    // market would fire on the next tick instead of acting as a target/stop.
    const price = this._price();
    if (!this._fresh() || price == null) return { ok: false, error: 'قیمت قطع است؛ تغییر حد سود/ضرر موقتاً ممکن نیست' };
    const v = this._validateTpsl(p.position.dir, price, opts.tp, opts.sl);
    if (v.error) return { ok: false, error: v.error.replace('قیمت ورود', 'قیمت فعلی') };
    p.position.tp = v.tp; p.position.sl = v.sl;
    this.emit();
    return { ok: true };
  }

  // close(userId)                  -> whole position (manual)
  // close(userId, { percent: 40 }) -> closes 40% of it at the current price; the rest keeps running
  // (internal callers may still pass a reason string).
  close(userId, opts) {
    const idx = this.idxOf(userId);
    if (idx < 0 || this.phase !== 'playing') return { ok: false, error: 'پوزیشن باز نداری' };
    const p = this.players[idx];
    if (!p.position) return { ok: false, error: 'پوزیشن باز نداری' };
    const price = this._price();
    if (!this._fresh() || price == null)
      return { ok: false, error: 'قیمت قطع است؛ بستن پوزیشن موقتاً ممکن نیست' };
    const reason = typeof opts === 'string' ? opts : 'manual';
    let percent = 100;
    if (opts && typeof opts === 'object' && opts.percent != null) {
      percent = Number(opts.percent);
      if (!isFinite(percent) || percent <= 0 || percent > 100) return { ok: false, error: 'درصد بستن باید بین ۱ تا ۱۰۰ باشد' };
    }
    if (percent < 100) {
      const pos = p.position;
      const closeMargin = round2(pos.margin * percent / 100);
      const rest = round2(pos.margin - closeMargin);
      if (closeMargin < 0.01) return { ok: false, error: 'مقدار بستن خیلی کم است' };
      // A remainder below the minimum margin could never be managed: close it all instead.
      if (rest >= NORMAL_MIN_MARGIN) {
        this._closePart(idx, price, closeMargin, reason === 'manual' ? 'partial' : reason);
        this.emit();
        return { ok: true, partial: true, remaining: rest };
      }
    }
    this._closeAt(idx, price, reason);
    // A manual close can itself reach the target or wipe the balance; the
    // tick loop only looks at open positions, so settle it here.
    if (!this._checkEnd(idx)) this.emit();
    return { ok: true, partial: false };
  }
  // Realise the profit/loss of `closeMargin` dollars of margin (PnL is proportional to margin at a fixed
  // leverage) and shrink the position. Cross margin: the liquidation price is derived from the new balance.
  _closePart(idx, price, closeMargin, reason) {
    const p = this.players[idx];
    const pos = p.position;
    const frac = closeMargin / pos.margin;
    let pnl = this.pnlAt(p, price) * frac;
    if (p.balance + pnl < 0) pnl = -p.balance;
    p.balance = round2(Math.max(0, p.balance + pnl));
    pos.margin = round2(pos.margin - closeMargin);
    const rec = {
      dir: pos.dir, leverage: pos.leverage, margin: closeMargin,
      entryPrice: pos.entryPrice, exitPrice: price, pnl: round2(pnl),
      openedAt: pos.openedAt, closedAt: Date.now(), reason, partial: true,
      remainingMargin: pos.margin, balanceAfter: p.balance,
    };
    p.last = rec;
    p.history.push(rec);
    if (p.history.length > KEEP_HISTORY) p.history.splice(0, p.history.length - KEEP_HISTORY);
    return rec;
  }
  // Realized balance decides the race once nothing is open: target reached
  // wins; a balance too small to open the minimum margin is liquidation.
  _checkEnd(i) {
    if (this.phase !== 'playing') return true;
    const p = this.players[i];
    if (p.position) return false;
    if (p.balance >= this.targetBalance) { this.finish(i, 'target'); return true; }
    if (p.balance < NORMAL_MIN_MARGIN) { this.finish(1 - i, 'liquidation'); return true; }
    return false;
  }

  _closeAt(idx, price, reason) {
    const p = this.players[idx];
    const pos = p.position;
    if (!pos) return null;
    let pnl = this.pnlAt(p, price);
    // Cross margin: loss cannot exceed the whole balance.
    if (p.balance + pnl < 0) pnl = -p.balance;
    p.balance = round2(Math.max(0, p.balance + pnl));
    p.position = null;
    const rec = {
      dir: pos.dir, leverage: pos.leverage, margin: pos.margin,
      entryPrice: pos.entryPrice, exitPrice: price, pnl: round2(pnl),
      openedAt: pos.openedAt, closedAt: Date.now(), reason,
      balanceAfter: p.balance,
    };
    p.last = rec;
    p.history.push(rec);
    if (p.history.length > KEEP_HISTORY) p.history.splice(0, p.history.length - KEEP_HISTORY);
    return rec;
  }

  _tick() {
    if (this.phase !== 'playing') return;
    const price = this._price();
    if (!this._fresh() || price == null) return; // never settle on stale price
    let changed = false;
    // Both players can hit an end condition in the same tick: resolve by
    // equity (higher wins), never by array order.
    const ends = [];
    for (let i = 0; i < 2; i++) {
      const p = this.players[i];
      if (!p.position) continue;
      const eq = this.equityAt(p, price);
      if (eq <= 0) ends.push({ i, kind: 'liquidation', eq });
      else if (eq >= this.targetBalance) ends.push({ i, kind: 'target', eq });
    }
    if (ends.length) {
      for (const e of ends) this._closeAt(e.i, price, e.kind);
      if (ends.length === 2) {
        const [x, y] = ends;
        if (x.kind === y.kind) {
          if (Math.abs(x.eq - y.eq) < 0.005) return this.finish(-2, 'timecap-draw');
          const hi = x.eq > y.eq ? x : y;
          return this.finish(x.kind === 'target' ? hi.i : 1 - hi.i, x.kind);
        }
        const tgt = x.kind === 'target' ? x : y;
        return this.finish(tgt.i, 'target');
      }
      const e = ends[0];
      return this.finish(e.kind === 'target' ? e.i : 1 - e.i, e.kind);
    }
    for (let i = 0; i < 2; i++) {
      const p = this.players[i];
      if (!p.position) continue;
      const pos = p.position;
      const tpHit = pos.tp != null && (pos.dir === 'long' ? price >= pos.tp : price <= pos.tp);
      const slHit = pos.sl != null && (pos.dir === 'long' ? price <= pos.sl : price >= pos.sl);
      if (tpHit || slHit) {
        this._closeAt(i, price, tpHit ? 'tp' : 'sl');
        changed = true;
        if (this._checkEnd(i)) return;
      }
    }
    // Equity is live data for both screens; broadcast on tick only when a
    // position is open (price ticks already flow separately otherwise).
    if (changed || this.players.some((p) => p.position)) this.emit();
  }

  _timeCap() {
    if (this.phase !== 'playing') return;
    const price = this._price();
    if (!this._fresh() || price == null) {
      if (!this._capWaitSince) this._capWaitSince = Date.now();
      if (Date.now() - this._capWaitSince < this.feedWaitMs) {
        this._capTimer = setTimeout(() => this._timeCap(), 500);
        if (this._capTimer.unref) this._capTimer.unref();
        return;
      }
      // Feed never returned: compare realized balances, invent nothing.
      return this._capFinish(this.players.map((p) => p.balance));
    }
    const equities = this.players.map((p) => this.equityAt(p, price));
    for (let i = 0; i < 2; i++) if (this.players[i].position) this._closeAt(i, price, 'timecap');
    this._capFinish(equities);
  }
  _capFinish(equities) {
    const [a, b] = equities;
    if (Math.abs(a - b) < 0.005) return this.finish(-2, 'timecap-draw');
    return this.finish(a > b ? 0 : 1, 'timecap');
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
    if (this.phase === 'playing' && !this._discTimers[idx]) this._armDisconnect(idx);
    this.emit();
  }
  _armDisconnect(idx) {
    if (this._discTimers[idx]) clearTimeout(this._discTimers[idx]);
    this._discTimers[idx] = setTimeout(() => {
      this._discTimers[idx] = null;
      if (this.phase === 'playing' && !this.players[idx].connected) this.forfeitIdx(idx, 'left');
    }, this.disconnectMs);
    if (this._discTimers[idx].unref) this._discTimers[idx].unref();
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
    if (this._tickTimer) { clearInterval(this._tickTimer); this._tickTimer = null; }
    if (this._capTimer) { clearTimeout(this._capTimer); this._capTimer = null; }
    for (let i = 0; i < 2; i++) {
      if (this._discTimers[i]) { clearTimeout(this._discTimers[i]); this._discTimers[i] = null; }
    }
  }
  clearTimer() { this.clearTimers(); }

  finish(winnerIdx, how) {
    if (this.phase === 'finished') return;
    this.clearTimers();
    this.phase = 'finished';
    this.winner = winnerIdx;
    this.result = { how };
    for (const p of this.players) p.position = null;
    this.emit();
    if (this.onEnd) this.onEnd(this);
  }

  stateFor(viewerId) {
    const myIdx = this.idxOf(viewerId);
    const price = this._price();
    return {
      game: 'trade',
      mode: 'normal',
      matchId: this.id,
      stake: this.stake,
      pot: this.pot,
      priv: this.priv,
      vsBot: this.vsBot,
      difficulty: this.difficulty,
      phase: this.phase,
      myIdx,
      startBalance: this.startBalance,
      targetBalance: this.targetBalance,
      maxLeverage: NORMAL_MAX_LEVERAGE,
      startedAt: this.startedAt,
      endsAt: this.endsAt,
      now: Date.now(),
      feedFresh: this._fresh(),
      price,
      winner: this.winner,
      result: this.result,
      players: this.players.map((p, i) => {
        const eq = price != null ? this.equityAt(p, price) : p.balance;
        const base = {
          userId: p.userId, name: p.name, isBot: !!p.isBot, connected: p.connected,
          balance: round2(p.balance),
          equity: round2(Math.max(0, eq)),
          progress: Math.max(0, Math.min(1, (eq - this.startBalance) / (this.targetBalance - this.startBalance))),
          inPosition: !!p.position,
        };
        if (i === myIdx) {
          base.position = p.position ? Object.assign({}, p.position, {
            pnl: round2(this.pnlAt(p, price)),
            liquidationPrice: this.liquidationPrice(p),
            targetPrice: this.targetPrice(p),
          }) : null;
          base.last = p.last ? Object.assign({}, p.last) : null;
          base.history = p.history.map((h) => Object.assign({}, h));
        }
        return base;
      }),
    };
  }
}

// House bot for normal mode: momentum direction, difficulty = leverage /
// margin fraction / reaction speed / take-profit discipline. Past data only.
// Paced for the 2-hour / $110-target race: patient entries, moderate
// leverage and margin, wider TP/SL — skill over frantic scalping.
const NORMAL_BOT_CFG = {
  easy:   { follow: 0.55, think: [20000, 60000], leverage: [2, 6], marginFrac: [0.15, 0.3], tpPct: 0.010, slPct: 0.012 },
  medium: { follow: 0.68, think: [12000, 40000], leverage: [5, 15], marginFrac: [0.2, 0.4], tpPct: 0.008, slPct: 0.008 },
  hard:   { follow: 0.80, think: [8000, 25000], leverage: [10, 30], marginFrac: [0.3, 0.5], tpPct: 0.006, slPct: 0.006 },
};

class TradeNormalBot {
  constructor(match, botId, opts = {}) {
    this.match = match;
    this.botId = botId;
    this.difficulty = normalizeDifficulty(opts.difficulty);
    this.cfg = NORMAL_BOT_CFG[this.difficulty];
    this.thinkRange = opts.thinkRange || this.cfg.think;
    this.rng = typeof opts.rng === 'function' ? opts.rng : Math.random;
    this.timer = null;
    this.stopped = false;
  }
  _me() { const i = this.match.idxOf(this.botId); return i >= 0 ? this.match.players[i] : null; }
  _rand(lo, hi) { return lo + this.rng() * (hi - lo); }
  start() { this._schedule(); }
  notify() { this._schedule(); }
  stop() { this.stopped = true; if (this.timer) { clearTimeout(this.timer); this.timer = null; } }
  _schedule() {
    if (this.stopped || this.timer || this.match.phase !== 'playing') return;
    const me = this._me();
    if (!me || me.position) return;
    const delay = this._rand(this.thinkRange[0], this.thinkRange[1]);
    this.timer = setTimeout(() => { this.timer = null; this._act(); }, delay);
    if (this.timer.unref) this.timer.unref();
  }
  decide() {
    let signal = 0;
    try {
      const feed = this.match.feed;
      signal = momentumSignal(typeof feed.candles === 'function' ? feed.candles() : []);
    } catch (e) { signal = 0; }
    if (!signal || !isFinite(signal)) return this.rng() < 0.5 ? 'long' : 'short';
    const withTrend = signal > 0 ? 'long' : 'short';
    const against = signal > 0 ? 'short' : 'long';
    return this.rng() < this.cfg.follow ? withTrend : against;
  }
  _act() {
    if (this.stopped || this.match.phase !== 'playing') return;
    const me = this._me();
    if (!me || me.position) return;
    let price = null;
    try { price = this.match.feed.isFresh() ? this.match.feed.getPrice() : null; } catch (e) {}
    if (!price) { // retry soon, never enter on stale price
      this.timer = setTimeout(() => { this.timer = null; this._act(); }, 2000);
      if (this.timer.unref) this.timer.unref();
      return;
    }
    const dir = this.decide();
    const leverage = Math.round(this._rand(this.cfg.leverage[0], this.cfg.leverage[1]));
    const margin = Math.max(1, Math.floor(me.balance * this._rand(this.cfg.marginFrac[0], this.cfg.marginFrac[1])));
    const s = dir === 'long' ? 1 : -1;
    const r = this.match.open(this.botId, {
      dir, leverage, margin,
      tp: price * (1 + s * this.cfg.tpPct),
      sl: price * (1 - s * this.cfg.slPct),
    });
    if (!r.ok) this._schedule();
  }
}

module.exports = {
  TradeNormalMatch, TradeNormalBot,
  NORMAL_START_BALANCE, NORMAL_TARGET_BALANCE, NORMAL_MAX_LEVERAGE,
  NORMAL_TIME_CAP_MS, NORMAL_DISCONNECT_MS, NORMAL_STAKES, NORMAL_MIN_MARGIN,
};
