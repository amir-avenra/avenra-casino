// Hokm online through the REAL server.js (express / ws / dotenv faked, like
// server-ws.test.js): queue, coins, validation, friend rooms, forfeit,
// disconnect / reconnect and settlement. Clocks are shortened by env.
const assert = require('assert');
const Module = require('module');
const EventEmitter = require('events');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'casino-hokm-'));
Object.assign(process.env, {
  PORT: '0', DATA_DIR: DATA, TELEGRAM_BOT_TOKEN: '123456:TESTTOKEN', TELEGRAM_ADMIN_IDS: '',
  RECONNECT_GRACE_MS: '700', WS_MAX_PER_IP: '100', ALLOW_GUEST: 'false', NODE_ENV: 'test',
  HOKM_TIMING_JSON: JSON.stringify({ aceIntro: 1, aceStep: 1, aceOutro: 1, trumpMs: 400, turnMs: 400, paceMs: 1, trickMs: 1,
    dealMs: 1, betweenMs: 1, finishMs: 1, botMin: 0, botMax: 0, forfeitMs: 500 }),
});
delete process.env.TELEGRAM_BOT_USERNAME;

let wssInstance = null;
class FakeWSS extends EventEmitter { constructor(opts) { super(); this.opts = opts; wssInstance = this; } }
function fakeExpress() { const app = function () {}; for (const k of ['get', 'use', 'post', 'set', 'disable']) app[k] = () => app; return app; }
fakeExpress.json = () => () => {}; fakeExpress.static = () => () => {}; fakeExpress.Router = () => ({ use() {}, get() {}, post() {} });
const fakes = { express: fakeExpress, ws: { WebSocketServer: FakeWSS }, dotenv: { config() {} } };
const origLoad = Module._load;
Module._load = function (request, ...rest) { return fakes[request] || origLoad.call(this, request, ...rest); };
const tgSent = [];   // every Telegram sendMessage the server tried
global.fetch = async (url, opts) => {
  if (/sendMessage$/.test(String(url))) { try { tgSent.push(JSON.parse(opts.body)); } catch (e) { /* ignore */ } throw new Error('offline'); }
  throw new Error('offline');
};
require('../server.js');
Module._load = origLoad;
const AI = require('../src/hokm-ai');

function signedInitData(id, first) {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id, first_name: first }) });
  const pairs = [...params].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(process.env.TELEGRAM_BOT_TOKEN).digest();
  params.set('hash', crypto.createHmac('sha256', secret).update(pairs).digest('hex'));
  return params.toString();
}
let ipN = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 20000) { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timeout: ' + fn); await sleep(5); } }

// A scripted player: fake socket + optional auto-play from the state it is sent.
class P {
  constructor(id, name) {
    this.id = id; this.name = name; this.uid = 'tg:' + id; this.auto = false; this.sent = [];
    this.connect();
  }
  connect() {
    const sock = new EventEmitter();
    sock.readyState = 1; sock.closed = null;
    sock.send = (m) => { const o = JSON.parse(m); this.sent.push(o); if (o.type === 'hokm_state' && this.auto) setTimeout(() => this.react(o.match), 0); };
    sock.close = (code) => { sock.closed = code; sock.readyState = 3; sock.emit('close'); };
    sock.terminate = () => sock.close(1006); sock.ping = () => {};
    this.sock = sock;
    wssInstance.emit('connection', sock, { headers: { host: 'x' }, socket: { remoteAddress: '10.1.0.' + (++ipN) } });
    this.tx({ type: 'auth', initData: signedInitData(this.id, this.name) });
  }
  tx(o) { this.sock.emit('message', Buffer.from(JSON.stringify(o))); }
  last(t) { return [...this.sent].reverse().find((m) => m.type === t); }
  all(t) { return this.sent.filter((m) => m.type === t); }
  get coins() { const c = [...this.sent].reverse().find((m) => m.type === 'coins' || m.type === 'authed' || m.type === 'hokm_state'); return c.coins; }
  get st() { return this.last('hokm_state') && this.last('hokm_state').match; }
  react(st) {
    if (!this.auto || this.sock.readyState !== 1) return;
    if (st.phase === 'trump' && st.hakem === st.mySeat) {
      const cnt = {}; st.hand.forEach((c) => { cnt[c.s] = (cnt[c.s] || 0) + 1; });
      this.tx({ type: 'hokm_trump', suit: Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a])[0] });
    } else if (st.phase === 'play' && st.turn === st.mySeat) {
      const trick = st.trick.map((t) => ({ seat: t.seat, card: t.card }));
      const legal = AI.legalCards(st.hand, trick).sort((a, b) => a.r - b.r);
      this.tx({ type: 'hokm_play', id: legal[0].id });
    }
  }
}
const stats = (p) => JSON.stringify(p.last('stats').stats);

(async () => {
  // ---- 1. public staked table: 4 humans, coins, validation, full match, payout ----
  const ps = [1, 2, 3, 4].map((i) => new P(7700 + i, 'U' + i));
  await sleep(20);
  ps.forEach((p) => assert.strictEqual(p.last('authed').coins, 200));
  ps[0].tx({ type: 'hokm_join', stake: 7 });
  assert.ok(ps[0].last('error'), 'unknown stake refused');
  ps[0].tx({ type: 'hokm_join', stake: 10 });
  assert.ok(ps[0].last('hokm_queued'));
  ps[0].tx({ type: 'hokm_join', stake: 10 });
  assert.ok(/صف/.test(ps[0].last('error').error), 'cannot queue twice');
  ps[1].tx({ type: 'hokm_join', stake: 10 }); ps[2].tx({ type: 'hokm_join', stake: 10 });
  await sleep(1300);
  assert.ok(!ps[0].last('hokm_state'), 'three players: no match (no bots on a staked table)');
  ps.forEach((p) => { p.auto = true; });
  ps[3].tx({ type: 'hokm_join', stake: 10 });
  await waitFor(() => ps.every((p) => p.last('hokm_state')));
  ps.forEach((p) => assert.strictEqual(p.st.stake, 10));
  assert.strictEqual(new Set(ps.map((p) => p.st.mySeat)).size, 4, 'four different seats');
  assert.ok(ps.every((p) => p.st.seats.every((s) => !s.isBot)));
  ps.forEach((p) => assert.strictEqual(p.coins, 190, 'stake charged once'));
  // validation over the wire (cannot play out of turn / unknown card)
  await waitFor(() => ps[0].st.phase === 'play');
  ps[0].auto = false;
  ps[0].tx({ type: 'hokm_play', id: 99999 }); assert.ok(ps[0].last('error'));
  ps[0].tx({ type: 'hokm_trump', suit: 'x' });
  ps[0].auto = true;
  await waitFor(() => ps.every((p) => p.st.phase === 'finished'), 30000);
  assert.ok(ps.every((p) => p.st.result.settled === true), 'final state says the payout is settled');
  const win = ps.filter((p) => p.st.result.myTeamWon), lose = ps.filter((p) => !p.st.result.myTeamWon);
  assert.strictEqual(win.length, 2);
  await sleep(50);
  win.forEach((p) => { assert.strictEqual(p.coins, 210); assert.strictEqual(p.st.result.myDelta, 10); });
  lose.forEach((p) => { assert.strictEqual(p.coins, 190); assert.strictEqual(p.st.result.myDelta, -10); });
  assert.strictEqual(ps.reduce((a, p) => a + p.coins, 0), 800, 'no coins created or destroyed');
  assert.ok(win.every((p) => p.last('stats')), 'stats pushed');
  assert.ok(ps[0].last('feed').feed.some((f) => f.game === 'حکم'), 'win in the public feed');
  // a new game is possible straight away
  ps[0].tx({ type: 'hokm_join', stake: 10 });
  assert.ok(ps[0].last('hokm_queued'));
  ps[0].tx({ type: 'hokm_leave_queue' });
  assert.ok(ps[0].last('hokm_dequeued'));
  console.log('1 ok: staked table of four, charge, validation, payout, coins conserved');

  // ---- 2. leaving mid-match forfeits; AI finishes; money still conserved ----
  const qs = [11, 12, 13, 14].map((i) => new P(7700 + i, 'Q' + i));
  await sleep(20);
  qs.forEach((p) => { p.auto = true; p.tx({ type: 'hokm_join', stake: 25 }); });
  await waitFor(() => qs.every((p) => p.last('hokm_state')));
  await waitFor(() => qs[0].st.phase === 'play');
  const before = stats(qs[0]);
  const leaver = qs[0];
  leaver.tx({ type: 'hokm_leave' });
  assert.ok(leaver.last('hokm_left'));
  leaver.auto = false;
  const nbefore = leaver.sent.length;
  await waitFor(() => qs.slice(1).every((p) => p.st.phase === 'finished'), 30000);
  assert.ok(leaver.sent.slice(nbefore).every((m) => m.type !== 'hokm_state'), 'leaver gets no more table updates');
  await sleep(50);
  const Ls = JSON.parse(stats(leaver)); const Bs = JSON.parse(before);
  assert.strictEqual((Ls.negatives || 0), (Bs.negatives || 0) + 1, 'leaving costs a negative point');
  assert.strictEqual(leaver.coins, 175, 'leaver lost the stake');
  const totalQ = qs.reduce((a, p) => a + p.coins, 0);
  const winners = qs.slice(1).filter((p) => p.st.result.myTeamWon);
  // leaver forfeited: each remaining winner gets 2 x stake, the rest of the pot stays with the house
  assert.strictEqual(totalQ, 800 - (winners.length ? (4 * 25 - winners.length * 50) : 100) , 'forfeit accounting: ' + totalQ);
  // the leaver may join a new game at once
  leaver.tx({ type: 'hokm_join', stake: 10 });
  assert.ok(leaver.last('hokm_queued'));
  leaver.tx({ type: 'hokm_leave_queue' });
  console.log('2 ok: forfeit — AI finishes, negative point, leaver can requeue');

  // ---- 3. friend room, free: bots fill, nothing is paid or recorded ----
  const H = new P(7731, 'Host'), G = new P(7732, 'Guest');
  await sleep(20);
  const hStats = stats(H), gStats = stats(G);
  H.tx({ type: 'hokm_create_room', stake: 0 });
  const room = H.last('hokm_room').room;
  assert.ok(room && room.code.length === 6 && room.members.length === 1 && room.stake === 0);
  H.tx({ type: 'hokm_join', stake: 10 }); assert.ok(/اتاق/.test(H.last('error').error), 'cannot queue while in a room');
  G.tx({ type: 'hokm_join_room', code: 'ZZZZZZ' }); assert.ok(G.last('error'));
  G.tx({ type: 'hokm_join_room', code: room.code.toLowerCase() });
  assert.strictEqual(H.last('hokm_room').room.members.length, 2);
  assert.strictEqual(G.last('hokm_room').room.members.find((m) => m.userId === G.uid).seat, 2, 'friend sits opposite the host');
  G.tx({ type: 'hokm_start_room' }); assert.ok(/میزبان/.test(G.last('error').error), 'only the host starts');
  H.auto = G.auto = true;
  H.tx({ type: 'hokm_start_room' });
  assert.strictEqual(H.last('hokm_room').reason, 'started');
  assert.strictEqual(G.last('hokm_room').reason, 'started');
  await waitFor(() => H.last('hokm_state') && G.last('hokm_state'));
  assert.strictEqual(H.st.seats.filter((s) => s.isBot).length, 2);
  assert.ok(H.st.free && H.st.priv);
  await waitFor(() => H.st.phase === 'finished' && G.st.phase === 'finished', 30000);
  await sleep(30);
  assert.strictEqual(H.coins, 200); assert.strictEqual(G.coins, 200);
  assert.strictEqual(stats(H), hStats); assert.strictEqual(stats(G), gStats, 'free friend match records nothing');
  console.log('3 ok: free friend room with bots');

  // ---- 4. staked friend room: needs four, charged at start, not in stats ----
  const R = [41, 42, 43, 44].map((i) => new P(7700 + i, 'R' + i));
  await sleep(20);
  R[0].tx({ type: 'hokm_create_room', stake: 25 });
  const rc = R[0].last('hokm_room').room.code;
  R[1].tx({ type: 'hokm_join_room', code: rc }); R[2].tx({ type: 'hokm_join_room', code: rc });
  R[0].tx({ type: 'hokm_start_room' });
  assert.ok(/چهار/.test(R[0].last('error').error), 'staked room cannot start with bots');
  R.forEach((p) => assert.strictEqual(p.coins, 200));
  R[3].tx({ type: 'hokm_leave_room' }); // (not in it yet — harmless)
  const rStats = R.map(stats);
  R.forEach((p) => { p.auto = true; });
  R[3].tx({ type: 'hokm_join_room', code: rc });
  await waitFor(() => R.every((p) => p.last('hokm_state')));
  R.forEach((p) => assert.strictEqual(p.coins, 175));
  assert.ok(R.every((p) => p.st.seats.every((s) => !s.isBot)));
  await waitFor(() => R.every((p) => p.st.phase === 'finished'), 30000);
  await sleep(50);
  assert.strictEqual(R.reduce((a, p) => a + p.coins, 0), 800);
  assert.deepStrictEqual(R.map(stats), rStats, 'friend matches never touch public stats');
  console.log('4 ok: staked friend room (4 humans, charged, unrecorded)');

  // ---- 5. room housekeeping: leaving passes the host role; closing frees everybody ----
  const A = new P(7761, 'A'), B = new P(7762, 'B'); await sleep(20);
  A.tx({ type: 'hokm_create_room', stake: 0 });
  const code5 = A.last('hokm_room').room.code;
  B.tx({ type: 'hokm_join_room', code: code5 });
  A.tx({ type: 'hokm_leave_room' });
  assert.strictEqual(A.last('hokm_room').room, null);
  assert.strictEqual(B.last('hokm_room').room.hostId, B.uid, 'host passed to B');
  B.tx({ type: 'hokm_leave_room' });
  assert.strictEqual(B.last('hokm_room').room, null);
  A.tx({ type: 'hokm_join_room', code: code5 }); assert.ok(A.last('error'), 'room is gone');
  // closing the socket leaves the room
  A.tx({ type: 'hokm_create_room', stake: 0 });
  const code6 = A.last('hokm_room').room.code;
  B.tx({ type: 'hokm_join_room', code: code6 });
  A.sock.close(1006);
  assert.strictEqual(B.last('hokm_room').room.hostId, A.uid, 'a host who only closed the app keeps the open room');
  B.sock.close(1006);   // a plain member leaves with the connection; the host stays until the room expires
  console.log('5 ok: room host handover, host keeps the room while away');

  // ---- 5b. Telegram nudges to an absent host (numeric chat ids only) ----
  tgSent.length = 0;
  const HostP = new P(7771, 'Host'), G1 = new P(7772, 'Mehrdad'), G2 = new P(7773, 'Sara'), G3 = new P(7774, 'Nima'); await sleep(20);
  HostP.tx({ type: 'hokm_create_room', stake: 10 });
  const codeN = HostP.last('hokm_room').room.code;
  G1.tx({ type: 'hokm_join_room', code: codeN });
  await sleep(30);
  assert.strictEqual(tgSent.length, 0, 'host is watching: no Telegram message');
  HostP.sock.close(1006); await sleep(10);
  assert.ok(G1.last('hokm_room').room && G1.last('hokm_room').room.hostId === HostP.uid, 'room stays open for the absent host');
  G2.tx({ type: 'hokm_join_room', code: codeN }); await sleep(30);
  assert.strictEqual(tgSent.length, 1, 'one message when a friend joins an absent host');
  assert.strictEqual(String(tgSent[0].chat_id), '7771');
  assert.ok(/Sara/.test(tgSent[0].text) && /۳ از ۴/.test(tgSent[0].text), tgSent[0].text);
  assert.ok(tgSent[0].reply_markup === undefined || /اتاق/.test(JSON.stringify(tgSent[0].reply_markup)));
  G3.tx({ type: 'hokm_join_room', code: codeN }); await sleep(30);
  assert.ok(/پر شد/.test(tgSent[tgSent.length - 1].text), 'room-full message: ' + tgSent[tgSent.length - 1].text);
  assert.ok(!G1.last('hokm_state'), 'nothing starts (and nobody is charged) while the host is away');
  assert.strictEqual(G1.coins, 200);
  [G1, G2, G3].forEach((p) => { p.auto = true; });
  HostP.connect(); HostP.auto = true;
  await waitFor(() => [HostP, G1, G2, G3].every((p) => p.last('hokm_state')), 4000);
  [HostP, G1, G2, G3].forEach((p) => assert.strictEqual(p.st.stake, 10));
  assert.strictEqual(G1.coins, 190, 'charged once the host is back');
  console.log('5b ok: Telegram nudges to an absent host, room waits and auto-starts on return');
  [HostP, G1, G2, G3].forEach((p) => { p.auto = false; p.tx({ type: 'hokm_leave' }); });
  await sleep(50);

  // ---- 5c. backgammon: a friend knocks while the host's app is closed ----
  tgSent.length = 0;
  const NH = new P(7781, 'NHost'), NG = new P(7782, 'NGuest'); await sleep(20);
  NH.tx({ type: 'nardi_create_room', stake: 10 });
  const ncode = (NH.last('nardi_room') || {}).room && NH.last('nardi_room').room.code;
  assert.ok(ncode, 'nardi room created');
  NH.sock.close(1006); await sleep(10);
  NG.tx({ type: 'nardi_join_room', code: ncode }); await sleep(30);
  assert.ok(/تلگرام/.test(NG.last('error').error), 'guest is told the host was messaged: ' + NG.last('error').error);
  assert.strictEqual(tgSent.length, 1);
  assert.strictEqual(String(tgSent[0].chat_id), '7781');
  assert.ok(/NGuest/.test(tgSent[0].text) && /تخته/.test(tgSent[0].text), tgSent[0].text);
  NG.tx({ type: 'nardi_join_room', code: ncode }); await sleep(30);
  assert.strictEqual(tgSent.length, 1, 'knock is rate limited (no spam)');
  console.log('5c ok: backgammon knock reaches an absent host once');

  // ---- 6. disconnect + reconnect keeps the seat; a long absence forfeits ----
  const D = [51, 52, 53, 54].map((i) => new P(7700 + i, 'D' + i)); await sleep(20);
  D.forEach((p) => { p.auto = true; p.tx({ type: 'hokm_join', stake: 10 }); });
  await waitFor(() => D.every((p) => p.last('hokm_state')) && D[0].st.phase === 'play');
  const seat0 = D[0].st.mySeat;
  D[0].auto = false;
  D[0].sock.close(1006);
  await waitFor(() => D[1].st.seats[seat0].connected === false, 2000);
  D[0].connect(); D[0].auto = true;
  await waitFor(() => D[0].last('hokm_state') && D[0].st.seats[seat0].connected, 2000);
  assert.strictEqual(D[0].st.mySeat, seat0, 'same seat after reconnect');
  assert.ok(D[0].st.hand.length > 0 || D[0].st.phase !== 'play', 'got the hand back');
  D[0].tx({ type: 'hokm_play', id: 1 }); // harmless (maybe not mine / not turn)
  D[1].auto = false; D[1].sock.close(1006);
  await sleep(900); // forfeitMs = 500
  const live = D.filter((p, i) => i !== 1);
  live.forEach((p) => { p.auto = true; });
  await waitFor(() => live.every((p) => p.st.phase === 'finished'), 30000);
  await sleep(50);
  assert.strictEqual(D.reduce((a, p) => a + p.coins, 0) <= 800, true);
  console.log('6 ok: reconnect keeps the seat, long absence forfeits');

  console.log('hokm-server.test.js: all tests passed');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
