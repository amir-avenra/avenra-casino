// Telegram push for the trade race: message text, rate limits, house bots skipped.
const assert = require('assert');
const { buildTradeMessage, makeNotifier, MAX_PER_HOUR } = require('../src/notify');

(async () => {
  for (const [k, d] of [
    ['near-liq', { dir: 'long', leverage: 10, price: 96000.5, liq: 95100, pct: 0.9 }],
    ['tp', { pnl: 4.2, balance: 104.2 }], ['sl', { pnl: -3.1, balance: 96.9 }], ['liquidation', {}],
    ['limit-filled', { dir: 'short', leverage: 5, price: 97000, margin: 10 }],
    ['limit-cancelled', { reason: 'insufficient' }], ['disconnect', { ms: 120000 }],
    ['match-end', { result: 'win' }], ['match-end', { result: 'draw' }], ['match-end', { result: 'lose' }],
  ]) {
    const t = buildTradeMessage(k, d);
    assert(typeof t === 'string' && t.length > 10 && !/undefined|NaN/.test(t), k + ': ' + t);
  }
  for (const [k, d] of [['friend-joined', { name: 'Sara\nX', count: 3, ttlMin: 9 }], ['room-full', { ttlMin: 8 }], ['room-knock', { name: 'Ali', game: 'تخته‌نرد' }]]) {
    const t = buildTradeMessage(k, d);
    assert(typeof t === 'string' && t.length > 10 && !/undefined|NaN/.test(t) && t.split('\n').length <= 3, k + ': ' + t);
  }
  assert(/۳ از ۴/.test(buildTradeMessage('friend-joined', { name: 'Sara', count: 3 })) && /۱ نفر/.test(buildTradeMessage('friend-joined', { name: 'Sara', count: 3 })));
  assert.strictEqual(buildTradeMessage('nope', {}), null);
  assert(/۲ دقیقه/.test(buildTradeMessage('disconnect', { ms: 120000 })), 'minutes in Persian digits');

  let clock = 1e9; const sent = [];
  const n = makeNotifier({ send: async (id, text, markup) => { sent.push([id, text, markup]); }, miniAppUrl: 'https://x.test/app', now: () => clock });
  assert.strictEqual(n('trade-bot:1:abc', 'tp', { pnl: 1, balance: 101 }), false, 'house bots are never messaged');
  assert.strictEqual(n('tg:99887', 'tp', { pnl: 1, balance: 101 }), true, 'real accounts are tg:<id>');
  assert.strictEqual(n('guest:abc', 'tp', { pnl: 1, balance: 101 }), false, 'guests are never messaged');
  assert.strictEqual(n('12345', 'tp', { pnl: 1, balance: 101 }), true);
  assert.strictEqual(n('12345', 'tp', { pnl: 1, balance: 101 }), false, 'cooldown for the same kind');
  clock += 4000; assert.strictEqual(n('12345', 'tp', { pnl: 1, balance: 101 }), true);
  assert.strictEqual(n(12345, 'near-liq', { dir: 'long', leverage: 5, price: 1, liq: 1, pct: 5 }), true, 'numeric id works');
  clock += 60000; assert.strictEqual(n(12345, 'near-liq', { dir: 'long', leverage: 5, price: 1, liq: 1, pct: 5 }), false, 'near-liq cooldown is 2 minutes');
  assert.strictEqual(n('12345', 'unknown', {}), false);
  await new Promise((r) => setTimeout(r, 5));
  assert(sent.length === 4 && sent[0][0] === '99887' && sent[1][0] === '12345' && sent[1][2].inline_keyboard[0][0].web_app.url === 'https://x.test/app', 'button opens the mini app');
  // hourly cap
  let ok = 0; for (let i = 0; i < 40; i++) { clock += 10000; if (n('777', 'tp', { pnl: 1, balance: 1 })) ok++; }
  assert.strictEqual(ok, MAX_PER_HOUR, 'at most ' + MAX_PER_HOUR + ' messages per user per hour');
  // a failing Telegram call never throws into the game
  const bad = makeNotifier({ send: async () => { throw new Error('403 bot was blocked'); }, now: () => clock });
  assert.strictEqual(bad('999', 'tp', { pnl: 1, balance: 1 }), true);
  await new Promise((r) => setTimeout(r, 5));
  console.log('notify.test.js: all tests passed');
})();
