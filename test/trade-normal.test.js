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
    feed.price = 105; // +5% * 10x * $10 margin = +$5
    assert.strictEqual(Math.round(m.pnlAt(m.players[0], 105)), 5, 'PnL math');
    assert.strictEqual(m.close('A').ok, true);
    assert.strictEqual(m.players[0].balance, 105, 'balance after close');
    assert.strictEqual(m.players[0].last.reason, 'manual');
    assert.strictEqual(m.phase, 'playing', 'still below target');
    // short profit
    assert.strictEqual(m.open('A', { dir: 'short', leverage: 2, margin: 20 }).ok, true); // entry 105
    feed.price = 94.5; // -10% short: +20*2*0.10 = +4
    assert.strictEqual(m.close('A').ok, true);
    assert.strictEqual(m.players[0].balance, 109);
    m.resign('B');
  }

  // 1b. Fixes: a MANUAL close that reaches the target wins at once; margin floor;
  // TP/SL updates are judged against the current price; manual close broadcasts.
  {
    const feed = mockFeed(100);
    const m = mk(feed); let emits = 0; m.onState = () => { emits++; }; m.start();
    assert.strictEqual(m.open('A', { dir: 'long', leverage: 5, margin: 0.4 }).ok, false, 'min margin $1');
    assert.strictEqual(m.open('A', { dir: 'long', leverage: 5, margin: 0.004 }).ok, false, 'rounds to ~0');
    assert.strictEqual(m.open('A', { dir: 'long', leverage: 10, margin: 20 }).ok, true);
    feed.price = 99; // already above... below entry
    assert.strictEqual(m.updateTpsl('A', { tp: 99.5 }).ok, true, 'TP above CURRENT price is fine even if below entry');
    assert.strictEqual(m.updateTpsl('A', { sl: 99.5 }).ok, false, 'SL above current price for a long is rejected');
    assert.strictEqual(m.updateTpsl('A', { tp: 98.5 }).ok, false, 'TP below current price for a long is rejected');
    assert.strictEqual(m.updateTpsl('A', { tp: null, sl: null }).ok, true, 'clearing is allowed');
    feed.price = 106; // +6% on a $200 notional = +$12 -> 112
    const before = emits;
    assert.strictEqual(m.close('A').ok, true);
    assert.strictEqual(m.phase, 'finished', 'manual close to target ends the race');
    assert.strictEqual(m.winner, 0);
    assert.strictEqual(m.result.how, 'target');
    assert(emits > before, 'state broadcast after close');
  }
  {
    const feed = mockFeed(100);
    const m = mk(feed); m.start();
    m.open('A', { dir: 'long', leverage: 100, margin: 100 });
    feed.price = 100; assert.strictEqual(m.close('A').ok, true);
    assert.strictEqual(m.phase, 'playing', 'flat close keeps playing');
    m.players[0].balance = 0.5; // sub-minimum dust: cannot trade any more
    assert.strictEqual(m._checkEnd(0), true);
    assert.strictEqual(m.winner, 1);
    assert.strictEqual(m.result.how, 'liquidation');
  }
  // simultaneous end conditions resolve by equity, not by seat order
  {
    const feed = mockFeed(100);
    const m = mk(feed); m.start();
    m.open('A', { dir: 'long', leverage: 100, margin: 100 });
    m.open('B', { dir: 'long', leverage: 100, margin: 100 });
    m.players[1].position.leverage = 100; m.players[0].position.leverage = 100;
    m.players[0].position.margin = 100; m.players[1].position.margin = 100;
    // B has the larger move per unit price: give B a bigger margin balance via entry
    m.players[1].position.entryPrice = 99.9; // B is further in profit at 100.2
    feed.price = 100.2;
    await sleep(60);
    assert.strictEqual(m.phase, 'finished');
    assert.strictEqual(m.winner, 1, 'higher equity wins a same-tick target');
  }

  // 1d. Add to position: weighted-average entry, same dir/leverage, TP/SL kept
  {
    const feed = mockFeed(100);
    const m = mk(feed); let emits = 0; m.onState = () => { emits++; }; m.start();
    assert.strictEqual(m.add('A', { margin: 10 }).ok, false, 'no position -> cannot add');
    assert.strictEqual(m.open('A', { dir: 'long', leverage: 10, margin: 20, tp: 130, sl: 90 }).ok, true);
    const liq0 = m.liquidationPrice(m.players[0]);
    feed.price = 110; // +10% on 200 notional = +20 unrealised
    const e0 = emits;
    const r = m.add('A', { margin: 20 });
    assert.strictEqual(r.ok, true, r.error);
    const pos = m.players[0].position;
    assert.strictEqual(pos.margin, 40); assert.strictEqual(pos.leverage, 10); assert.strictEqual(pos.dir, 'long');
    // notional 200 @100 -> 2 units, +200 @110 -> 1.818 units: entry = 400/3.818 = 104.76
    assert(Math.abs(pos.entryPrice - 400 / (2 + 200 / 110)) < 1e-9, 'weighted average entry');
    assert.strictEqual(pos.tp, 130); assert.strictEqual(pos.sl, 90); assert.strictEqual(pos.adds, 1);
    assert(emits > e0, 'add broadcasts');
    // unrealised pnl is continuous across the add (no free money, no loss from the add itself)
    const pnlNow = m.pnlAt(m.players[0], 110);
    assert(Math.abs(pnlNow - 20) < 1e-6, 'pnl unchanged by the add: ' + pnlNow);
    assert(m.liquidationPrice(m.players[0]) > liq0, 'bigger exposure -> liquidation closer');
    // validation
    assert.strictEqual(m.add('A', { margin: 0 }).ok, false);
    assert.strictEqual(m.add('A', { margin: 0.5 }).ok, false, 'below $1 minimum');
    assert.strictEqual(m.add('A', { margin: 'x' }).ok, false);
    assert.strictEqual(m.add('A', { margin: 61 }).ok, false, 'more than free balance (100-40=60)');
    assert.strictEqual(m.add('A', { margin: 60 }).ok, true, 'exactly the free balance is allowed');
    assert.strictEqual(m.add('A', { margin: 1 }).ok, false, 'nothing free left');
    assert.strictEqual(m.players[0].position.margin, 100);
    assert.strictEqual(m.add('nobody', { margin: 1 }).ok, false);
    // short averages too; feed down -> cannot add while a stale feed is paused
    const f2 = mockFeed(100); const m2 = mk(f2); m2.start();
    assert.strictEqual(m2.open('B', { dir: 'short', leverage: 5, margin: 10 }).ok, true);
    f2.price = 90;
    assert.strictEqual(m2.add('B', { margin: 10 }).ok, true);
    const q = m2.players[1].position; // 50 notional @100 = .5u ; +50 @90 = .5556u -> 100/1.0556 = 94.74
    assert(Math.abs(q.entryPrice - 100 / (0.5 + 50 / 90)) < 1e-9);
    f2.fresh = false;
    assert.strictEqual(m2.add('B', { margin: 1 }).ok, false, 'stale feed blocks adding');
    // add then partial close keeps working on the averaged position
    f2.fresh = true;
    const rc = m2.close('B', { percent: 50 }); assert.strictEqual(rc.ok, true);
    assert.strictEqual(m2.players[1].position.margin, 10);
  }

  // 1e. Entry orders ("enter when price reaches X"): limit (below) and breakout (above)
  {
    const feed = mockFeed(100);
    const m = mk(feed); m.start();
    const ord = (o) => m.placeOrder('A', Object.assign({ dir: 'long', leverage: 10, margin: 20, price: 95 }, o));
    assert.strictEqual(ord({ dir: 'x' }).ok, false);
    assert.strictEqual(ord({ price: 100.001 }).ok, false, 'too close to market');
    assert.strictEqual(ord({ price: 60 }).ok, false, 'more than 30% away');
    assert.strictEqual(ord({ price: 'x' }).ok, false);
    assert.strictEqual(ord({ margin: 0.5 }).ok, false); assert.strictEqual(ord({ margin: 101 }).ok, false);
    assert.strictEqual(ord({ leverage: 101 }).ok, false);
    assert.strictEqual(ord({ tp: 94 }).ok, false, 'TP must be above the trigger for a long');
    assert.strictEqual(ord({ sl: 96 }).ok, false, 'SL must be below the trigger for a long');
    assert.strictEqual(m.placeOrder('nobody', { dir: 'long', leverage: 2, margin: 5, price: 95 }).ok, false);
    assert.strictEqual(ord({ tp: 120, sl: 90 }).ok, true);
    assert.strictEqual(m.players[0].order.side, 'down'); assert.strictEqual(m.players[0].order.price, 95);
    assert.strictEqual(ord().ok, false, 'one pending order at a time');
    assert.strictEqual(m.open('A', { dir: 'long', leverage: 2, margin: 5 }).ok, false, 'market entry blocked while an order waits');
    assert.strictEqual(m.stateFor('A').players[0].order.price, 95, 'owner sees the order');
    assert.strictEqual(m.stateFor('B').players[0].order, undefined, 'opponent never sees it');
    feed.price = 96; await sleep(60);
    assert(m.players[0].order, 'not filled above the trigger');
    feed.price = 94.8; await sleep(60);   // gapped through 95: fills at the first price that touches it
    assert.strictEqual(m.players[0].order, null);
    const pos = m.players[0].position;
    assert(pos && pos.entryPrice === 94.8 && pos.margin === 20 && pos.leverage === 10 && pos.tp === 120 && pos.sl === 90, 'filled at market on touch');
    assert.strictEqual(m.players[0].orderNote.status, 'filled');
    assert.strictEqual(m.placeOrder('A', { dir: 'long', leverage: 2, margin: 5, price: 90 }).ok, false, 'no orders while in a position');
    assert.strictEqual(m.close('A').ok, true);
    // breakout (above market), short side, then cancel
    feed.price = 100;
    assert.strictEqual(m.placeOrder('A', { dir: 'short', leverage: 5, margin: 10, price: 105, tp: 90, sl: 110 }).ok, true);
    assert.strictEqual(m.players[0].order.side, 'up');
    assert.strictEqual(m.cancelOrder('A').ok, true); assert.strictEqual(m.players[0].order, null);
    assert.strictEqual(m.players[0].orderNote.reason, 'manual');
    assert.strictEqual(m.cancelOrder('A').ok, false, 'nothing to cancel');
    assert.strictEqual(m.open('A', { dir: 'long', leverage: 2, margin: 5 }).ok, true, 'market entry works again');
    assert.strictEqual(m.close('A').ok, true);
    // breakout fires upward
    assert.strictEqual(m.placeOrder('A', { dir: 'long', leverage: 5, margin: 10, price: 102 }).ok, true);
    feed.price = 101; await sleep(40); assert(m.players[0].order);
    feed.price = 102.5; await sleep(60); assert(m.players[0].position && m.players[0].position.entryPrice === 102.5);
    m.close('A');
    // a fill is cancelled (not forced) when the stop is already behind the fill price
    feed.price = 100;
    assert.strictEqual(m.placeOrder('A', { dir: 'long', leverage: 5, margin: 10, price: 95, sl: 94 }).ok, true);
    feed.price = 93; await sleep(60);
    assert.strictEqual(m.players[0].position, null, 'no position forced into an instant stop-out');
    assert.strictEqual(m.players[0].orderNote.status, 'cancelled'); assert.strictEqual(m.players[0].orderNote.reason, 'tpsl');
    // an order left waiting is dropped when the race ends
    feed.price = 100;
    assert.strictEqual(m.placeOrder('A', { dir: 'long', leverage: 5, margin: 10, price: 95 }).ok, true);
    m.resign('B');
    assert.strictEqual(m.players[0].order, null); assert.strictEqual(m.phase, 'finished');
  }

  // 1f. Replay data + push notifications (only for a player whose app is closed)
  {
    const feed = mockFeed(100);
    const m = mk(feed, { disconnectNoticeMs: 30, disconnectMs: 5000 }); const pushes = [];
    m.onNotify = (idx, kind, data) => { pushes.push([idx, kind, data]); return true; };
    m.start();
    assert.strictEqual(m.stateFor('A').replay, null, 'no replay while playing');
    assert.strictEqual(m.open('A', { dir: 'long', leverage: 10, margin: 20, tp: 103, sl: 90 }).ok, true);
    feed.price = 100.5; await sleep(40);
    m.add('A', { margin: 10 });
    assert.strictEqual(m.close('A', { percent: 50 }).ok, true);
    assert.strictEqual(pushes.length, 0, 'nothing is pushed while the app is open');
    m.playerDisconnected('A');
    await sleep(60);
    assert(pushes.some((x) => x[0] === 0 && x[1] === 'disconnect'), 'disconnect notice after the grace delay');
    feed.price = 104; await sleep(60);
    assert(pushes.some((x) => x[0] === 0 && x[1] === 'tp' && x[2].pnl > 0), 'take profit pushed');
    // near-liquidation: warns once, re-arms after recovering
    m.playerReconnected('A'); m.players[0].connected = true;
    assert.strictEqual(m.open('A', { dir: 'long', leverage: 20, margin: 30 }).ok, true);
    m.playerDisconnected('A');
    const liq = m.liquidationPrice(m.players[0]); const entry = m.players[0].position.entryPrice;
    feed.price = liq + (entry - liq) * 0.2; await sleep(60);
    const near = () => pushes.filter((x) => x[1] === 'near-liq').length;
    assert.strictEqual(near(), 1, 'near-liq pushed');
    await sleep(60); assert.strictEqual(near(), 1, 'but only once while it stays near');
    feed.price = entry; await sleep(60);
    feed.price = liq + (entry - liq) * 0.2; await sleep(60);
    assert.strictEqual(near(), 2, 'warns again after recovering');
    // filled limit order pushes too; opponent B (connected) never gets pushes
    m.close('A'); feed.price = 100;
    assert.strictEqual(m.placeOrder('A', { dir: 'long', leverage: 5, margin: 10, price: 98 }).ok, true);
    feed.price = 97.9; await sleep(60);
    assert(pushes.some((x) => x[1] === 'limit-filled'), 'limit fill pushed');
    assert(pushes.every((x) => x[0] === 0), 'connected player B got nothing');
    // replay: trace + events, shipped once the race is over
    m.resign('B');
    const st = m.stateFor('A'); const rp = st.replay;
    assert(rp && rp.trace.length >= 2 && rp.events.length >= 5, 'replay present when finished');
    assert(rp.trace.every((r) => r.length === 4 && r[0] >= 0 && r[1] > 0), 'trace rows [t, price, eq0, eq1]');
    for (let k = 1; k < rp.trace.length; k++) assert(rp.trace[k][0] >= rp.trace[k - 1][0], 'trace is time ordered');
    const types = rp.events.map((e) => e.type);
    for (const t of ['open', 'add', 'close', 'order']) assert(types.includes(t), 'event ' + t);
    assert(rp.events.every((e) => e.t >= 0 && (e.i === 0 || e.i === 1)));
    assert.deepStrictEqual(rp.names, ['الف', 'ب']);
    assert(pushes.some((x) => x[0] === 0 && x[1] === 'match-end' && x[2].result === 'win'), 'result pushed to the disconnected player (B resigned, A wins)');
  }

  // 1c. Partial close: realise a slice, the rest keeps running
  {
    const feed = mockFeed(100);
    const m = mk(feed); let emits = 0; m.onState = () => { emits++; }; m.start();
    assert.strictEqual(m.open('A', { dir: 'long', leverage: 10, margin: 20, tp: 120, sl: 90 }).ok, true);
    const liq0 = m.liquidationPrice(m.players[0]);
    feed.price = 100.4; // +0.4% on $200 notional = +$0.80 total
    const e0 = emits;
    const r = m.close('A', { percent: 50 });
    assert.strictEqual(r.ok, true); assert.strictEqual(r.partial, true);
    assert.strictEqual(m.players[0].balance, 100.4, 'half of +$0.80 realised');
    assert.strictEqual(m.players[0].position.margin, 10, 'half the margin left');
    assert.strictEqual(m.players[0].position.entryPrice, 100, 'entry unchanged');
    assert.strictEqual(m.players[0].position.tp, 120); assert.strictEqual(m.players[0].position.sl, 90);
    assert.strictEqual(m.players[0].last.partial, true); assert.strictEqual(m.players[0].last.margin, 10);
    assert.strictEqual(m.players[0].last.pnl, 0.4);
    assert(emits > e0, 'partial close broadcasts');
    assert(m.liquidationPrice(m.players[0]) < liq0, 'liquidation moves away: balance grew, exposure halved');
    // target price: balance 100.4, margin 10, lev 10, entry 100 -> need +9.6 on $100 notional = +9.6%
    assert(Math.abs(m.targetPrice(m.players[0]) - 109.6) < 1e-9, 'target price after partial close');
    assert(Math.abs(m.stateFor('A').players[0].position.targetPrice - 109.6) < 1e-9, 'target price in view');
    assert.strictEqual(m.stateFor('B').players[0].position, undefined, 'opponent position/target hidden');
    // invalid percents
    assert.strictEqual(m.close('A', { percent: 0 }).ok, false);
    assert.strictEqual(m.close('A', { percent: 150 }).ok, false);
    assert.strictEqual(m.close('A', { percent: 'x' }).ok, false);
    // a remainder under the $1 minimum closes everything
    assert.strictEqual(m.open('B', { dir: 'short', leverage: 5, margin: 10 }).ok, true);
    const rb = m.close('B', { percent: 95 });
    assert.strictEqual(rb.ok, true); assert.strictEqual(rb.partial, false);
    assert.strictEqual(m.players[1].position, null);
    // finishing the rest ends the race when it reaches the target
    feed.price = 105; // remaining $10 margin: +5% * 10x * 10 = +$5 -> 100.4+5 = 105.4
    assert.strictEqual(m.close('A', { percent: 100 }).ok, true);
    assert.strictEqual(m.players[0].position, null);
    assert.strictEqual(m.phase, 'playing');
    m.resign('B');
  }
  {
    const feed = mockFeed(100);
    const m = mk(feed); m.start();
    m.open('A', { dir: 'short', leverage: 20, margin: 50 }); // notional $1000
    feed.price = 99; // -1% short: +$10 total
    m.close('A', { percent: 100 }); // full close still works through the new signature
    assert.strictEqual(m.players[0].balance, 110);
    assert.strictEqual(m.phase, 'finished'); assert.strictEqual(m.winner, 0);
  }
  {
    // partial slices can add up to the target without a full close: equity decides
    const feed = mockFeed(100);
    const m = mk(feed); m.start();
    m.open('A', { dir: 'long', leverage: 10, margin: 50 }); // notional $500
    feed.price = 101; // +1% = +$5
    m.close('A', { percent: 50 }); // +$2.50 realised
    assert.strictEqual(m.players[0].balance, 102.5);
    feed.price = 103; // remaining $25 margin: notional 250 * 3% = $7.5 -> equity 110
    await sleep(60);
    assert.strictEqual(m.phase, 'finished', 'equity reaching the target ends the race');
    assert.strictEqual(m.winner, 0);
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
