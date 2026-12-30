// Integration test: server-authoritative crash wired to the unified
// ledger (test copy only, CASINO_LEDGER_TEST=1). Deterministic rounds via
// CRASH_TEST_SEEDS (honored only inside the test-flag branch):
//   crash-test-seed-0 -> crash point x5.10 (cash-out win round)
//   crash-test-seed-1 -> crash point x1.04 (crash loss round)
// Covers: commitment published before the round, seed reveal after,
// sha256(seed) === commitment, crash point re-derived from revealed seed,
// bet hold, manual + auto cash-out from house, duplicate cash-out and
// duplicate settlement never double-pay, crash settles at 0, cancel
// refunds, emergency stop blocks new bets, conservation via /verify,
// and flag-off = crash engine absent (client demo untouched).
// Test/mock only; no real money, no Telegram.
'use strict';
process.env.CASINO_LEDGER_TEST = '1';
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('../casino/node_modules/ws');
const ledger = require('../casino/src/ledger-test');
const { crashPointFromSeed, commitmentOf } = require('../casino/src/crash');

const ROOT = path.join(__dirname, '..');
const SVC = 'http://127.0.0.1:18793';
const CASINO = 'ws://127.0.0.1:13013/ws';
const CASINO_OFF = 'ws://127.0.0.1:13014/ws';
const perGame = {};
let game = 'crash';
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
    await api('POST', '/wallet/bind', { user_id: uid, wallet_address: 'MOCK_W_C' + seq });
    const dep = await api('POST', '/deposit/mock', {
      user_id: uid, amount_cents: fundCents,
      client_request_id: 'dep-c' + seq, tx_hash: 'mocktx-c' + seq,
    });
    assert(dep.status === 'confirmed', 'mock deposit ' + fundCents + ' confirmed');
  }
  return c;
}
const bal = async (c) => (await api('GET', `/balance?user_id=${ledger.ledgerUserId(c.auth.userId)}`));
async function verifyClean(label) {
  assert((await api('GET', '/verify')).problems.length === 0, 'ledger verify clean: ' + label);
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'casino-crash-wired-'));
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
      env: { ...process.env, CASINO_LEDGER_TEST: '1', CASINO_LEDGER_TEST_PORT: '18793', CASINO_LEDGER_TEST_DB: path.join(tmp, 'ledger.db') },
    });
    await waitHttp(SVC + '/health', 'ledger service');
    const casinoEnv = { ...process.env, ALLOW_GUEST: 'true' };
    delete casinoEnv.TELEGRAM_BOT_TOKEN;
    spawnChild('node', ['server.js'], {
      label: 'casino-wired', cwd: path.join(ROOT, 'casino'),
      env: {
        ...casinoEnv, PORT: '13013', DATA_DIR: path.join(tmp, 'data-wired'),
        CASINO_LEDGER_TEST: '1', CASINO_LEDGER_TEST_URL: SVC,
        CRASH_TEST_WAIT_MS: '2500', CRASH_TEST_CRASHED_MS: '800',
        CRASH_TEST_GROWTH: '1', CRASH_TEST_SEEDS: 'crash-test-seed-0,crash-test-seed-1',
      },
    });
    await waitHttp('http://127.0.0.1:13013/health', 'wired casino');
    const offEnv = { ...casinoEnv, PORT: '13014', DATA_DIR: path.join(tmp, 'data-off') };
    delete offEnv.CASINO_LEDGER_TEST;
    spawnChild('node', ['server.js'], {
      label: 'casino-off', cwd: path.join(ROOT, 'casino'), env: offEnv,
    });
    await waitHttp('http://127.0.0.1:13014/health', 'off casino');

    // ---------- round 1: cash-out win (manual + auto) ----------
    const A = await guest(null, 100), B = await guest(null, 100);
    assert(A.auth.coins === 0, 'authed coins from ledger = 0');
    A.send({ type: 'crash_watch' }); B.send({ type: 'crash_watch' });
    const st1 = await A.waitFor((m) => m.type === 'crash_state' && m.crash.roundId === 1 && m.crash.phase === 'waiting', 'round 1 waiting');
    assert(/^[0-9a-f]{64}$/.test(st1.crash.commitment), 'commitment hash published before round');
    assert(st1.crash.seed === null && st1.crash.crashPoint === null, 'seed/crash point hidden before crash');
    const commitment1 = st1.crash.commitment;
    A.send({ type: 'crash_bet', stake: 50 });
    const betOk = await A.waitFor((m) => m.type === 'crash_bet_ok', 'A bet ok');
    assert(new RegExp(`^crash:1:${A.auth.userId}:\\d+$`).test(betOk.bet.betId), 'bet_id crash:1:<user>:<attempt>');
    assert(betOk.coins === 50, 'A displayed 50 after hold');
    B.send({ type: 'crash_bet', stake: 25, autoCashAt: 2 });
    await B.waitFor((m) => m.type === 'crash_bet_ok', 'B bet ok');
    assert((await bal(A)).balances_nano.held_for_game > 0, 'A stake held_for_game');
    await A.waitFor((m) => m.type === 'crash_state' && m.crash.roundId === 1 && m.crash.phase === 'running' && m.crash.multiplier >= 1.5, 'round 1 running x1.5');
    A.send({ type: 'crash_cashout' });
    const cash = await A.waitFor((m) => m.type === 'crash_cashout_ok', 'A cashout ok');
    assert(cash.cashMult >= 1.5 && cash.payout === Math.floor(50 * cash.cashMult), 'A payout = floor(50 x mult)');
    assert(cash.coins === 50 + cash.payout, 'A coins = 50 + payout (house paid profit)');
    A.send({ type: 'crash_cashout' });
    const cash2 = await A.waitFor((m) => m.type === 'crash_cashout_ok' && m.replay, 'A duplicate cashout replay');
    assert(cash2.payout === cash.payout && cash2.coins === cash.coins, 'duplicate cash-out does not double-pay');
    const crashed1 = await A.waitFor((m) => m.type === 'crash_state' && m.crash.roundId === 1 && m.crash.phase === 'crashed', 'round 1 crashed');
    assert(crashed1.crash.crashPoint === 5.1, 'round 1 crash point x5.10');
    assert(crashed1.crash.seed === 'crash-test-seed-0', 'seed revealed after crash');
    assert(commitmentOf(crashed1.crash.seed) === commitment1, 'sha256(revealed seed) === commitment');
    assert(crashPointFromSeed(crashed1.crash.seed) === crashed1.crash.crashPoint, 'crash point re-derived from revealed seed');
    await sleep(300); // auto cash-out settlement lands
    assert((await bal(B)).balance_cents === 125, 'B auto cash-out x2.00: 100-25+50=125');
    assert((await bal(A)).balance_cents === 50 + cash.payout, 'A ledger balance after win');
    assert((await bal(A)).balances_nano.held_for_game === 0 && (await bal(B)).balances_nano.held_for_game === 0, 'nothing left held after round 1');
    await api('POST', '/bet/settle', { bet_id: betOk.bet.betId, payout_cents: cash.payout });
    assert((await bal(A)).balance_cents === 50 + cash.payout, 'duplicate settle does not double-pay');
    await verifyClean('crash round 1');

    // ---------- round 2: crash loss ----------
    const aBefore = (await bal(A)).balance_cents;
    await A.waitFor((m) => m.type === 'crash_state' && m.crash.roundId === 2 && m.crash.phase === 'waiting', 'round 2 waiting');
    A.send({ type: 'crash_bet', stake: 50 });
    await A.waitFor((m) => m.type === 'crash_bet_ok' && m.bet.roundId === 2, 'A round 2 bet ok');
    const crashed2 = await A.waitFor((m) => m.type === 'crash_state' && m.crash.roundId === 2 && m.crash.phase === 'crashed', 'round 2 crashed');
    assert(crashed2.crash.crashPoint === 1.04, 'round 2 crash point x1.04');
    assert(commitmentOf(crashed2.crash.seed) === crashed2.crash.commitment, 'round 2 commitment matches revealed seed');
    await sleep(300);
    assert((await bal(A)).balance_cents === aBefore - 50, 'crash loss: stake settled to house');
    assert((await bal(A)).balances_nano.held_for_game === 0, 'nothing left held after loss');
    await verifyClean('crash round 2');

    // ---------- emergency stop blocks new bets ----------
    await api('POST', '/emergency-stop', { on: true, actor: 'integration-test' });
    const aStopped = (await bal(A)).balance_cents;
    A.msgs.length = 0;
    A.send({ type: 'crash_bet', stake: 25 });
    const stopErr = await A.waitFor((m) => m.type === 'error', 'stop error');
    assert(stopErr.error === 'بازی موقتاً متوقف است', 'emergency stop rejects new crash bet');
    assert((await bal(A)).balance_cents === aStopped, 'stop: balance unchanged');
    await api('POST', '/emergency-stop', { on: false, actor: 'integration-test' });

    // ---------- cancel before start refunds ----------
    A.msgs.length = 0;
    await A.waitFor((m) => m.type === 'crash_state' && m.crash.phase === 'waiting', 'waiting for cancel test', 15000);
    const aCancelBefore = (await bal(A)).balance_cents;
    A.send({ type: 'crash_bet', stake: 25 });
    const cancelBet = await A.waitFor((m) => m.type === 'crash_bet_ok', 'cancel-test bet ok');
    A.send({ type: 'crash_cancel' });
    const cancelOk = await A.waitFor((m) => m.type === 'crash_cancel_ok', 'cancel ok');
    assert(cancelOk.refunded === 25 && cancelOk.coins === aCancelBefore, 'cancel refunds stake in full');
    assert((await bal(A)).balances_nano.held_for_game === 0, 'nothing held after cancel');
    // Regression (Amir phone test): re-bet after cancel in the same round
    // must hold again under a fresh bet_id, not replay the refunded hold.
    A.msgs.length = 0;
    A.send({ type: 'crash_bet', stake: 25 });
    const reBet = await A.waitFor((m) => m.type === 'crash_bet_ok', 're-bet after cancel ok');
    assert(reBet.bet.betId !== cancelBet.bet.betId, 're-bet after cancel gets fresh bet_id');
    assert(reBet.coins === aCancelBefore - 25, 're-bet after cancel deducts balance again');
    assert((await bal(A)).balances_nano.held_for_game > 0, 're-bet stake held_for_game');
    const reCrashed = await A.waitFor((m) => m.type === 'crash_state' && m.crash.roundId === reBet.bet.roundId && m.crash.phase === 'crashed', 're-bet round crashed', 20000);
    await sleep(300);
    assert((await bal(A)).balance_cents === aCancelBefore - 25, 're-bet settles at crash: stake to house, no free bet');
    assert((await bal(A)).balances_nano.held_for_game === 0, 'nothing held after re-bet settlement');
    await verifyClean('crash cancel + re-bet');
    A.close(); B.close();

    // ---------- flag off: engine absent, client demo untouched ----------
    game = 'crash-off';
    const C = await guest(CASINO_OFF, 0);
    assert(C.auth.coins === 200, 'flag off: play-coin start 200');
    C.send({ type: 'crash_watch' });
    const offState = await C.waitFor((m) => m.type === 'crash_state', 'off crash state');
    assert(offState.crash.enabled === false, 'flag off: crash engine disabled');
    C.send({ type: 'crash_bet', stake: 25 });
    const offErr = await C.waitFor((m) => m.type === 'error', 'off bet error');
    assert(offErr.error === 'crash_test_disabled', 'flag off: server crash bet refused');
    C.close();

    const total = Object.values(perGame).reduce((a, b) => a + b, 0);
    console.log(`\nCRASH INTEGRATION: ${total} checks passed, 0 failed`, perGame);
  } finally {
    for (const c of children) { try { c.kill('SIGTERM'); } catch { /* gone */ } }
    await sleep(500);
  }
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
