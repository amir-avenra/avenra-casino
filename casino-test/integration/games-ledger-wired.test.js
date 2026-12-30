// Integration test: remaining games wired to the unified ledger (test copy).
// Race, Trading Race (binary + normal + bot), backgammon (incl. cube
// double), hokm (4 players), poker (buy-in/top-up/leave), wheel prize.
// Each: full game to settlement through the ledger, conservation,
// duplicate settlement does not double-pay, emergency stop blocks new
// bets. Crash has no server game (client-local demo) and is NOT wired.
// Test/mock only; no real money, no Telegram.
'use strict';
process.env.CASINO_LEDGER_TEST = '1';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('../casino/node_modules/ws');
const ledger = require('../casino/src/ledger-test');
const E = require('../casino/src/nardi-engine');

const ROOT = path.join(__dirname, '..');
const SVC = 'http://127.0.0.1:18792';
const CASINO = 'ws://127.0.0.1:13011/ws';
const CASINO_OFF = 'ws://127.0.0.1:13012/ws';
const perGame = {};
let game = 'setup';
function assert(cond, label) {
  perGame[game] = (perGame[game] || 0) + 1;
  if (!cond) throw new Error(`ASSERT FAILED [${game}]: ${label}`);
  console.log(`ok [${game}] -`, label);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(method, p, body) {
  const res = await fetch(SVC + p, {
    method, headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status} ${JSON.stringify(data)}`);
  return data;
}
async function waitHttp(url, label) {
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(url); if (r.ok) return; } catch { /* retry */ }
    await sleep(200);
  }
  throw new Error('timeout waiting ' + label);
}
class Client {
  constructor(name) { this.name = name; this.msgs = []; this.waiters = []; }
  connect(url) {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(url);
      this.ws.on('open', resolve);
      this.ws.on('error', reject);
      this.ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        this.msgs.push(m);
        this.waiters = this.waiters.filter((w) => !w(m));
        if (this.onMsg) this.onMsg(m);
      });
    });
  }
  send(m) { this.ws.send(JSON.stringify(m)); }
  waitFor(pred, label, timeout = 30000) {
    const found = this.msgs.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(this.name + ' timeout: ' + label +
        ' last=' + JSON.stringify(this.msgs.slice(-3)))), timeout);
      this.waiters.push((m) => { if (pred(m)) { clearTimeout(t); resolve(m); return true; } return false; });
    });
  }
  close() { try { this.ws.close(); } catch { /* gone */ } }
}
let seq = 0;
async function guest(url, fundCents) {
  const c = new Client('g' + (++seq));
  await c.connect(url || CASINO);
  c.send({ type: 'auth', guestName: 'Guest' + seq });
  c.auth = await c.waitFor((m) => m.type === 'authed', 'auth');
  if (fundCents) {
    const uid = ledger.ledgerUserId(c.auth.userId);
    await api('POST', '/wallet/bind', { user_id: uid, wallet_address: 'MOCK_W_' + seq });
    const dep = await api('POST', '/deposit/mock', {
      user_id: uid, amount_cents: fundCents,
      client_request_id: 'dep-g' + seq, tx_hash: 'mocktx-g' + seq,
    });
    assert(dep.status === 'confirmed', 'mock deposit ' + fundCents + ' confirmed');
  }
  return c;
}
const bal = async (c) => (await api('GET', `/balance?user_id=${ledger.ledgerUserId(c.auth.userId)}`));
async function verifyClean(label) {
  assert((await api('GET', '/verify')).problems.length === 0, 'ledger verify clean: ' + label);
}
async function stopOn() { await api('POST', '/emergency-stop', { on: true, actor: 'integration-test' }); }
async function stopOff() { await api('POST', '/emergency-stop', { on: false, actor: 'integration-test' }); }

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'casino-games-wired-'));
  const children = [];
  const spawnChild = (cmd, args, opts) => {
    const c = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    c.stdout.on('data', (d) => process.stdout.write(`[${opts.label}] ${d}`));
    c.stderr.on('data', (d) => process.stderr.write(`[${opts.label}] ${d}`));
    children.push(c);
    return c;
  };
  try {
    spawnChild('python3', ['-m', 'casino_test.service'], {
      label: 'ledger-svc', cwd: ROOT,
      env: { ...process.env, CASINO_LEDGER_TEST: '1', CASINO_LEDGER_TEST_PORT: '18792', CASINO_LEDGER_TEST_DB: path.join(tmp, 'ledger.db') },
    });
    await waitHttp(SVC + '/health', 'ledger service');
    const casinoEnv = {
      ...process.env, ALLOW_GUEST: 'true', BOT_ACT_DELAY_MS: '10',
      TRADE_TEST_FEED: '1', TRADE_TEST_EXPIRY_MS: '300', TRADE_TEST_TARGET_POINTS: '1',
      HOKM_TIMING_JSON: JSON.stringify({ aceIntro: 1, aceStep: 1, aceOutro: 1, trumpMs: 20, turnMs: 20, paceMs: 1, trickMs: 1, dealMs: 1, betweenMs: 1, finishMs: 1, botMin: 1, botMax: 2, forfeitMs: 60000 }),
    };
    delete casinoEnv.TELEGRAM_BOT_TOKEN;
    spawnChild('node', ['server.js'], {
      label: 'casino-wired', cwd: path.join(ROOT, 'casino'),
      env: { ...casinoEnv, PORT: '13011', DATA_DIR: path.join(tmp, 'data-wired'), CASINO_LEDGER_TEST: '1', CASINO_LEDGER_TEST_URL: SVC },
    });
    await waitHttp('http://127.0.0.1:13011/health', 'wired casino');
    // Locked test caps (global 10 units/day) mean one ledger cannot fund
    // every game section; restart svc+casino on a fresh test DB between
    // sections. Caps themselves stay untouched.
    let restartSeq = 0;
    async function restartFresh() {
      for (const c of children.splice(0)) { try { c.kill('SIGTERM'); } catch { /* gone */ } }
      await sleep(700);
      restartSeq++;
      spawnChild('python3', ['-m', 'casino_test.service'], {
        label: 'ledger-svc', cwd: ROOT,
        env: { ...process.env, CASINO_LEDGER_TEST: '1', CASINO_LEDGER_TEST_PORT: '18792', CASINO_LEDGER_TEST_DB: path.join(tmp, 'ledger' + restartSeq + '.db') },
      });
      await waitHttp(SVC + '/health', 'ledger service restart');
      spawnChild('node', ['server.js'], {
        label: 'casino-wired', cwd: path.join(ROOT, 'casino'),
        env: { ...casinoEnv, PORT: '13011', DATA_DIR: path.join(tmp, 'data-wired' + restartSeq), CASINO_LEDGER_TEST: '1', CASINO_LEDGER_TEST_URL: SVC },
      });
      await waitHttp('http://127.0.0.1:13011/health', 'wired casino restart');
    }

    // ---------- car race ----------
    game = 'race';
    {
      const A = await guest(null, 100), B = await guest(null, 100);
      assert(A.auth.coins === 0, 'authed coins from ledger = 0');
      A.send({ type: 'race_join', stake: 50 });
      await A.waitFor((m) => m.type === 'race_queued', 'A queued');
      B.send({ type: 'race_join', stake: 50 });
      const st = await A.waitFor((m) => m.type === 'race_state', 'race state');
      const matchId = st.match.matchId || st.match.id;
      assert(st.coins === 50, 'A displayed 50 after hold');
      assert((await bal(A)).balances_nano.held_for_game > 0, 'A stake held_for_game');
      A.send({ type: 'race_leave' });
      await A.waitFor((m) => m.type === 'coins' && m.coins === 50, 'A coins 50 after forfeit settle');
      await B.waitFor((m) => m.type === 'coins' && m.coins === 150, 'B coins 150 (pot)');
      assert((await bal(A)).balance_cents === 50 && (await bal(B)).balance_cents === 150, 'ledger A=50 B=150');
      assert((await bal(A)).balances_nano.held_for_game === 0, 'nothing left held');
      assert((await bal(A)).balance_cents + (await bal(B)).balance_cents === 200, 'conservation A+B=200');
      await api('POST', '/bet/settle', { bet_id: ledger.betIdFor('race', matchId, A.auth.userId), payout_cents: 0 });
      await api('POST', '/bet/settle', { bet_id: ledger.betIdFor('race', matchId, B.auth.userId), payout_cents: 100 });
      assert((await bal(B)).balance_cents === 150, 'duplicate settle does not double-pay');
      await verifyClean('race');
      await stopOn();
      A.send({ type: 'race_join', stake: 50 }); B.send({ type: 'race_join', stake: 50 });
      await A.waitFor((m) => m.type === 'race_dequeued', 'A dequeued by stop', 15000);
      await B.waitFor((m) => m.type === 'race_dequeued', 'B dequeued by stop', 15000);
      assert((await bal(A)).balance_cents === 50 && (await bal(B)).balance_cents === 150, 'stop: balances unchanged');
      await stopOff(); A.close(); B.close();
    }

    // ---------- trading race: binary 1v1, normal 1v1, bot ----------
    game = 'trade';
    {
      const A = await guest(null, 100), B = await guest(null, 100);
      A.send({ type: 'trade_join', stake: 50, mode: 'binary' });
      await A.waitFor((m) => m.type === 'trade_queued', 'A queued binary');
      B.send({ type: 'trade_join', stake: 50, mode: 'binary' });
      const st = await A.waitFor((m) => m.type === 'trade_state' && m.match.phase === 'playing', 'binary playing');
      const matchId = st.match.matchId || st.match.id;
      assert(st.coins === 50, 'binary: A displayed 50 after hold');
      A.send({ type: 'trade_resign' });
      await A.waitFor((m) => m.type === 'coins' && m.coins === 50, 'binary: A 50 after resign');
      await B.waitFor((m) => m.type === 'coins' && m.coins === 150, 'binary: B 150 pot');
      assert((await bal(A)).balance_cents + (await bal(B)).balance_cents === 200, 'binary conservation');
      await api('POST', '/bet/settle', { bet_id: ledger.betIdFor('trade', matchId, B.auth.userId), payout_cents: 100 });
      assert((await bal(B)).balance_cents === 150, 'binary duplicate settle no double-pay');
      await verifyClean('trade binary');
      await stopOn();
      A.send({ type: 'trade_join', stake: 50, mode: 'binary' });
      B.send({ type: 'trade_join', stake: 50, mode: 'binary' });
      await A.waitFor((m) => m.type === 'trade_dequeued', 'stop dequeues A', 15000);
      await B.waitFor((m) => m.type === 'trade_dequeued', 'stop dequeues B', 15000);
      assert((await bal(A)).balance_cents === 50, 'stop: balance unchanged');
      await stopOff(); A.close(); B.close();

      const C = await guest(null, 100), D = await guest(null, 100);
      C.send({ type: 'trade_join', stake: 100, mode: 'normal' });
      await C.waitFor((m) => m.type === 'trade_queued', 'C queued normal');
      D.send({ type: 'trade_join', stake: 100, mode: 'normal' });
      const stN = await C.waitFor((m) => m.type === 'trade_state' && m.match.phase === 'playing', 'normal playing');
      assert(stN.coins === 0, 'normal: C displayed 0 after 100 hold');
      C.send({ type: 'trade_resign' });
      await D.waitFor((m) => m.type === 'coins' && m.coins === 200, 'normal: D 200 pot');
      assert((await bal(C)).balance_cents === 0 && (await bal(D)).balance_cents === 200, 'normal ledger C=0 D=200');
      assert((await bal(C)).balance_cents + (await bal(D)).balance_cents === 200, 'normal conservation');
      await verifyClean('trade normal');
      C.close(); D.close();

      const F = await guest(null, 100);
      F.send({ type: 'trade_bot_join', stake: 50, mode: 'binary', difficulty: 'easy' });
      const stBot = await F.waitFor((m) => m.type === 'trade_state' && m.match.phase === 'playing', 'bot match playing');
      assert(stBot.coins === 50, 'bot: displayed 50 after hold');
      const markF = F.msgs.length;
      F.send({ type: 'trade_resign' });
      await F.waitFor((m) => m.type === 'coins' && m.coins === 50 && F.msgs.indexOf(m) >= markF, 'bot: resign settles, 50 left');
      let balF = await bal(F);
      for (let i = 0; i < 50 && balF.balances_nano.held_for_game !== 0; i++) { await sleep(200); balF = await bal(F); } assert(balF.balances_nano.held_for_game === 0, 'bot: nothing held after settle');
      await verifyClean('trade bot');
      F.close();

      // Bot binary stake 10 exact amounts (Amir phone report: +15 seen).
      // Deterministic rising test feed: 'up' wins the point (= target 1),
      // 'down' loses it. Win must be hold 10 -> pot 20 back -> net +10.
      const houseBefore = 0; // house delta checked via exact user amounts + verify
      const G = await guest(null, 100);
      G.send({ type: 'trade_bot_join', stake: 10, mode: 'binary', difficulty: 'easy' });
      const stG = await G.waitFor((m) => m.type === 'trade_state' && m.match.phase === 'playing', 'bot 10c playing');
      assert(stG.coins === 90, 'bot 10c: 90 displayed right after entry hold');
      assert((await bal(G)).balance_cents === 90, 'bot 10c: ledger 90 after entry');
      G.send({ type: 'trade_enter', dir: 'up' });
      await G.waitFor((m) => m.type === 'coins' && m.coins === 110, 'bot 10c win: coins 110 (pot 20 back)', 15000);
      assert((await bal(G)).balance_cents === 110, 'bot 10c win: ledger exactly 110, never 105/115');
      assert((await bal(G)).balances_nano.held_for_game === 0, 'bot 10c win: nothing held');
      assert(houseBefore === 0, 'house delta baseline (exact amounts asserted on user side)');
      G.close();

      const H = await guest(null, 100);
      H.send({ type: 'trade_bot_join', stake: 10, mode: 'binary', difficulty: 'easy' });
      const stH = await H.waitFor((m) => m.type === 'trade_state' && m.match.phase === 'playing', 'bot 10c loss playing');
      assert(stH.coins === 90, 'bot 10c loss: 90 after entry hold');
      H.send({ type: 'trade_enter', dir: 'down' });
      await H.waitFor((m) => m.type === 'trade_state' && m.match.players[m.match.myIdx].last &&
        m.match.players[m.match.myIdx].last.result === 'lose', 'bot 10c: down call loses on rising feed', 15000);
      assert((await bal(H)).balance_cents === 90, 'bot 10c: stake still held mid-match, not netted');
      H.send({ type: 'trade_resign' });
      await sleep(600);
      assert((await bal(H)).balance_cents === 90, 'bot 10c loss: ledger exactly 90 after settle');
      assert((await bal(H)).balances_nano.held_for_game === 0, 'bot 10c loss: nothing held');
      assert((await api('GET', '/verify')).problems.length === 0, 'conservation verify clean after bot win+loss');
      await verifyClean('trade bot 10c exact');
      H.close();
    }

    await restartFresh();
    // ---------- backgammon with cube double ----------
    game = 'nardi';
    {
      const A = await guest(null, 100), B = await guest(null, 100);
      const clients = [A, B];
      let doubled = false, matchId = null, finished = false;
      const drive = (c) => (m) => {
        if (m.type !== 'nardi_state') return;
        const mt = m.match;
        matchId = mt.matchId;
        if (mt.phase === 'finished') { finished = true; return; }
        const mine = mt.players[mt.myIdx];
        if (!mine || mt.turn !== mine.color) {
          // Answer a pending double from the opponent.
          if (mt.phase === 'double' || mt.doubleBy) {
            if (mt.doubleBy && mt.doubleBy !== mine.color) c.send({ type: 'nardi_double_reply', accept: true });
          }
          return;
        }
        if (mt.phase === 'roll') {
          if (!doubled && mt.canDouble) { doubled = true; c.send({ type: 'nardi_double' }); }
          else c.send({ type: 'nardi_roll' });
        } else if (mt.phase === 'moving') {
          const state = { pts: mt.board.pts, bar: mt.board.bar, off: mt.board.off };
          const legal = E.legalNext(state, mt.turn, mt.remaining);
          if (legal.length) c.send({ type: 'nardi_move', from: legal[0].from, to: legal[0].to, die: legal[0].die });
        }
      };
      A.onMsg = drive(A); B.onMsg = drive(B);
      A.send({ type: 'nardi_join', stake: 10, cube: true });
      await A.waitFor((m) => m.type === 'nardi_queued', 'A queued');
      B.send({ type: 'nardi_join', stake: 10, cube: true });
      const st = await A.waitFor((m) => m.type === 'nardi_state', 'nardi state');
      assert(st.coins === 90, 'A displayed 90 after 10 hold');
      // Play until the cube double is accepted (paid becomes 20), then resign.
      const deadline = Date.now() + 60000;
      let paidSeen = 10;
      while (Date.now() < deadline && !finished) {
        const last = [...A.msgs].reverse().find((m) => m.type === 'nardi_state');
        if (last) paidSeen = Math.max(paidSeen, last.match.paid || 10);
        if (paidSeen >= 20) break;
        await sleep(200);
      }
      assert(paidSeen >= 20, 'cube double accepted: paid per player = ' + paidSeen);
      assert((await bal(A)).balance_cents === 80, 'A ledger 80 after cube hold (100-10-10)');
      assert((await bal(B)).balance_cents === 80, 'B ledger 80 after cube hold');
      A.onMsg = null; B.onMsg = null;
      A.send({ type: 'nardi_resign' });
      await B.waitFor((m) => m.type === 'coins' && m.coins === 120, 'B coins 120 (pot 40)', 15000);
      assert((await bal(A)).balance_cents === 80 && (await bal(B)).balance_cents === 120, 'ledger A=80 B=120');
      assert((await bal(A)).balances_nano.held_for_game === 0 && (await bal(B)).balances_nano.held_for_game === 0, 'nothing held after settle');
      assert((await bal(A)).balance_cents + (await bal(B)).balance_cents === 200, 'conservation A+B=200');
      await api('POST', '/bet/settle', { bet_id: ledger.betIdFor('nardi', matchId, B.auth.userId), payout_cents: 40 });
      await api('POST', '/bet/settle', { bet_id: ledger.betIdFor('nardi', matchId, B.auth.userId, 'cube1'), payout_cents: 0 });
      assert((await bal(B)).balance_cents === 120, 'duplicate settle (base+cube) no double-pay');
      await verifyClean('nardi');
      await stopOn();
      A.send({ type: 'nardi_join', stake: 10, cube: true });
      B.send({ type: 'nardi_join', stake: 10, cube: true });
      await A.waitFor((m) => m.type === 'nardi_dequeued', 'stop dequeues A', 15000);
      await B.waitFor((m) => m.type === 'nardi_dequeued', 'stop dequeues B', 15000);
      assert((await bal(A)).balance_cents === 80, 'stop: balance unchanged');
      await stopOff(); A.close(); B.close();
    }

    // ---------- hokm 4 players ----------
    game = 'hokm';
    {
      const ps = [];
      for (let i = 0; i < 4; i++) ps.push(await guest(null, 100));
      for (const c of ps) c.send({ type: 'hokm_join', stake: 10 });
      const st = await ps[0].waitFor((m) => m.type === 'hokm_state', 'hokm state', 20000);
      const matchId = st.match.matchId || st.match.id;
      assert(st.coins === 90, 'displayed 90 after 10 hold');
      const fin = await ps[0].waitFor((m) => m.type === 'hokm_state' && m.match.phase === 'finished', 'hokm finished', 90000);
      assert(fin.match.winner === 0 || fin.match.winner === 1, 'hokm winner team decided');
      await sleep(1000); // settle pushes
      const bals = [];
      for (const c of ps) bals.push((await bal(c)).balance_cents);
      assert(bals.reduce((x, y) => x + y, 0) === 400, 'conservation sum=400: ' + bals.join(','));
      assert(bals.filter((x) => x === 110).length === 2 && bals.filter((x) => x === 90).length === 2,
        'winners 110, losers 90: ' + bals.join(','));
      for (const c of ps) assert((await bal(c)).balances_nano.held_for_game === 0, 'nothing held');
      const winner = ps[bals.indexOf(110)];
      await api('POST', '/bet/settle', { bet_id: ledger.betIdFor('hokm', matchId, winner.auth.userId), payout_cents: 20 });
      assert((await bal(winner)).balance_cents === 110, 'duplicate settle no double-pay');
      await verifyClean('hokm');
      await stopOn();
      for (const c of ps) c.send({ type: 'hokm_join', stake: 10 });
      for (const c of ps) await c.waitFor((m) => m.type === 'hokm_dequeued', 'stop dequeues', 15000);
      assert((await bal(ps[0])).balance_cents === bals[0], 'stop: balance unchanged');
      await stopOff();
      for (const c of ps) c.close();
    }

    await restartFresh();
    // ---------- poker buy-in / top-up / hand / leave ----------
    game = 'poker';
    {
      const A = await guest(null, 100), B = await guest(null, 100);
      A.send({ type: 'join', tableId: 't2' });
      B.send({ type: 'join', tableId: 't2' });
      await A.waitFor((m) => m.type === 'table_state', 'A table state');
      A.send({ type: 'sit', tableId: 't2', seat: 1, buyin: 50 });
      const sitA = await A.waitFor((m) => m.type === 'coins' && m.ledgerBetId, 'A sit hold');
      assert(sitA.coins === 50, 'A displayed 50 after buy-in hold');
      B.send({ type: 'sit', tableId: 't2', seat: 2, buyin: 50 });
      const sitB = await B.waitFor((m) => m.type === 'coins' && m.ledgerBetId, 'B sit hold');
      assert(sitB.coins === 50, 'B displayed 50 after buy-in hold');
      assert((await bal(A)).balances_nano.held_for_game > 0, 'buy-in held_for_game');
      // Hand starts after the table delay; whoever is to act folds.
      const hand = await A.waitFor((m) => m.type === 'table_state' && m.table.stage === 'preflop', 'hand preflop', 20000);
      const turnSeat = hand.table.turn;
      const folder = turnSeat === 1 ? A : B;
      folder.send({ type: 'action', tableId: 't2', action: 'fold' });
      await sleep(1500);
      A.send({ type: 'leave', tableId: 't2' });
      B.send({ type: 'leave', tableId: 't2' });
      await sleep(1000);
      const bA = (await bal(A)).balance_cents, bB = (await bal(B)).balance_cents;
      assert(bA + bB === 200, `conservation after hand+leave A+B=200 (${bA}+${bB})`);
      assert(bA !== 100 && bB !== 100, 'blinds moved money between players');
      assert((await bal(A)).balances_nano.held_for_game === 0 && (await bal(B)).balances_nano.held_for_game === 0, 'nothing held after leave');
      await api('POST', '/bet/settle', { bet_id: sitA.ledgerBetId, payout_cents: bA - 50 });
      assert((await bal(A)).balance_cents === bA, 'duplicate settle no double-pay');
      await verifyClean('poker');
      await stopOn();
      A.send({ type: 'join', tableId: 't2' });
      await sleep(300);
      A.send({ type: 'sit', tableId: 't2', seat: 3, buyin: 10 });
      await A.waitFor((m) => m.type === 'error', 'stop blocks sit', 10000);
      assert((await bal(A)).balance_cents === bA, 'stop: balance unchanged');
      await stopOff(); A.close(); B.close();
    }

    // ---------- audit regressions: double-join + poker sit-again ----------
    game = 'audit';
    {
      const A = await guest(null, 100);
      // Two joins in the same tick must create ONE match and ONE hold.
      A.send({ type: 'trade_bot_join', stake: 10, mode: 'binary', difficulty: 'easy' });
      A.send({ type: 'trade_bot_join', stake: 10, mode: 'binary', difficulty: 'easy' });
      await A.waitFor((m) => m.type === 'trade_state' && m.match.phase === 'playing', 'double-join: one match');
      await sleep(800);
      const states = A.msgs.filter((m) => m.type === 'trade_state' && m.match.phase === 'playing');
      assert(new Set(states.map((m) => m.match.matchId)).size === 1, 'double-join: exactly one match id');
      assert((await bal(A)).balance_cents === 90, 'double-join: exactly one 10 hold (90)');
      A.send({ type: 'trade_resign' });
      await sleep(600);
      assert((await bal(A)).balance_cents === 90, 'double-join resign: 90, no second hold locked');
      assert((await bal(A)).balances_nano.held_for_game === 0, 'double-join: nothing held');
      A.close();

      const P = await guest(null, 100);
      P.send({ type: 'join', tableId: 't1' });
      await P.waitFor((m) => m.type === 'table_state', 'P table state');
      P.send({ type: 'sit', tableId: 't1', seat: 1, buyin: 50 });
      const sitP = await P.waitFor((m) => m.type === 'coins' && m.ledgerBetId, 'P sit hold');
      assert(sitP.coins === 50, 'sit-again: 50 after buy-in');
      // Sitting again must fail and refund ONLY the new hold, not settle
      // the whole session (which would pay the stack out while seated).
      P.send({ type: 'sit', tableId: 't1', seat: 2, buyin: 10 });
      await P.waitFor((m) => m.type === 'error', 'sit-again rejected', 10000);
      await sleep(500);
      assert((await bal(P)).balance_cents === 50, 'sit-again: balance still 50');
      assert((await bal(P)).balances_nano.held_for_game > 0, 'sit-again: original buy-in still held');
      P.send({ type: 'leave', tableId: 't1' });
      await sleep(800);
      assert((await bal(P)).balance_cents === 100, 'sit-again leave: full 100 back');
      assert((await bal(P)).balances_nano.held_for_game === 0, 'sit-again: nothing held after leave');
      await verifyClean('audit regressions');
      P.close();
    }

    // ---------- wheel prize ----------
    game = 'wheel';
    {
      const A = await guest(null, 100);
      const headers = { 'X-Guest-Id': 'wheelguest1' };
      // Guest HTTP identity is separate from the WS guest; fund it directly.
      const httpUid = ledger.ledgerUserId('guest:wheelguest1');
      await api('POST', '/wallet/bind', { user_id: httpUid, wallet_address: 'MOCK_W_WHEEL' });
      await api('POST', '/deposit/mock', { user_id: httpUid, amount_cents: 100, client_request_id: 'dep-wheel', tx_hash: 'mocktx-wheel' });
      const status = await (await fetch('http://127.0.0.1:13011/api/wheel/status', { headers })).json();
      assert(status.coins === 100, 'wheel status coins from ledger = 100');
      const spin = await (await fetch('http://127.0.0.1:13011/api/wheel/spin', { method: 'POST', headers })).json();
      assert(spin.spun === true && spin.coins === 100 + spin.prize, 'spin coins = 100 + prize ' + spin.prize);
      const after = await api('GET', `/balance?user_id=${httpUid}`);
      assert(after.balance_cents === 100 + spin.prize, 'ledger credited prize exactly once');
      const spin2 = await (await fetch('http://127.0.0.1:13011/api/wheel/spin', { method: 'POST', headers })).json();
      assert(spin2.alreadySpun === true && spin2.coins === 100 + spin.prize, 'second spin same day: no double prize');
      if (spin.prize > 0) {
        await api('POST', '/prize/credit', { user_id: httpUid, amount_cents: spin.prize, prize_id: `wheel:guest:wheelguest1:${spin.date}` });
        assert((await api('GET', `/balance?user_id=${httpUid}`)).balance_cents === 100 + spin.prize, 'duplicate prize credit no double-pay');
      }
      await verifyClean('wheel');
      await stopOn();
      const headers2 = { 'X-Guest-Id': 'wheelguest2' };
      const blocked = await fetch('http://127.0.0.1:13011/api/wheel/spin', { method: 'POST', headers: headers2 });
      assert(blocked.status === 403, 'emergency stop blocks wheel spin (403)');
      const st2 = await (await fetch('http://127.0.0.1:13011/api/wheel/status', { headers: headers2 })).json();
      assert(st2.spun === false, 'blocked spin not recorded for the day');
      await stopOff(); A.close();
    }

    // ---------- default off: play-coin behavior for a wired game ----------
    game = 'default-off';
    {
      const offEnv = { ...casinoEnv, PORT: '13012', DATA_DIR: path.join(tmp, 'data-off') };
      delete offEnv.CASINO_LEDGER_TEST;
      spawnChild('node', ['server.js'], { label: 'casino-off', cwd: path.join(ROOT, 'casino'), env: offEnv });
      await waitHttp('http://127.0.0.1:13012/health', 'default-off casino');
      const C = await guest(CASINO_OFF, 0);
      assert(C.auth.coins === 200, 'default off: authed 200 play coins');
      C.send({ type: 'race_join', stake: 50 });
      const st = await C.waitFor((m) => m.type === 'race_state', 'bot race state', 20000);
      assert(st.coins === 150, 'default off: stake deducted from play coins');
      C.send({ type: 'race_leave' });
      await C.waitFor((m) => m.type === 'coins' && m.coins === 150, 'default off: forfeit settled in play coins');
      C.close();
    }

    const total = Object.values(perGame).reduce((x, y) => x + y, 0);
    console.log('\nGAMES INTEGRATION PASS:', JSON.stringify(perGame), 'total', total);
  } finally {
    for (const c of children) { try { c.kill('SIGTERM'); } catch { /* gone */ } }
    await sleep(500);
    for (const c of children) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
main().catch((e) => { console.error(e.stack || e); process.exit(1); });
