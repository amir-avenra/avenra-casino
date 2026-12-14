// Integration test of the REAL server.js WebSocket logic, with `express`,
// `ws` and `dotenv` replaced by tiny in-memory fakes (so it runs offline,
// without node_modules). Covers the v6 hardening: malformed JSON values,
// origin / per-IP limits, one session per user, flood protection, strict
// seat/buy-in validation, reconnect grace and real stats.
const assert = require('assert');
const Module = require('module');
const EventEmitter = require('events');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'casino-ws-'));
Object.assign(process.env, {
  PORT: '0', DATA_DIR: DATA, TELEGRAM_BOT_TOKEN: '123456:TESTTOKEN', TELEGRAM_ADMIN_IDS: '',
  RECONNECT_GRACE_MS: '700', WS_MAX_PER_IP: '3', ALLOW_GUEST: 'false', NODE_ENV: 'test',
});
delete process.env.TELEGRAM_BOT_USERNAME;

// ---- fakes ----
let wssInstance = null;
class FakeWSS extends EventEmitter { constructor(opts) { super(); this.opts = opts; wssInstance = this; } }
function fakeExpress() {
  const app = function () {};
  for (const k of ['get', 'use', 'post', 'set', 'disable']) app[k] = () => app;
  return app;
}
fakeExpress.json = () => () => {};
fakeExpress.static = () => () => {};
fakeExpress.Router = () => ({ use() {}, get() {}, post() {} });
const fakes = { express: fakeExpress, ws: { WebSocketServer: FakeWSS }, dotenv: { config() {} } };
const origLoad = Module._load;
Module._load = function (request, ...rest) { return fakes[request] || origLoad.call(this, request, ...rest); };

// Stop the Telegram bot long-polling and avatar fetches from touching the network.
global.fetch = async () => { throw new Error('offline'); };
require('../server.js');
Module._load = origLoad;

// ---- helpers ----
function signedInitData(id, first) {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id, first_name: first }) });
  const pairs = [...params].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(process.env.TELEGRAM_BOT_TOKEN).digest();
  params.set('hash', crypto.createHmac('sha256', secret).update(pairs).digest('hex'));
  return params.toString();
}
let ipCounter = 0;
function connect(ip) {
  const sock = new EventEmitter();
  sock.readyState = 1; sock.sent = []; sock.closed = null;
  sock.send = (m) => sock.sent.push(JSON.parse(m));
  sock.close = (code) => { sock.closed = code; sock.readyState = 3; sock.emit('close'); };
  sock.terminate = () => sock.close(1006);
  sock.ping = () => {};
  sock.tx = (obj) => sock.emit('message', Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj)));
  sock.last = (type) => [...sock.sent].reverse().find((m) => m.type === type);
  wssInstance.emit('connection', sock, { headers: { host: 'x' }, socket: { remoteAddress: ip || '10.0.0.' + (++ipCounter) } });
  return sock;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // 1. Transport limits.
  assert.strictEqual(wssInstance.opts.maxPayload, 8192, 'tiny frame limit');
  const verify = (origin, host, ip) => new Promise((res) => wssInstance.opts.verifyClient({ origin, req: { headers: { host }, socket: { remoteAddress: ip } } }, (ok) => res(ok)));
  assert.strictEqual(await verify('https://evil.example', 'casino.test', '9.9.9.9'), false, 'foreign Origin rejected');
  assert.strictEqual(await verify('https://casino.test', 'casino.test', '9.9.9.9'), true, 'same-site Origin accepted');
  assert.strictEqual(await verify(undefined, 'casino.test', '9.9.9.9'), true, 'non-browser client allowed (still needs a signature)');

  // 2. Malformed JSON values must never throw / crash the process.
  const anon = connect();
  for (const bad of ['null', '1', '"x"', '[]', 'true', '{"type":5}', '{', '{"type":"auth","initData":{"a":1}}', '{"type":"auth"}']) anon.tx(bad);
  assert.strictEqual(anon.closed, null, 'socket survives garbage');
  anon.tx({ type: 'sit', seat: 0, buyin: 50 });
  assert.ok(anon.last('auth_error'), 'actions before auth are refused');
  anon.tx({ type: 'auth', initData: 'hash=00&auth_date=1&user=%7B%22id%22%3A1%7D' });
  assert.ok(anon.last('auth_error'), 'forged initData rejected');

  // 3. Valid auth, once per socket.
  const A = connect();
  A.tx({ type: 'auth', initData: signedInitData(5550001, 'Ali') });
  const authed = A.last('authed');
  assert.ok(authed && authed.userId === 'tg:5550001' && authed.coins === 200, 'authed with start balance');
  assert.ok(A.last('stats') && A.last('feed'), 'stats + feed sent on login');
  const n = A.sent.length;
  A.tx({ type: 'auth', initData: signedInitData(5550002, 'Mallory') });
  assert.strictEqual(A.sent.length, n, 'a second auth on the same socket is ignored (no identity switching)');

  // 4. One live session per user; the replaced socket's close must not break the new one.
  const A2 = connect();
  A2.tx({ type: 'auth', initData: signedInitData(5550001, 'Ali') });
  assert.strictEqual(A.closed, 4001, 'old session closed');
  A2.tx({ type: 'list_tables' });
  assert.ok(A2.last('lobby'), 'new session still works after the old socket closed');

  // 5. Strict seat / buy-in validation (NaN seat used to take the money and seat nobody).
  A2.tx({ type: 'join', tableId: 't2' });
  for (const [seat, buyin] of [[NaN, 50], ['x', 50], [0.5, 50], [0, 25.5], [0, -50], [0, 'abc'], [99, 50], [0, null]]) {
    A2.tx({ type: 'sit', tableId: 't2', seat, buyin });
  }
  A2.tx({ type: 'sit', tableId: 't2', seat: 0, buyin: 50 });
  assert.strictEqual(A2.last('coins').coins, 150, 'only the one valid sit costs coins (and exactly once)');
  A2.tx({ type: 'topup', tableId: 't2', amount: 1.5 });
  A2.tx({ type: 'topup', tableId: 't2', amount: -50 });
  A2.tx({ type: 'leave', tableId: 't2' });
  assert.strictEqual(A2.last('coins').coins, 200, 'chips return in full: no money created or lost');

  // 6. Flood protection.
  const F = connect();
  F.tx({ type: 'auth', initData: signedInitData(5550003, 'Flood') });
  for (let i = 0; i < 400 && F.closed === null; i++) F.tx({ type: 'list_tables' });
  assert.strictEqual(F.closed, 1008, 'flooding socket is disconnected');

  // 7. Per-IP socket cap is enforced by verifyClient.
  const same = '7.7.7.7';
  connect(same); connect(same); connect(same);
  assert.strictEqual(await verify(undefined, 'h', same), false, 'IP over the socket cap is refused');

  // 8. Race: bot match + reconnect grace + real stats.
  const R = connect();
  R.tx({ type: 'auth', initData: signedInitData(5550004, 'Rana') });
  R.tx({ type: 'race_join', stake: 10 });
  assert.ok(R.last('race_queued'));
  for (let i = 0; i < 100 && !R.last('race_state'); i++) await sleep(100);
  assert.ok(R.last('race_state'), 'matched with the bot after ~5 s');
  assert.strictEqual(R.last('race_state').coins, 190, 'entry paid');
  R.tx({ type: 'race_join', stake: 10 });
  assert.ok(R.last('error') && /هستی/.test(R.last('error').error), 'cannot join twice');
  R.close(1006); // network blip
  await sleep(200);
  const R2 = connect();
  R2.tx({ type: 'auth', initData: signedInitData(5550004, 'Rana') });
  assert.ok(R2.last('race_state') && R2.last('race_track'), 'reconnect within the grace resumes the live race');
  await sleep(1000);
  assert.ok(!R2.last('race_state').match.phase || R2.last('race_state').match.phase !== 'finished', 'not forfeited while connected');
  R2.close(1006);
  await sleep(1300); // grace (700 ms) expires
  const R3 = connect();
  R3.tx({ type: 'auth', initData: signedInitData(5550004, 'Rana') });
  R3.tx({ type: 'stats' });
  const st = R3.last('stats').stats;
  assert.deepStrictEqual([st.played, st.wins, st.losses], [1, 0, 1], 'forfeit after grace recorded as a loss');
  assert.strictEqual(R3.last('authed').coins, 190, 'stake lost, balance consistent');
  R3.tx({ type: 'race_join', stake: 10 });
  assert.ok(R3.last('race_queued'), 'rematch is possible right after a finished match (no 30 s lock)');


  // Trading Race vs house bot: stake escrowed from the human only (bot is
  // the house), free practice stake 0 deducts nothing and records no stats.
  const T = connect();
  T.tx({ type: 'auth', initData: signedInitData(5550010, 'Trader') });
  assert.strictEqual(T.last('authed').coins, 200);
  T.tx({ type: 'trade_bot_join', stake: 7, difficulty: 'hard' });
  assert.ok(T.last('error'), 'invalid bot stake rejected');
  T.tx({ type: 'trade_bot_join', stake: 25, difficulty: 'hard' });
  const tstate = T.last('trade_state');
  assert.ok(tstate && tstate.match.vsBot === true, 'bot match started');
  assert.strictEqual(tstate.match.difficulty, 'hard');
  assert.strictEqual(tstate.match.players[1].isBot, true, 'opponent is the house bot');
  assert.strictEqual(tstate.coins, 175, 'human stake escrowed, bot pays nothing');
  T.tx({ type: 'trade_bot_join', stake: 25, difficulty: 'easy' });
  assert.ok(T.last('error') && /هستی/.test(T.last('error').error), 'cannot start a second bot match');
  T.tx({ type: 'trade_resign' });
  assert.strictEqual(T.last('trade_state').match.phase, 'finished');
  assert.strictEqual(T.last('trade_state').match.winner, 1, 'resign = bot wins the pot');
  assert.strictEqual(T.last('coins').coins, 175, 'stake lost to the house');
  T.tx({ type: 'trade_bot_join', stake: 0, difficulty: 'bogus' });
  const pstate = T.last('trade_state');
  assert.ok(pstate && pstate.match.stake === 0 && pstate.match.vsBot === true, 'free practice vs bot');
  assert.strictEqual(pstate.match.difficulty, 'medium', 'unknown difficulty normalized');
  assert.strictEqual(pstate.coins, 175, 'practice deducts nothing');
  T.tx({ type: 'trade_resign' });
  assert.strictEqual(T.last('coins').coins, 175, 'practice resign costs nothing');
  T.tx({ type: 'stats' });
  const tst = T.last('stats').stats;
  assert.deepStrictEqual([tst.played, tst.wins, tst.losses], [1, 0, 1],
    'paid bot match recorded once; practice not recorded');

  console.log('server-ws: all checks passed');
  fs.rmSync(DATA, { recursive: true, force: true });
  process.exit(0);
})().catch((e) => { console.error('server-ws FAILED:', e); process.exit(1); });
