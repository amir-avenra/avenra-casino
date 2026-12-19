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
    this.disconnectNoticeMs = opts.disconnectNoticeMs; // grace before the 'connection lost' push (default 20s)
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
    this.onNotify = null; // (idx, kind, data) -> true if a push message was attempted
    this.events = [];     // replay: every open/add/close/order, ms since start
    this.trace = [];      // replay: [ms, price, equity0, equity1]
    this._traceStep = 2000; this._traceAt = 0;
  }
  get pot() { return 2 * this.paid; }
  addPlayer(userId, name, isBot) {
    if (this.players.length >= 2) return { ok: false, error: 'بازی پر است' };
    if (this.players.some((p) => p.userId === userId)) return { ok: false, error: 'قبلاً وارد شدی' };
    this.players.push({
      userId, name, isBot: !!isBot, connected: true,
      balance: this.startBalance, position: null, last: null, history: [],
      order: null, orderNote: null, _nearWarn: false,
    });
    return { ok: true };
  }
  isFull() { return this.players.length === 2; }
  idxOf(userId) { return this.players.findIndex((p) => p.userId === userId); }
  emit() { if (this.onState) this.onState(); }
  _log(idx, type, extra) {
    this.events.push(Object.assign({ t: this.startedAt ? Date.now() - this.startedAt : 0, i: idx, type }, extra));
    if (this.events.length > 600) this.events.splice(0, this.events.length - 600);
  }
  // Push message only for a human whose app is closed. Returns true if attempted.
  _notify(idx, kind, data) {
    const p = this.players[idx];
    if (!p || p.isBot || p.connected || !this.onNotify) return false;
    try { return !!this.onNotify(idx, kind, data || {}); } catch (e) { return false; }
  }
  _sample(price, force) {
    const t = this.startedAt ? Date.now() - this.startedAt : 0;
    if (!force && t - this._traceAt < this._traceStep) return;
    this._traceAt = t;
    const eq = (p) => Math.round(Math.max(0, this.equityAt(p, price)) * 100) / 100;
    this.trace.push([t, Math.round(price * 100) / 100, eq(this.players[0]), eq(this.players[1])]);
    if (this.trace.length > 3600) { this.trace = this.trace.filter((_, k) => k % 2 === 0); this._traceStep *= 2; }
  }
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
    { const p0 = this._price(); if (p0 != null) this._sample(p0, true); }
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
    if (p.order) return { ok: false, error: 'یک سفارش در انتظار داری؛ اول لغوش کن' };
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
    p._nearWarn = false;
    this._log(idx, 'open', { dir, price, margin: p.position.margin, leverage: p.position.leverage, via: 'market' });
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

  // placeOrder: "enter when the price reaches X". Below the market it is a
  // limit entry, above it a breakout entry; either way it fills at the first
  // price that touches the trigger (so it can be equal or better for a limit,
  // worse for a breakout; never a better-than-market price). One order at a
  // time, only while flat. Margin is checked again when it fills.
  placeOrder(userId, opts = {}) {
    if (this.phase !== 'playing') return { ok: false, error: 'بازی در جریان نیست' };
    const idx = this.idxOf(userId);
    if (idx < 0) return { ok: false, error: 'تو این بازی نیستی' };
    const p = this.players[idx];
    if (p.position) return { ok: false, error: 'یک پوزیشن باز داری؛ اول ببندش' };
    if (p.order) return { ok: false, error: 'یک سفارش در انتظار داری؛ اول لغوش کن' };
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
      return { ok: false, error: 'قیمت بیت‌کوین موقتاً قطع است؛ ثبت سفارش متوقف شده' };
    const trigger = Number(opts.price);
    if (!isFinite(trigger) || trigger <= 0) return { ok: false, error: 'قیمت سفارش نامعتبر است' };
    const gap = Math.abs(trigger / price - 1);
    if (gap < 0.0001) return { ok: false, error: 'قیمت سفارش خیلی به قیمت فعلی نزدیک است؛ از ورود با قیمت بازار استفاده کن' };
    if (gap > 0.3) return { ok: false, error: 'قیمت سفارش بیشتر از ۳۰٪ با قیمت فعلی فاصله دارد' };
    const v = this._validateTpsl(dir, trigger, opts.tp, opts.sl);
    if (v.error) return { ok: false, error: v.error };
    p.order = {
      dir, leverage: Math.round(leverage * 100) / 100, margin, price: trigger,
      side: trigger < price ? 'down' : 'up', tp: v.tp, sl: v.sl, placedAt: Date.now(),
    };
    p.orderNote = null;
    this._log(idx, 'order', { dir, price: trigger, margin, leverage: p.order.leverage });
    this.emit();
    return { ok: true };
  }
  cancelOrder(userId, reason) {
    const idx = this.idxOf(userId);
    if (idx < 0) return { ok: false, error: 'تو این بازی نیستی' };
    const p = this.players[idx];
    if (!p.order) return { ok: false, error: 'سفارش در انتظاری نداری' };
    p.order = null;
    p.orderNote = { status: 'cancelled', reason: reason || 'manual', at: Date.now() };
    this._log(idx, 'cancel', { reason: p.orderNote.reason });
    this.emit();
    return { ok: true };
  }
  _fillOrder(idx, price) {
    const p = this.players[idx], o = p.order;
    p.order = null;
    const drop = (reason) => {
      p.orderNote = { status: 'cancelled', reason, at: Date.now() };
      this._log(idx, 'cancel', { reason });
      this._notify(idx, 'limit-cancelled', { reason });
    };
    if (o.margin > p.balance + 1e-9) return drop('insufficient');
    const v = this._validateTpsl(o.dir, price, o.tp, o.sl);
    if (v.error) return drop('tpsl');
    p.position = {
      dir: o.dir, leverage: o.leverage, margin: round2(o.margin),
      entryPrice: price, openedAt: Date.now(), tp: v.tp, sl: v.sl, viaOrder: true,
    };
    p._nearWarn = false;
    p.orderNote = { status: 'filled', price, at: Date.now() };
    this._log(idx, 'open', { dir: o.dir, price, margin: p.position.margin, leverage: o.leverage, via: 'limit' });
    this._notify(idx, 'limit-filled', { dir: o.dir, leverage: o.leverage, price, margin: p.position.margin });
  }

  // add(userId, { margin }) -> puts more margin into the OPEN position at the current price,
  // same direction and leverage. The entry price becomes the notional-weighted average, so
  // the position stays one position (TP/SL kept, liquidation recomputed from the new size).
  add(userId, opts = {}) {
    if (this.phase !== 'playing') return { ok: false, error: 'بازی در جریان نیست' };
    const idx = this.idxOf(userId);
    if (idx < 0) return { ok: false, error: 'تو این بازی نیستی' };
    const p = this.players[idx];
    const pos = p.position;
    if (!pos) return { ok: false, error: 'پوزیشن بازی نداری' };
    const add = round2(Number(opts.margin));
    if (!isFinite(add) || add <= 0) return { ok: false, error: 'مارجین نامعتبر است' };
    if (add < NORMAL_MIN_MARGIN) return { ok: false, error: 'حداقل مارجین ۱ دلار است' };
    const price = this._price();
    if (!this._fresh() || price == null)
      return { ok: false, error: 'قیمت بیت‌کوین موقتاً قطع است؛ اضافه کردن به پوزیشن متوقف شده' };
    // Margin is part of the balance (cross margin): total margin may not exceed it, and a
    // position already in loss may only be topped up with what is really left over.
    const free = round2(p.balance - pos.margin);
    if (add > free + 1e-9) return { ok: false, error: free >= NORMAL_MIN_MARGIN
      ? 'بیشتر از موجودی آزادت ($' + free.toFixed(2) + ') نمی‌شود اضافه کرد'
      : 'موجودی آزادی برای اضافه کردن نداری' };
    if (this.equityAt(p, price) <= 0) return { ok: false, error: 'پوزیشن در آستانهٔ لیکویید است' };
    const n1 = pos.margin * pos.leverage, n2 = add * pos.leverage;
    const entry = (n1 + n2) / (n1 / pos.entryPrice + n2 / price);
    const before = { margin: pos.margin, entryPrice: pos.entryPrice };
    pos.entryPrice = entry;
    pos.margin = round2(pos.margin + add);
    pos.adds = (pos.adds || 0) + 1;
    this._log(idx, 'add', { dir: pos.dir, price, margin: add, total: pos.margin, entry: entry });
    this.emit();
    return { ok: true, before, entryPrice: entry, margin: pos.margin };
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
    this._log(idx, 'close', { dir: pos.dir, price, pnl: rec.pnl, reason, margin: closeMargin, partial: true });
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
    this._log(idx, 'close', { dir: pos.dir, price, pnl: rec.pnl, reason, margin: pos.margin });
    if (reason === 'tp' || reason === 'sl' || reason === 'liquidation') this._notify(idx, reason, { pnl: rec.pnl, balance: p.balance });
    return rec;
  }

  _tick() {
    if (this.phase !== 'playing') return;
    const price = this._price();
    if (!this._fresh() || price == null) return; // never settle on stale price
    this._sample(price);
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
    // pending entry orders: fill at the first price that touches the trigger
    for (let i = 0; i < 2; i++) {
      const o = this.players[i].order;
      if (!o) continue;
      if (o.side === 'down' ? price <= o.price : price >= o.price) { this._fillOrder(i, price); changed = true; }
    }
    // near-liquidation push (only ever sent to a player whose app is closed)
    for (let i = 0; i < 2; i++) {
      const p = this.players[i];
      if (!p.position || p.isBot) continue;
      const liq = this.liquidationPrice(p), d0 = Math.abs(p.position.entryPrice - liq), d = Math.abs(price - liq);
      if (!(d0 > 0)) continue;
      const ratio = d / d0;
      if (ratio >= 0.5) p._nearWarn = false;
      else if (ratio <= 0.3 && !p._nearWarn) {
        if (this._notify(i, 'near-liq', { dir: p.position.dir, leverage: p.position.leverage, price, liq, pct: d / price * 100 })) p._nearWarn = true;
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
    if (this.phase === 'playing') {
      const t = setTimeout(() => {
        if (this.phase === 'playing' && !this.players[idx].connected) this._notify(idx, 'disconnect', { ms: this.disconnectMs });
      }, this.disconnectNoticeMs != null ? this.disconnectNoticeMs : 20000);
      if (t.unref) t.unref();
    }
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
    const priceNow = this._price();
    if (priceNow != null) this._sample(priceNow, true);
    for (let i = 0; i < 2; i++) {
      const p = this.players[i];
      if (p.order) { this._log(i, 'cancel', { reason: 'end' }); p.order = null; }
      if (p.position) this._log(i, 'close', { dir: p.position.dir, price: priceNow, pnl: priceNow != null ? Math.round(this.pnlAt(p, priceNow) * 100) / 100 : 0, reason: how, margin: p.position.margin });
      p.position = null;
    }
    for (let i = 0; i < 2; i++) {
      if (how === 'liquidation' && winnerIdx === 1 - i) continue; // the liquidation message already says it
      this._notify(i, 'match-end', { result: winnerIdx === -2 ? 'draw' : winnerIdx === i ? 'win' : 'lose' });
    }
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
          base.order = p.order ? Object.assign({}, p.order) : null;
          base.orderNote = p.orderNote ? Object.assign({}, p.orderNote) : null;
          base.history = p.history.map((h) => Object.assign({}, h));
        }
        return base;
      }),
      // Finished games ship their whole story once so the result screen can replay it.
      replay: this.phase === 'finished' ? {
        trace: this.trace, events: this.events, startedAt: this.startedAt,
        names: this.players.map((p) => p.name),
      } : null,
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
