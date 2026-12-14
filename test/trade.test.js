// Trading Race — Binary Options: server-authoritative entry/expiry prices,
// points race, hidden opponent direction, disconnect clock, feed-outage
// fairness, friend rooms, and the BTC feed's candle/staleness logic.
// No real network: the feed is mocked / injected everywhere.
const assert = require('assert');
const { EventEmitter } = require('events');
const {
  TradeMatch, TRADE_STAKES, TRADE_TARGET_POINTS, TRADE_EXPIRY_MS,
  TRADE_CANDLE_MS, TRADE_DISCONNECT_MS, TRADE_FEED_WAIT_MS,
} = require('../src/trade');
const { TradeRooms, CODE_LEN } = require('../src/trade-rooms');
const { TradeBot, TRADE_BOT_NAME, normalizeDifficulty, momentumSignal } = require('../src/trade-bot');
const { BtcFeed } = require('../src/btc-feed');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function mockFeed(price = 100) {
  return {
    price, fresh: true,
    getPrice() { return this.fresh ? this.price : null; },
    isFresh() { return this.fresh; },
  };
}
function mk(feed, opts) {
  const m = new TradeMatch(25, Object.assign(
    { feed, expiryMs: 60, disconnectMs: 80, feedWaitMs: 150 }, opts || {}));
  m.addPlayer('A', 'الف'); m.addPlayer('B', 'ب');
  m.onState = () => {};
  return m;
}

(async () => {
  // 0. Constants (approved defaults).
  assert.deepStrictEqual(TRADE_STAKES, [10, 25, 50]);
  assert.strictEqual(TRADE_TARGET_POINTS, 3);
  assert.strictEqual(TRADE_EXPIRY_MS, 60000);
  assert.strictEqual(TRADE_CANDLE_MS, 60000);
  assert.strictEqual(TRADE_DISCONNECT_MS, 120000);
  assert.strictEqual(TRADE_FEED_WAIT_MS, 30000);

  // 1. Entry validation: phase, stranger, bad direction, stale feed,
  //    one open trade per player.
  {
    const feed = mockFeed(100);
    const m = mk(feed);
    assert.strictEqual(m.enter('A', 'up').ok, false, 'not started yet');
    assert.strictEqual(m.start().ok, true);
    assert.strictEqual(m.phase, 'playing'); assert(m.startedAt > 0);
    assert.strictEqual(m.enter('X', 'up').ok, false, 'stranger');
    assert.strictEqual(m.enter('A', 'sideways').ok, false, 'bad direction');
    feed.fresh = false;
    const stale = m.enter('A', 'up');
    assert.strictEqual(stale.ok, false, 'stale feed pauses entries');
    assert(/قطع/.test(stale.error));
    feed.fresh = true;
    assert.strictEqual(m.enter('A', 'up').ok, true);
    assert.strictEqual(m.players[0].open.entryPrice, 100, 'entry = server feed price');
    assert.strictEqual(m.players[0].open.expiresAt - m.players[0].open.enteredAt, 60);
    assert.strictEqual(m.enter('A', 'down').ok, false, 'one open trade per player');
    assert.strictEqual(m.enter('B', 'down').ok, true, 'opponent trades independently');
    feed.price = 101;
    await sleep(110);
    assert.strictEqual(m.players[0].points, 1, 'up + price rose = point');
    assert.strictEqual(m.players[0].last.result, 'win');
    assert.strictEqual(m.players[0].last.exitPrice, 101);
    assert.strictEqual(m.players[1].points, 0, 'down + price rose = no point');
    assert.strictEqual(m.players[1].last.result, 'lose');
    assert.strictEqual(m.players[0].open, null, 'open cleared after settle');
    m.resign('B');
  }

  // 2. Win going down, and exact-equal price = void (no point, re-enter).
  {
    const feed = mockFeed(200);
    const m = mk(feed); m.start();
    m.enter('A', 'down');
    feed.price = 199;
    await sleep(110);
    assert.strictEqual(m.players[0].points, 1, 'down + price fell = point');
    assert.strictEqual(m.players[0].last.result, 'win');
    m.enter('A', 'up');               // entry 199, price stays 199
    await sleep(110);
    assert.strictEqual(m.players[0].last.result, 'void', 'exactly equal = void');
    assert.strictEqual(m.players[0].points, 1, 'void gives no point');
    assert.strictEqual(m.enter('A', 'up').ok, true, 'can re-enter after void');
    assert.strictEqual(m.players[0].history.length, 2);
    m.resign('A');
    assert.strictEqual(m.winner, 1); assert.strictEqual(m.result.how, 'resign');
  }

  // 3. Race to 3: finishes immediately, winner + pot, onEnd exactly once.
  {
    const feed = mockFeed(100);
    const m = mk(feed);
    let ends = 0; m.onEnd = () => { ends++; };
    m.start();
    for (let i = 0; i < 3; i++) {
      feed.price = 100 + i;
      assert.strictEqual(m.enter('A', 'up').ok, true);
      feed.price = 101 + i;
      await sleep(110);
    }
    assert.strictEqual(m.phase, 'finished');
    assert.strictEqual(m.winner, 0);
    assert.strictEqual(m.result.how, 'points');
    assert.strictEqual(m.pot, 50, 'winner takes 2x stake, no house cut');
    assert.strictEqual(ends, 1, 'onEnd once');
    assert.strictEqual(m.enter('B', 'up').ok, false, 'no entries after finish');
    m.resign('B'); m.finish(1, 'points');
    assert.strictEqual(ends, 1, 'finish is idempotent');
    assert.strictEqual(m.winner, 0, 'winner cannot change after finish');
  }

  // 4. Opponent's open direction/entry price never leak via stateFor.
  {
    const feed = mockFeed(100);
    const m = mk(feed); m.start();
    m.enter('A', 'up');
    const forB = m.stateFor('B');
    assert.strictEqual(forB.game, 'trade'); assert.strictEqual(forB.mode, 'binary');
    assert.strictEqual(forB.myIdx, 1); assert.strictEqual(forB.target, 3);
    assert.strictEqual(forB.price, 100); assert.strictEqual(forB.feedFresh, true);
    assert(forB.players[0].open, 'opponent open trade timing is visible');
    assert.strictEqual(forB.players[0].open.dir, undefined, 'opponent dir hidden');
    assert.strictEqual(forB.players[0].open.entryPrice, undefined, 'opponent entry hidden');
    assert(forB.players[0].open.expiresAt > 0);
    const forA = m.stateFor('A');
    assert.strictEqual(forA.players[0].open.dir, 'up', 'own open trade in full');
    assert.strictEqual(forA.players[0].open.entryPrice, 100);
    const forStranger = m.stateFor('X');
    assert.strictEqual(forStranger.myIdx, -1);
    assert.strictEqual(forStranger.players[0].open.dir, undefined, 'stranger sees no dir either');
    m.resign('A');
  }

  // 5. Disconnect clock: reconnect cancels, staying gone forfeits ('left').
  {
    const feed = mockFeed(100);
    const m = mk(feed); m.start();
    m.playerDisconnected('A');
    assert.strictEqual(m.players[0].connected, false);
    await sleep(40);
    m.playerReconnected('A');
    assert.strictEqual(m.players[0].connected, true);
    await sleep(120);
    assert.strictEqual(m.phase, 'playing', 'reconnect cancelled the forfeit');
    m.playerDisconnected('A');
    await sleep(140);
    assert.strictEqual(m.phase, 'finished');
    assert.strictEqual(m.winner, 1, 'the player who stayed wins');
    assert.strictEqual(m.result.how, 'left');
  }
  {
    // Both gone: each has their own clock, the first deadline decides.
    const feed = mockFeed(100);
    const m = mk(feed); m.start();
    m.playerDisconnected('A');
    await sleep(40);
    m.playerDisconnected('B');
    await sleep(90);
    assert.strictEqual(m.phase, 'finished');
    assert.strictEqual(m.winner, 1, "A's earlier deadline expired first");
    assert.strictEqual(m.result.how, 'left');
  }

  // 6. Feed stale at expiry: resolution waits, then settles on the fresh
  //    price once the feed returns (never on a fabricated one).
  {
    const feed = mockFeed(100);
    const m = mk(feed, { feedWaitMs: 400 }); m.start();
    m.enter('A', 'up');
    await sleep(30);
    feed.fresh = false;               // feed dies before expiry
    await sleep(90);                  // past the 60 ms expiry
    assert(m.players[0].open, 'trade still open, waiting for the feed');
    assert.strictEqual(m.players[0].points, 0);
    feed.price = 105; feed.fresh = true; // feed returns, price is up
    await sleep(450);                 // next 500 ms-capped retry settles it
    assert.strictEqual(m.players[0].open, null);
    assert.strictEqual(m.players[0].last.result, 'win');
    assert.strictEqual(m.players[0].last.exitPrice, 105);
    assert.strictEqual(m.players[0].points, 1);
    m.resign('B');
  }

  // 7. Feed never returns: trade voids as 'void-feed' after feedWaitMs,
  //    no point either way, player can enter again once feed is back.
  {
    const feed = mockFeed(100);
    const m = mk(feed, { feedWaitMs: 120 }); m.start();
    m.enter('A', 'up');
    await sleep(30);
    feed.fresh = false;
    await sleep(320);                 // expiry + full feed wait
    assert.strictEqual(m.players[0].open, null);
    assert.strictEqual(m.players[0].last.result, 'void-feed');
    assert.strictEqual(m.players[0].last.exitPrice, null, 'no invented exit price');
    assert.strictEqual(m.players[0].points, 0, 'void-feed gives no point');
    assert.strictEqual(m.phase, 'playing', 'match continues');
    feed.fresh = true;
    assert.strictEqual(m.enter('A', 'down').ok, true, 're-enter after void-feed');
    m.resign('A');
  }

  // 8. Friend rooms: create / open (doesn't consume) / expire / rate-limit.
  {
    const r = new TradeRooms({ ttl: 1000 });
    const a = r.create('H', 'میزبان', 25, 0);
    assert(a.ok); assert.strictEqual(a.room.code.length, CODE_LEN);
    assert(/^[A-HJ-NP-Z2-9]+$/.test(a.room.code));
    assert.strictEqual(a.room.stake, 25);
    assert.strictEqual(a.room.cube, undefined, 'trade rooms have no cube');
    assert.strictEqual(r.create('H', 'میزبان', 25, 0).ok, false, 'one room per host');
    assert.strictEqual(r.open(a.room.code, 'H', 10).ok, false, 'host cannot join own room');
    const ok = r.open(' ' + a.room.code.toLowerCase().slice(0, 3) + '-' + a.room.code.slice(3) + ' ', 'G', 10);
    assert(ok.ok, 'lowercase / spaced / dashed code still works');
    assert(r.open(a.room.code, 'G', 20).ok, 'open() does not consume the room');
    r.remove(a.room.code);
    assert.strictEqual(r.open(a.room.code, 'G', 30).ok, false, 'gone once removed');
    assert.strictEqual(r.roomOf('H'), null);

    const b = r.create('H2', 'x', 10, 0);
    assert.strictEqual(r.open(b.room.code, 'G', 1500).ok, false, 'expired');
    assert.deepStrictEqual(r.sweep(1500).map((x) => x.code), [b.room.code]);
    assert.strictEqual(r.roomOf('H2'), null);

    const c = r.create('H3', 'x', 50, 0);
    assert.strictEqual(r.cancel('H3').code, c.room.code);
    assert.strictEqual(r.cancel('H3'), null);

    const d = r.create('H4', 'x', 25, 0);
    for (let i = 0; i < 6; i++) assert.strictEqual(r.open('ZZZZZ' + i, 'EVIL', 5).ok, false);
    const blocked = r.open(d.room.code, 'EVIL', 6);
    assert.strictEqual(blocked.ok, false, 'rate-limited after 6 wrong codes');
    assert(/صبر/.test(blocked.error));
    assert(r.open(d.room.code, 'OTHER', 6).ok, 'other users unaffected');
  }

  // 9. BtcFeed candle building via _onTrade (no network, no start()).
  {
    const f = new BtcFeed({ fetchImpl: null, WebSocketImpl: null });
    const base = Math.floor(Date.now() / 60000) * 60000;
    f._onTrade(100, base + 1000);
    f._onTrade(110, base + 2000);
    f._onTrade(90, base + 3000);
    f._onTrade(105, base + 4000);
    f._onTrade(106, base + 61000);    // next minute
    const cs = f.candles();
    assert.strictEqual(cs.length, 2);
    assert.deepStrictEqual(cs[0], { t: base, o: 100, h: 110, l: 90, c: 105 });
    assert.deepStrictEqual(cs[1], { t: base + 60000, o: 106, h: 106, l: 106, c: 106 });
    assert.strictEqual(f.getPrice(), 106);
    assert.strictEqual(f.isFresh(), true);
    assert.strictEqual(f.snapshot().candles.length, 2);
    f._onTrade('garbage'); f._onTrade(-5); f._onTrade(NaN);
    assert.strictEqual(f.getPrice(), 106, 'invalid ticks ignored');
  }

  // 10. BtcFeed staleness: price goes null, never fabricated.
  {
    const f = new BtcFeed({ staleMs: 40, fetchImpl: null, WebSocketImpl: null });
    assert.strictEqual(f.getPrice(), null, 'no tick yet = no price');
    f._onTrade(100);
    assert.strictEqual(f.getPrice(), 100);
    await sleep(70);
    assert.strictEqual(f.getPrice(), null, 'stale price is null, not the old value');
    assert.strictEqual(f.isFresh(), false);
    assert.strictEqual(f.snapshot().price, null);
  }

  // 11. BtcFeed start() survives a broken environment: no WS client class
  //     (ws stubbed with only WebSocketServer) and fetch that throws.
  {
    const f = new BtcFeed({
      WebSocketImpl: undefined,
      fetchImpl: () => { throw new Error('offline'); },
      pollMs: 20, historyRetryMs: 30,
    });
    f.start();                        // must not throw
    await sleep(90);                  // housekeeping runs, all failures caught
    assert.strictEqual(f.getPrice(), null);
    f.stop();
  }

  // 12. BtcFeed with fakes: REST history merge + WS aggTrade ticks.
  {
    const base = Math.floor(Date.now() / 60000) * 60000;
    const fetchImpl = async (url) => {
      if (url.includes('/klines')) {
        return { ok: true, json: async () => [
          [base - 120000, '90', '95', '88', '92', '1'],
          [base - 60000, '92', '99', '91', '98', '1'],
          [base, '98', '101', '97', '100', '1'],
        ] };
      }
      return { ok: true, json: async () => ({ symbol: 'BTCUSDT', price: '100.5' }) };
    };
    class FakeWs extends EventEmitter {
      constructor(url) { super(); this.url = url; FakeWs.last = this; }
      close() { this.emit('close'); }
      terminate() { this.emit('close'); }
    }
    const ticks = [];
    const f = new BtcFeed({ fetchImpl, WebSocketImpl: FakeWs, onTick: (p) => ticks.push(p) });
    f.start();
    await sleep(40);
    assert(FakeWs.last.url.includes('btcusdt@aggTrade'), 'aggTrade stream URL');
    assert.strictEqual(f.candles().length, 3, 'history loaded');
    assert.deepStrictEqual(f.candles()[0], { t: base - 120000, o: 90, h: 95, l: 88, c: 92 });
    FakeWs.last.emit('open');
    FakeWs.last.emit('message', JSON.stringify({ p: '102.25', T: base + 5000 }));
    assert.strictEqual(f.getPrice(), 102.25, 'WS tick is the live price');
    const cur = f.candles()[f.candles().length - 1];
    assert.strictEqual(cur.t, base);
    assert.strictEqual(cur.o, 98, 'REST open kept for current candle');
    assert.strictEqual(cur.h, 102.25, 'live tick widened the range');
    assert.strictEqual(cur.c, 102.25, 'live close wins over REST close');
    assert(ticks.includes(102.25), 'onTick fired');
    FakeWs.last.emit('message', 'not json');   // malformed frame ignored
    assert.strictEqual(f.getPrice(), 102.25);
    f.stop();
  }

  // 13. BtcFeed REST-only mode: ticker polling keeps the price fresh
  //     when there is no WebSocket client at all.
  {
    let tickerCalls = 0;
    const fetchImpl = async (url) => {
      if (url.includes('/klines')) return { ok: true, json: async () => [] };
      tickerCalls++;
      return { ok: true, json: async () => ({ symbol: 'BTCUSDT', price: '555' }) };
    };
    const f = new BtcFeed({ fetchImpl, WebSocketImpl: null, pollMs: 20, staleMs: 45 });
    f.start();
    await sleep(120);
    assert(tickerCalls >= 1, 'ticker polled while stale');
    assert.strictEqual(f.getPrice(), 555);
    assert.strictEqual(f.isFresh(), true);
    f.stop();
  }


  // 14. Bot: decide() follows past momentum by difficulty probability,
  //     never anything else; flat/no history = coin flip.
  {
    const rising = [];
    for (let i = 0; i < 12; i++) rising.push({ t: i * 60000, o: 100 + i, h: 101 + i, l: 99 + i, c: 100 + i });
    assert(momentumSignal(rising) > 0, 'rising closes = positive momentum');
    assert(momentumSignal(rising.slice().reverse()) < 0, 'falling closes = negative');
    assert.strictEqual(momentumSignal([]), 0);
    assert.strictEqual(normalizeDifficulty('nope'), 'medium');
    assert.strictEqual(normalizeDifficulty('hard'), 'hard');
    const feed = mockFeed(111); feed.candles = () => rising;
    const m = mk(feed);
    const follow = new TradeBot(m, 'BOT', { difficulty: 'hard', rng: () => 0 });
    assert.strictEqual(follow.decide(), 'up', 'rng under follow prob = with trend');
    const fade = new TradeBot(m, 'BOT', { difficulty: 'easy', rng: () => 0.99 });
    assert.strictEqual(fade.decide(), 'down', 'rng over follow prob = against trend');
    const flat = mockFeed(100); flat.candles = () => [];
    const coin = new TradeBot(mk(flat), 'BOT', { rng: () => 0.1 });
    assert.strictEqual(coin.decide(), 'up', 'no signal = coin flip');
    m.clearTimers();
  }

  // 15. Bot match: bot enters on its own after thinking, direction hidden
  //     from the human, resolves by the same 60s rules, then re-enters.
  {
    const feed = mockFeed(100);
    feed.candles = () => { const a = []; for (let i = 0; i < 12; i++) a.push({ t: i, o: 90 + i, h: 91 + i, l: 89 + i, c: 90 + i }); return a; };
    const m = new TradeMatch(25, { feed, expiryMs: 80, disconnectMs: 5000, feedWaitMs: 150, vsBot: true, difficulty: 'hard' });
    m.addPlayer('H', 'انسان', false);
    m.addPlayer('BOT', TRADE_BOT_NAME, true);
    const bot = new TradeBot(m, 'BOT', { difficulty: 'hard', rng: () => 0, thinkRange: [5, 10], skipProb: 0 });
    m.onState = () => bot.notify();
    m.onEnd = () => bot.stop();
    m.start(); bot.start();
    await sleep(40);
    const bp = m.players[1];
    assert(bp.open, 'bot entered a trade by itself');
    assert.strictEqual(bp.open.entryPrice, 100, 'bot entry = server feed price');
    const forH = m.stateFor('H');
    assert.strictEqual(forH.vsBot, true); assert.strictEqual(forH.difficulty, 'hard');
    assert.strictEqual(forH.players[1].isBot, true);
    assert.strictEqual(forH.players[1].open.dir, undefined, 'bot direction hidden from human');
    assert.strictEqual(forH.players[1].open.entryPrice, undefined, 'bot entry price hidden');
    assert(forH.players[1].open.expiresAt > 0, 'human sees bot countdown timing only');
    feed.price = 101; // bot followed rising momentum = up
    await sleep(75);
    assert.strictEqual(bp.points, 1, 'bot scored by the same rules');
    assert.strictEqual(bp.last.result, 'win');
    await sleep(35);
    assert(bp.open, 'bot re-entered after settling');
    m.resign('H');
    assert.strictEqual(m.phase, 'finished'); assert.strictEqual(m.winner, 1);
    await sleep(60);
    assert.strictEqual(bp.open, null, 'bot stops at match end');
  }

  // 16. Race to 3 vs bot + free practice stake 0.
  {
    const feed = mockFeed(100);
    feed.candles = () => { const a = []; for (let i = 0; i < 12; i++) a.push({ t: i, o: 90 + i, h: 91 + i, l: 89 + i, c: 90 + i }); return a; };
    const m = new TradeMatch(0, { feed, expiryMs: 50, disconnectMs: 5000, feedWaitMs: 150, priv: true, vsBot: true, difficulty: 'medium' });
    assert.strictEqual(m.pot, 0, 'practice pot is zero');
    m.addPlayer('H', 'انسان', false);
    m.addPlayer('BOT', TRADE_BOT_NAME, true);
    const bot = new TradeBot(m, 'BOT', { rng: () => 0, thinkRange: [5, 8], skipProb: 0 });
    let ends = 0;
    m.onState = () => bot.notify();
    m.onEnd = () => { ends++; bot.stop(); };
    m.start(); bot.start();
    // Human plays too, always wrong (down into a rising price); bot always
    // right (up). Both under identical rules; bot must reach 3 first.
    for (let i = 0; i < 40 && m.phase === 'playing'; i++) {
      if (!m.players[0].open) m.enter('H', 'down');
      await sleep(30);
      feed.price += 1;
    }
    assert.strictEqual(m.phase, 'finished', 'race vs bot finished');
    assert.strictEqual(m.players[1].points, 3, 'bot reached 3 points');
    assert.strictEqual(m.winner, 1);
    assert.strictEqual(m.result.how, 'points');
    assert.strictEqual(ends, 1, 'onEnd once');
  }

  // 17. Bot never enters on a stale feed; enters once it recovers.
  {
    const feed = mockFeed(100); feed.fresh = false; feed.candles = () => [];
    const m = new TradeMatch(10, { feed, expiryMs: 50, disconnectMs: 5000, feedWaitMs: 100, vsBot: true });
    m.addPlayer('H', 'انسان', false);
    m.addPlayer('BOT', TRADE_BOT_NAME, true);
    const bot = new TradeBot(m, 'BOT', { rng: () => 0, thinkRange: [5, 8], skipProb: 0, retryMs: 10 });
    m.onState = () => bot.notify();
    m.onEnd = () => bot.stop();
    m.start(); bot.start();
    await sleep(70);
    assert.strictEqual(m.players[1].open, null, 'no bot entry while feed stale');
    feed.fresh = true;
    await sleep(70);
    assert(m.players[1].open, 'bot enters after feed recovers');
    bot.stop(); m.resign('H');
  }

  console.log('trade.test.js: all tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
