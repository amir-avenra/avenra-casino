// Trading Race — Normal Trading: $100 -> $110 race (2h cap, $1/$3/$5 stakes), leverage PnL math,
// liquidation, TP/SL, time cap, hidden opponent position, bot match.
const assert = require('assert');
const {
  TradeNormalMatch, TradeNormalBot,
  NORMAL_START_BALANCE, NORMAL_TARGET_BALANCE, NORMAL_MAX_LEVERAGE, NORMAL_TIME_CAP_MS, NORMAL_STAKES,
} = require('../src/trade-normal');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function mockFeed(price = 100) {
  return {
    price, fresh: true,
    getPrice() { return this.fresh ? this.price : null; },
    isFresh() { return this.fresh; },
    candles() { const a = []; for (let i = 0; i < 12; i++) a.push({ t: i * 60000, o: 90 + i, h: 91 + i, l: 89 + i, c: 90 + i }); return a; },
  };
}
function mk(feed, opts) {
  const m = new TradeNormalMatch(300, Object.assign(
    { feed, tickMs: 10, disconnectMs: 80, timeCapMs: 60000 }, opts || {}));
  m.addPlayer('A', 'الف'); m.addPlayer('B', 'ب');
  m.onState = () => {};
  return m;
}

(async () => {
  assert.strictEqual(NORMAL_START_BALANCE, 100);
  assert.strictEqual(NORMAL_TARGET_BALANCE, 110);
  assert.strictEqual(NORMAL_MAX_LEVERAGE, 100);
  assert.strictEqual(NORMAL_TIME_CAP_MS, 2 * 60 * 60 * 1000);
  assert.deepStrictEqual(NORMAL_STAKES, [100, 300, 500], "normal stakes $1/$3/$5 in cents");

  // 1. Open validation + leverage PnL math + manual close.
  {
    const feed = mockFeed(100);
    const m = mk(feed); m.start();
    assert.strictEqual(m.open('A', { dir: 'long', leverage: 101, margin: 10 }).ok, false, 'leverage cap 100');
    assert.strictEqual(m.open('A', { dir: 'long', leverage: 10, margin: 101 }).ok, false, 'margin > balance');
    assert.strictEqual(m.open('A', { dir: 'long', leverage: 10, margin: 10, tp: 90 }).ok, false, 'bad TP side');
    assert.strictEqual(m.open('A', { dir: 'long', leverage: 10, margin: 10, sl: 110 }).ok, false, 'bad SL side');
    feed.fresh = false;
    assert.strictEqual(m.open('A', { dir: 'long', leverage: 10, margin: 10 }).ok, false, 'stale feed blocks open');
    feed.fresh = true;
    assert.strictEqual(m.open('A', { dir: 'long', leverage: 10, margin: 10 }).ok, true);
    assert.strictEqual(m.open('A', { dir: 'short', leverage: 1, margin: 1 }).ok, false, 'one position');
    feed.price = 110; // +10% * 10x * $10 margin = +$10
    assert.strictEqual(Math.round(m.pnlAt(m.players[0], 110)), 10, 'PnL math');
    assert.strictEqual(m.close('A').ok, true);
    assert.strictEqual(m.players[0].balance, 110, 'balance after close');
    assert.strictEqual(m.players[0].last.reason, 'manual');
    // short profit
    assert.strictEqual(m.open('A', { dir: 'short', leverage: 5, margin: 20 }).ok, true); // entry 110
    feed.price = 99; // -10% short: +20*5*0.10 = +10
    assert.strictEqual(m.close('A').ok, true);
    assert.strictEqual(m.players[0].balance, 120);
    m.resign('B');
  }

  // 2. Target win: equity reaches 110 -> finish, pot.
  {
    const feed = mockFeed(100);
    const m = mk(feed); let ends = 0; m.onEnd = () => { ends++; };
    m.start();
    m.open('A', { dir: 'long', leverage: 100, margin: 100 });
    feed.price = 100.11; // +0.11%*100*100 = +11 -> equity 111
    await sleep(60);
    assert.strictEqual(m.phase, 'finished');
    assert.strictEqual(m.winner, 0);
    assert.strictEqual(m.result.how, 'target');
    assert.strictEqual(m.pot, 600, "pot = 2x $3 stake in cents");
    assert.strictEqual(ends, 1);
  }

  // 3. Liquidation: equity zero -> opponent wins.
  {
    const feed = mockFeed(100);
    const m = mk(feed); m.start();
    m.open('A', { dir: 'long', leverage: 100, margin: 100 });
    const liq = m.liquidationPrice(m.players[0]);
    assert(Math.abs(liq - 99) < 0.01, 'liq price 99 at 100x all-in, got ' + liq);
    feed.price = 98.9;
    await sleep(60);
    assert.strictEqual(m.phase, 'finished');
    assert.strictEqual(m.winner, 1);
    assert.strictEqual(m.result.how, 'liquidation');
    assert.strictEqual(m.players[0].balance, 0);
  }

  // 4. TP and SL auto-close.
  {
    const feed = mockFeed(100);
    const m = mk(feed); m.start();
    m.open('A', { dir: 'long', leverage: 10, margin: 10, tp: 105, sl: 95 });
    feed.price = 105;
    await sleep(60);
    assert.strictEqual(m.players[0].position, null, 'TP closed');
    assert.strictEqual(m.players[0].last.reason, 'tp');
    assert.strictEqual(m.players[0].balance, 105); // +5%*10*10=5
    m.open('A', { dir: 'long', leverage: 10, margin: 10, sl: 100 }); // entry 105
    feed.price = 100;
    await sleep(60);
    assert.strictEqual(m.players[0].last.reason, 'sl');
    assert(m.players[0].balance < 105);
    // update TP/SL
    feed.price = 100;
    m.open('A', { dir: 'short', leverage: 2, margin: 10 });
    assert.strictEqual(m.updateTpsl('A', { tp: 90, sl: 110 }).ok, true);
    assert.strictEqual(m.players[0].position.tp, 90);
    m.resign('A');
  }

  // 5. Time cap: higher equity wins; exact tie = draw (-2).
  {
    const feed = mockFeed(100);
    const m = mk(feed, { timeCapMs: 120 }); m.start();
    m.open('A', { dir: 'long', leverage: 10, margin: 10 });
    feed.price = 102;
    await sleep(220);
    assert.strictEqual(m.phase, 'finished');
    assert.strictEqual(m.winner, 0, 'higher equity at cap wins');
    assert.strictEqual(m.result.how, 'timecap');
  }
  {
    const feed = mockFeed(100);
    const m = mk(feed, { timeCapMs: 100 }); m.start();
    await sleep(200);
    assert.strictEqual(m.winner, -2, 'tie = draw');
    assert.strictEqual(m.result.how, 'timecap-draw');
  }

  // 6. Opponent position hidden; only balance/equity/progress.
  {
    const feed = mockFeed(100);
    const m = mk(feed); m.start();
    m.open('A', { dir: 'long', leverage: 50, margin: 40, tp: 120 });
    const forB = m.stateFor('B');
    assert.strictEqual(forB.mode, 'normal');
    assert.strictEqual(forB.players[0].position, undefined, 'opponent position hidden');
    assert.strictEqual(forB.players[0].history, undefined);
    assert.strictEqual(forB.players[0].balance, 100);
    assert.strictEqual(forB.players[0].equity, 100);
    assert.strictEqual(forB.players[0].progress, 0, "progress 0 at start balance");
    const forA = m.stateFor('A');
    assert.strictEqual(forA.players[0].position.dir, 'long');
    assert.strictEqual(forA.players[0].position.leverage, 50);
    assert(forA.players[0].position.liquidationPrice < 100);
    m.resign('A');
  }

  // 7. Disconnect clock + resign.
  {
    const feed = mockFeed(100);
    const m = mk(feed); m.start();
    m.playerDisconnected('A');
    await sleep(40);
    m.playerReconnected('A');
    await sleep(120);
    assert.strictEqual(m.phase, 'playing', 'reconnect cancels forfeit');
    m.playerDisconnected('A');
    await sleep(140);
    assert.strictEqual(m.winner, 1);
    assert.strictEqual(m.result.how, 'left');
  }

  // 8. Bot match: bot opens a position by itself, hidden from human.
  {
    const feed = mockFeed(100);
    const m = new TradeNormalMatch(0, { feed, tickMs: 10, vsBot: true, priv: true, difficulty: 'hard' });
    m.addPlayer('H', 'انسان', false);
    m.addPlayer('BOT', '🤖 ربات', true);
    const bot = new TradeNormalBot(m, 'BOT', { difficulty: 'hard', rng: () => 0, thinkRange: [5, 10] });
    m.onState = () => bot.notify();
    m.onEnd = () => bot.stop();
    m.start(); bot.start();
    await sleep(60);
    assert(m.players[1].position, 'bot opened position');
    assert.strictEqual(m.players[1].position.dir, 'long', 'bot follows rising momentum');
    assert(m.players[1].position.leverage >= 10 && m.players[1].position.leverage <= 30, "paced hard leverage");
    const forH = m.stateFor('H');
    assert.strictEqual(forH.players[1].position, undefined, 'bot position hidden');
    feed.price = 100.65; // bot TP ~ +0.6% -> closes in profit, then reopens
    await sleep(80);
    assert(m.players[1].history.length >= 1, 'bot TP closed a trade');
    assert(m.players[1].balance > 100, 'bot balance grew');
    m.resign('H');
    assert.strictEqual(m.winner, 1);
    bot.stop();
  }

  console.log('trade-normal.test.js: all tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
