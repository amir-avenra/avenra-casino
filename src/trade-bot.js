// Trading Race house bot (بازی با ربات) — a server-side opponent so one
// human can play/test solo. The bot is a normal TradeMatch player: it
// enters through match.enter() like everyone else, so it gets the exact
// same rules — server feed entry/exit prices, 60 s expiry, one open trade
// at a time, first to 3 points — and its open direction is redacted from
// the human's stateFor() exactly like a human opponent's.
//
// Fairness: the bot only ever looks at PAST data the human can also see
// (the feed's 1-minute candles and the current price). It has no access
// to future prices and no special entry price. Difficulty only changes
// how strongly it follows short-term momentum and how long it "thinks"
// before entering — on a 60-second BTC call that is a tendency, not an
// edge, so even 'hard' stays beatable.
//
// Economics follow the casino's other house bots (race/penalty): the bot
// is the house and pays no entry; the human's stake is escrowed at start
// and settleMatch() pays the winner the whole pot (2x stake). Stake 0 is
// a free practice match (priv: no stats/feed), for testing.
const TRADE_BOT_NAME = '🤖 ربات';

// follow = probability of trading WITH the momentum signal instead of
// against it; think = [min, max] ms of human-like hesitation before an
// entry; skip = chance to pass on a setup and wait another think cycle.
const TRADE_BOT_DIFFICULTIES = {
  easy:   { follow: 0.55, think: [7000, 22000], skip: 0.35 },
  medium: { follow: 0.68, think: [4000, 14000], skip: 0.20 },
  hard:   { follow: 0.80, think: [2500, 9000],  skip: 0.10 },
};
const DEFAULT_DIFFICULTY = 'medium';

function normalizeDifficulty(d) {
  return Object.prototype.hasOwnProperty.call(TRADE_BOT_DIFFICULTIES, d) ? d : DEFAULT_DIFFICULTY;
}

// Short-term momentum from past 1-minute candle closes: fast EMA vs slow
// EMA, as a relative gap. Positive = recent drift up. Returns 0 when
// there is not enough history to say anything.
function momentumSignal(candles) {
  if (!Array.isArray(candles) || candles.length < 4) return 0;
  const closes = candles.slice(-15).map((c) => c && c.c).filter((c) => typeof c === 'number' && c > 0);
  if (closes.length < 4) return 0;
  const ema = (arr, period) => {
    const k = 2 / (period + 1);
    let v = arr[0];
    for (let i = 1; i < arr.length; i++) v = arr[i] * k + v * (1 - k);
    return v;
  };
  const fast = ema(closes, 3);
  const slow = ema(closes, Math.min(10, closes.length));
  if (!slow) return 0;
  return (fast - slow) / slow;
}

class TradeBot {
  // opts: { difficulty, rng, thinkRange, follow, skipProb, retryMs }
  // rng/thinkRange/follow/skipProb are injectable for tests.
  constructor(match, botId, opts = {}) {
    this.match = match;
    this.botId = botId;
    this.difficulty = normalizeDifficulty(opts.difficulty);
    const cfg = TRADE_BOT_DIFFICULTIES[this.difficulty];
    this.follow = opts.follow != null ? opts.follow : cfg.follow;
    this.thinkRange = opts.thinkRange || cfg.think;
    this.skipProb = opts.skipProb != null ? opts.skipProb : cfg.skip;
    this.retryMs = opts.retryMs || 1500;
    this.rng = typeof opts.rng === 'function' ? opts.rng : Math.random;
    this.timer = null;
    this.stopped = false;
    this._samplePrice = null; // price when the current think cycle began
  }

  _me() {
    const i = this.match.idxOf(this.botId);
    return i >= 0 ? this.match.players[i] : null;
  }
  _rand(lo, hi) { return lo + this.rng() * (hi - lo); }

  start() { this._schedule(); }
  // Called on every match state change: after the bot's trade settles (or
  // the human scores, etc.) this arms the next think cycle if needed.
  notify() { this._schedule(); }
  stop() {
    this.stopped = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  _schedule() {
    if (this.stopped || this.timer) return;
    if (this.match.phase !== 'playing') return;
    const me = this._me();
    if (!me || me.open) return; // one open trade at a time, like everyone
    let delay = this._rand(this.thinkRange[0], this.thinkRange[1]);
    // Sometimes the bot passes on the setup and waits for another look —
    // variable, non-periodic timing like a human scanning the chart.
    if (this.rng() < this.skipProb) delay += this._rand(this.thinkRange[0], this.thinkRange[1]);
    try { this._samplePrice = this.match.feed.getPrice(); } catch (e) { this._samplePrice = null; }
    this.timer = setTimeout(() => { this.timer = null; this._act(); }, delay);
    if (this.timer.unref) this.timer.unref();
  }

  _retry() {
    if (this.stopped || this.timer) return;
    const delay = this.retryMs + this.rng() * this.retryMs;
    this.timer = setTimeout(() => { this.timer = null; this._act(); }, delay);
    if (this.timer.unref) this.timer.unref();
  }

  // Direction from past data only: candle momentum, nudged by what the
  // price did while the bot was "thinking". Follow the signal with the
  // difficulty's probability, otherwise fade it; no signal = coin flip.
  decide() {
    let signal = 0;
    try {
      const feed = this.match.feed;
      signal = momentumSignal(typeof feed.candles === 'function' ? feed.candles() : []);
      const now = feed.getPrice();
      if (now && this._samplePrice) signal += ((now - this._samplePrice) / this._samplePrice) * 0.5;
    } catch (e) { signal = 0; }
    if (!signal || !isFinite(signal)) return this.rng() < 0.5 ? 'up' : 'down';
    const withTrend = signal > 0 ? 'up' : 'down';
    const against = signal > 0 ? 'down' : 'up';
    return this.rng() < this.follow ? withTrend : against;
  }

  _act() {
    if (this.stopped || this.match.phase !== 'playing') return;
    const me = this._me();
    if (!me || me.open) return;
    // Same feed gate as a human: never enter on a stale price. Wait and
    // look again instead of forcing a trade.
    let fresh = false;
    try { fresh = !!this.match.feed.isFresh() && this.match.feed.getPrice() != null; } catch (e) { fresh = false; }
    if (!fresh) return this._retry();
    const r = this.match.enter(this.botId, this.decide());
    if (!r.ok) this._retry();
    // On success the next cycle is armed by notify() when the trade
    // settles; nothing to do while it is open.
  }
}

module.exports = {
  TradeBot, TRADE_BOT_NAME, TRADE_BOT_DIFFICULTIES, DEFAULT_DIFFICULTY,
  normalizeDifficulty, momentumSignal,
};
