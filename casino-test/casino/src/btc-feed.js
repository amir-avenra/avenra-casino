// Real BTC price feed for Trading Race — server-side, resilient, and it
// NEVER fabricates a price: getPrice() returns null once the last real tick
// is older than staleMs, and the game pauses entries / voids trades instead
// of settling on an invented number (see src/trade.js fairness notes).
//
// Sources (Binance public market data, no API key):
//   * Primary: WebSocket aggTrade stream — every trade, sub-second.
//   * History: REST 1m klines at start (chart background) plus 1s klines
//     aggregated into 5s candles (so the client's 5s/15s chart views have
//     real history instead of sparse seeded dashes), retried until they
//     land, then live ticks extend both candle series.
//   * Fallback: while the WS price is stale, REST ticker/price is polled
//     once a second so a WS outage doesn't kill the game.
// Hosts mirror the exchange project: stream.binance.com / api.binance.com
// first, the *.binance.vision data hosts as fallback (they stay reachable
// from regions where the main hosts are geo-blocked).
//
// The feed must never crash the casino: every network path is guarded,
// start() never throws, timers are unref'd, and if the 'ws' client class or
// fetch is unavailable it simply runs on whichever source remains.
const WS_HOSTS = ['wss://stream.binance.com:9443', 'wss://data-stream.binance.vision'];
const REST_BASES = ['https://api.binance.com', 'https://data-api.binance.vision'];
const WS_WATCHDOG_MS = 10000;   // no WS message for this long = dead socket
const HISTORY_RETRY_MS = 30000; // re-try klines until history lands
const FETCH_TIMEOUT_MS = 5000;

function defaultWebSocketImpl() {
  try {
    const ws = require('ws');
    // Some environments (tests) stub 'ws' with only a WebSocketServer —
    // then there is no client constructor and we run REST-only.
    return ws && typeof ws.WebSocket === 'function' ? ws.WebSocket : null;
  } catch (e) { return null; }
}
function defaultFetchImpl() {
  return typeof fetch === 'function' ? fetch : null;
}
const unref = (t) => { if (t && typeof t.unref === 'function') t.unref(); return t; };

class BtcFeed {
  // opts: { symbol, staleMs, candleMs, maxCandles, onTick,
  //         fetchImpl, WebSocketImpl, pollMs, watchdogMs, historyRetryMs }
  // fetchImpl / WebSocketImpl are injectable for tests; pass null to disable
  // a source entirely.
  constructor(opts = {}) {
    this.symbol = opts.symbol || 'BTCUSDT';
    this.staleMs = opts.staleMs || 3000;
    this.candleMs = opts.candleMs || 60000;
    this.maxCandles = opts.maxCandles || 1000; // ~16h of 1m: client aggregates 10m/30m/1h
    this.onTick = opts.onTick || null;
    this.fetchImpl = 'fetchImpl' in opts ? opts.fetchImpl : defaultFetchImpl();
    this.WebSocketImpl = 'WebSocketImpl' in opts ? opts.WebSocketImpl : defaultWebSocketImpl();
    this.pollMs = opts.pollMs || 1000;
    this.watchdogMs = opts.watchdogMs || WS_WATCHDOG_MS;
    this.historyRetryMs = opts.historyRetryMs || HISTORY_RETRY_MS;

    this.price = null;        // last real tick price
    this._priceTs = 0;        // when that tick ARRIVED (freshness clock)
    this._candles = [];       // 1m [{ t, o, h, l, c }] ascending, t = bucket start
    this._candles5 = [];      // 5s candles, same shape (client 5s/15s views)
    this.maxCandles5 = opts.maxCandles5 || 240; // 20 minutes of 5s buckets
    this.started = false;
    this._ws = null;
    this._wsHostIdx = 0;
    this._wsBackoffMs = 1000;
    this._wsLastMsgAt = 0;
    this._reconnectTimer = null;
    this._pollTimer = null;
    this._polling = false;
    this._historyLoaded = false;
    this._history5Loaded = false;
    this._historyLoading = false;
    this._lastHistoryTryAt = 0;
    this._restBaseIdx = 0; // last REST host that answered (geo-blocked hosts are slow to fail)
  }

  // ---- public read API ----
  isFresh() { return this.price != null && Date.now() - this._priceTs < this.staleMs; }
  getPrice() { return this.isFresh() ? this.price : null; }
  priceTs() { return this._priceTs; }
  candles() { return this._candles.map((c) => Object.assign({}, c)); }
  candles5() { return this._candles5.map((c) => Object.assign({}, c)); }
  snapshot() {
    return { price: this.getPrice(), ts: this._priceTs, fresh: this.isFresh(), candles: this.candles(), candles5: this.candles5() };
  }

  start() {
    if (this.started) return;
    this.started = true;
    try {
      this._loadHistory();
      this._connectWs();
      if (!this._polling) this._pollTicker(); // first price now, not after 1 s
      // One 1 s housekeeping loop: REST ticker fallback while stale,
      // klines retry until history lands, WS watchdog.
      this._pollTimer = unref(setInterval(() => {
        try { this._housekeep(); } catch (e) { /* feed must never crash the casino */ }
      }, this.pollMs));
    } catch (e) { /* start() never throws */ }
  }

  stop() {
    this.started = false;
    if (this._pollTimer) { clearInterval(this._pollTimer); this._pollTimer = null; }
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    const ws = this._ws;
    this._ws = null;
    if (ws) {
      try { if (typeof ws.terminate === 'function') ws.terminate(); else if (typeof ws.close === 'function') ws.close(); } catch (e) {}
    }
  }

  _housekeep() {
    const now = Date.now();
    // Watchdog: a socket that has said nothing for watchdogMs is dead even
    // if TCP hasn't noticed — kill it, the close handler reconnects.
    if (this._ws && this._wsLastMsgAt && now - this._wsLastMsgAt > this.watchdogMs) {
      const ws = this._ws;
      try { if (typeof ws.terminate === 'function') ws.terminate(); else if (typeof ws.close === 'function') ws.close(); } catch (e) {}
      if (this._ws === ws) this._onWsDown(ws); // terminate may not emit close on fakes
    }
    if ((!this._historyLoaded || !this._history5Loaded) && !this._historyLoading && now - this._lastHistoryTryAt >= this.historyRetryMs) {
      this._loadHistory();
    }
    // REST ticker fallback while the price is ageing (WS healthy = ticks
    // keep the age near zero, so no REST traffic at all). Polling before
    // the price goes fully stale keeps REST-only mode continuously fresh
    // instead of flickering at the stale boundary.
    if (now - this._priceTs > this.pollMs && !this._polling) this._pollTicker();
  }

  // ---- ticks & candles ----
  // One real trade tick. Public-ish so tests can drive candle building
  // without a network. Freshness uses arrival time; the candle bucket uses
  // the trade time when given.
  _onTrade(price, ts) {
    const p = typeof price === 'number' ? price : parseFloat(price);
    if (!isFinite(p) || p <= 0) return;
    const now = Date.now();
    const tradeTs = typeof ts === 'number' && isFinite(ts) && ts > 0 ? ts : now;
    this.price = p;
    this._priceTs = now;
    this._bucket(this._candles, this.candleMs, this.maxCandles, p, tradeTs);
    this._bucket(this._candles5, 5000, this.maxCandles5, p, tradeTs);
    if (this.onTick) { try { this.onTick(p, now); } catch (e) {} }
  }

  _bucket(list, ms, max, p, tradeTs) {
    const bucket = Math.floor(tradeTs / ms) * ms;
    const last = list[list.length - 1];
    if (last && last.t === bucket) {
      if (p > last.h) last.h = p;
      if (p < last.l) last.l = p;
      last.c = p;
    } else if (!last || bucket > last.t) {
      list.push({ t: bucket, o: p, h: p, l: p, c: p });
      if (list.length > max) list.splice(0, list.length - max);
    } else {
      // Late tick for an older bucket: widen its range, don't rewrite close.
      const old = list.find((c) => c.t === bucket);
      if (old) { if (p > old.h) old.h = p; if (p < old.l) old.l = p; }
    }
  }

  // ---- REST ----
  async _fetchJson(path) {
    if (typeof this.fetchImpl !== 'function') return null;
    // Last host that answered goes first: a geo-blocked main host can take
    // seconds to refuse, and the ticker fallback polls every second.
    const order = REST_BASES.map((_, i) => (this._restBaseIdx + i) % REST_BASES.length);
    for (const idx of order) {
      try {
        const init = {};
        if (typeof AbortController === 'function') {
          const ctl = new AbortController();
          init.signal = ctl.signal;
          unref(setTimeout(() => { try { ctl.abort(); } catch (e) {} }, FETCH_TIMEOUT_MS));
        }
        const res = await this.fetchImpl(REST_BASES[idx] + path, init);
        if (!res || res.ok === false) continue;
        const data = await res.json();
        this._restBaseIdx = idx;
        return data;
      } catch (e) { /* try the next host; a dead feed is a state, not a crash */ }
    }
    return null;
  }

  async _loadHistory() {
    if (this._historyLoading || (this._historyLoaded && this._history5Loaded)) return;
    this._historyLoading = true;
    this._lastHistoryTryAt = Date.now();
    try {
      if (!this._historyLoaded) {
        const interval = this.candleMs === 60000 ? '1m' : Math.max(1, Math.round(this.candleMs / 60000)) + 'm';
        const data = await this._fetchJson(
          '/api/v3/klines?symbol=' + this.symbol + '&interval=' + interval + '&limit=1000');
        if (Array.isArray(data) && data.length) {
          this._mergeHistory(data);
          this._historyLoaded = true;
        }
      }
      if (!this._history5Loaded) {
        // 1s klines (1000 ≈ 16.6 min) aggregated into real 5s candles.
        const data5 = await this._fetchJson(
          '/api/v3/klines?symbol=' + this.symbol + '&interval=1s&limit=1000');
        if (Array.isArray(data5) && data5.length) {
          this._mergeHistory5(data5);
          this._history5Loaded = true;
        }
      }
    } catch (e) { /* retried by housekeeping */ }
    this._historyLoading = false;
  }

  // REST klines: [openTime, open, high, low, close, ...]. Live candles win
  // for the current bucket's close; REST supplies the true open/range.
  _mergeHistory(rows) {
    this._candles = this._mergeCandles(this._candles, this._parseKlines(rows), this.maxCandles);
  }
  // 1s klines aggregated into 5s buckets (open = first, close = last).
  _mergeHistory5(rows) {
    const agg = new Map();
    for (const k of this._parseKlines(rows).sort((a, b) => a.t - b.t)) {
      const t = Math.floor(k.t / 5000) * 5000;
      const cur = agg.get(t);
      if (!cur) agg.set(t, { t, o: k.o, h: k.h, l: k.l, c: k.c });
      else { cur.h = Math.max(cur.h, k.h); cur.l = Math.min(cur.l, k.l); cur.c = k.c; }
    }
    this._candles5 = this._mergeCandles(this._candles5, Array.from(agg.values()), this.maxCandles5);
  }
  _parseKlines(rows) {
    const out = [];
    for (const r of rows) {
      if (!Array.isArray(r)) continue;
      const t = Number(r[0]), o = parseFloat(r[1]), h = parseFloat(r[2]),
        l = parseFloat(r[3]), c = parseFloat(r[4]);
      if (!isFinite(t) || !(o > 0) || !(h > 0) || !(l > 0) || !(c > 0)) continue;
      out.push({ t, o, h, l, c });
    }
    return out;
  }
  _mergeCandles(list, incoming, max) {
    const byT = new Map(list.map((c) => [c.t, c]));
    for (const k of incoming) {
      const live = byT.get(k.t);
      if (live) {
        live.o = k.o;
        live.h = Math.max(k.h, live.h);
        live.l = Math.min(k.l, live.l);
        // live.c is newer than the REST close — keep it.
      } else {
        byT.set(k.t, { t: k.t, o: k.o, h: k.h, l: k.l, c: k.c });
      }
    }
    const out = Array.from(byT.values()).sort((a, b) => a.t - b.t);
    if (out.length > max) out.splice(0, out.length - max);
    return out;
  }

  async _pollTicker() {
    this._polling = true;
    try {
      const data = await this._fetchJson('/api/v3/ticker/price?symbol=' + this.symbol);
      if (data && data.price != null) this._onTrade(parseFloat(data.price), Date.now());
    } catch (e) { /* next housekeep tick retries */ }
    this._polling = false;
  }

  // ---- WebSocket ----
  _connectWs() {
    if (!this.started || this._ws) return;
    if (typeof this.WebSocketImpl !== 'function') return; // REST-only mode
    const host = WS_HOSTS[this._wsHostIdx % WS_HOSTS.length];
    const url = host + '/ws/' + this.symbol.toLowerCase() + '@aggTrade';
    let ws;
    try { ws = new this.WebSocketImpl(url); } catch (e) { return this._scheduleReconnect(); }
    this._ws = ws;
    this._wsLastMsgAt = Date.now();
    const on = (ev, fn) => { try { if (typeof ws.on === 'function') ws.on(ev, fn); } catch (e) {} };
    on('open', () => { this._wsLastMsgAt = Date.now(); this._wsBackoffMs = 1000; });
    on('message', (data) => {
      this._wsLastMsgAt = Date.now();
      this._wsBackoffMs = 1000;
      try {
        const d = JSON.parse(typeof data === 'string' ? data : data.toString());
        if (d && d.p != null) this._onTrade(parseFloat(d.p), Number(d.T) || Date.now());
      } catch (e) { /* ignore malformed frames */ }
    });
    on('pong', () => { this._wsLastMsgAt = Date.now(); });
    on('error', () => { /* close follows; an unhandled 'error' would crash */ });
    on('close', () => this._onWsDown(ws));
  }

  _onWsDown(ws) {
    if (this._ws !== ws) return; // stale socket from an earlier attempt
    this._ws = null;
    this._wsHostIdx += 1;        // alternate main / vision host each retry
    this._scheduleReconnect();
  }

  _scheduleReconnect() {
    if (!this.started || this._reconnectTimer) return;
    const delay = this._wsBackoffMs;
    this._wsBackoffMs = Math.min(15000, this._wsBackoffMs * 2);
    this._reconnectTimer = unref(setTimeout(() => {
      this._reconnectTimer = null;
      try { this._connectWs(); } catch (e) {}
    }, delay));
  }
}

module.exports = { BtcFeed };
