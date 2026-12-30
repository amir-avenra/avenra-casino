// Integration test: crash PAGE protocol flow (test copy only,
// CASINO_LEDGER_TEST=1). Simulates exactly what the wired crash page
// sends/receives: crash_watch probe on view open, crash_bet with
// autoCashAt, crash_cashout (+ duplicate), crash_cancel, crash_unwatch /
// re-watch on leave/return, commitment before round, revealed seed after
// crash, ledger balance in coins, emergency stop rejection. Also static
// checks on the page itself: server-mode wiring present, fairness line
// hidden by default, local demo intact for flag-off, player names escaped,
// full-face card threshold (1px) untouched. Flag-off server answers
// {enabled:false} so the page keeps the local demo.
// Deterministic rounds via CRASH_TEST_SEEDS (test-flag branch only):
//   crash-test-seed-0 -> x5.10 (auto cash-out win), seed-1 -> x1.04 (loss).
// Test/mock only; no real money, no Telegram.
'use strict';
process.env.CASINO_LEDGER_TEST = '1';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('../casino/node_modules/ws');
const ledger = require('../casino/src/ledger-test');
const { commitmentOf } = require('../casino/src/crash');

const ROOT = path.join(__dirname, '..');
const SVC = 'http://127.0.0.1:18794';
const CASINO = 'ws://127.0.0.1:13015/ws';
const CASINO_OFF = 'ws://127.0.0.1:13016/ws';
const perGame = {};
let game = 'page-static';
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
    await api('POST', '/wallet/bind', { user_id: uid, wallet_address: 'MOCK_W_P' + seq });
    const dep = await api('POST', '/deposit/mock', {
      user_id: uid, amount_cents: fundCents,
      client_request_id: 'dep-p' + seq, tx_hash: 'mocktx-p' + seq,
    });
    assert(dep.status === 'confirmed', 'mock deposit ' + fundCents + ' confirmed');
  }
  return c;
}
const bal = async (c) => (await api('GET', `/balance?user_id=${ledger.ledgerUserId(c.auth.userId)}`));

function staticChecks() {
  const html = fs.readFileSync(path.join(ROOT, 'casino/public/casino-mini-app.html'), 'utf8');
  assert(html.includes('class="crash-fair hidden" id="crashFair"'),
    'fairness line present and hidden by default (demo unchanged)');
  assert(html.includes('crSend({ type: "crash_watch" })'), 'page probes with crash_watch on view open');
  assert(html.includes('type: "crash_bet", stake: CR.bet, autoCashAt'), 'page sends crash_bet with stake + autoCashAt');
  assert(html.includes('crSend({ type: "crash_cancel" })'), 'page sends crash_cancel');
  assert(html.includes('crSend({ type: "crash_cashout" })'), 'page sends crash_cashout');
  assert(html.includes('crSend({ type: "crash_unwatch" })'), 'page unwatches on leaving the view');
  assert(html.includes('st.enabled === false'), 'flag-off answer keeps the local demo');
  assert(html.includes('crShortHash(st.commitment)'), 'page shows commitment hash before the round');
  assert(html.includes('crShortHash(st.seed)'), 'page shows revealed seed after crash');
  assert(html.includes('nm.textContent = b.name'), 'server player names rendered via textContent (escaped)');
  const serverBlock = html.slice(html.indexOf('real players this round'),
    html.indexOf('fairness line: commitment'));
  assert(serverBlock.length > 0 && !/innerHTML[^;]*b\.name/.test(serverBlock),
    'no innerHTML with server player name in server render block');
  assert(html.includes('function crNewCrashPoint()') && html.includes('changeBalance(-CR.bet'),
    'local demo code intact for flag-off');
  assert(html.includes('@container (min-width:1px)') && !html.includes('@container (min-width:38px)'),
    'full-face card threshold 1px untouched');
}

async function main() {
  staticChecks();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'casino-crash-page-'));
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
      env: { ...process.env, CASINO_LEDGER_TEST: '1', CASINO_LEDGER_TEST_PORT: '18794', CASINO_LEDGER_TEST_DB: path.join(tmp, 'ledger.db') },
    });
    await waitHttp(SVC + '/health', 'ledger service');
    const casinoEnv = { ...process.env, ALLOW_GUEST: 'true' };
    delete casinoEnv.TELEGRAM_BOT_TOKEN;
    spawnChild('node', ['server.js'], {
      label: 'casino-wired', cwd: path.join(ROOT, 'casino'),
      env: {
        ...casinoEnv, PORT: '13015', DATA_DIR: path.join(tmp, 'data-wired'),
        CASINO_LEDGER_TEST: '1', CASINO_LEDGER_TEST_URL: SVC,
        CRASH_TEST_WAIT_MS: '2500', CRASH_TEST_CRASHED_MS: '800',
        CRASH_TEST_GROWTH: '1', CRASH_TEST_SEEDS: 'crash-test-seed-0,crash-test-seed-1',
      },
    });
    await waitHttp('http://127.0.0.1:13015/health', 'wired casino');
    const offEnv = { ...casinoEnv, PORT: '13016', DATA_DIR: path.join(tmp, 'data-off') };
    delete offEnv.CASINO_LEDGER_TEST;
    spawnChild('node', ['server.js'], {
      label: 'casino-off', cwd: path.join(ROOT, 'casino'), env: offEnv,
    });
    await waitHttp('http://127.0.0.1:13016/health', 'off casino');

    // ---------- page flow: probe, auto cash-out win, duplicate ----------
    game = 'page-flow';
    const A = await guest(null, 100);
    A.send({ type: 'crash_watch' }); // page opening the crash view
    const st1 = await A.waitFor((m) => m.type === 'crash_state' && m.crash.enabled === true, 'probe answer');
    assert(st1.crash.roundId === 1 && st1.crash.phase === 'waiting', 'page sees round 1 waiting');
    assert(/^[0-9a-f]{64}$/.test(st1.crash.commitment), 'commitment hash for fairness line');
    assert(st1.crash.seed === null && st1.crash.crashPoint === null, 'seed hidden before crash');
    assert(st1.coins === 100, 'page balance from ledger = 100');
    assert(typeof st1.crash.growth === 'number' && typeof st1.crash.serverNow === 'number' &&
      typeof st1.crash.startedAt === 'number', 'interpolation fields present (growth/serverNow/startedAt)');
    const commitment1 = st1.crash.commitment;
    A.send({ type: 'crash_bet', stake: 25, autoCashAt: 2 }); // page bet button + auto input
    const betOk = await A.waitFor((m) => m.type === 'crash_bet_ok', 'bet ok');
    assert(betOk.bet.stake === 25 && betOk.bet.autoCashAt === 2 && betOk.coins === 75,
      'bet held, page balance 75');
    const cashed = await A.waitFor((m) => m.type === 'crash_state' && m.crash.myBet &&
      m.crash.myBet.status === 'cashed', 'auto cash-out state');
    assert(cashed.crash.myBet.cashMult === 2 && cashed.crash.myBet.payout === 50,
      'auto cash-out x2.00 payout 50 in state');
    const coinsMsg = await A.waitFor((m) => m.type === 'coins' && m.coins === 125, 'coins after settle');
    assert(coinsMsg.coins === 125, 'page balance 125 after auto cash-out');
    A.send({ type: 'crash_cashout' }); // duplicate tap after auto cash-out
    const dup = await A.waitFor((m) => m.type === 'crash_cashout_ok' && m.replay, 'duplicate cashout replay');
    assert(dup.payout === 50 && dup.coins === 125, 'duplicate cash-out does not double-pay');
    const crashed1 = await A.waitFor((m) => m.type === 'crash_state' && m.crash.roundId === 1 &&
      m.crash.phase === 'crashed', 'round 1 crashed');
    assert(crashed1.crash.seed === 'crash-test-seed-0' &&
      commitmentOf(crashed1.crash.seed) === commitment1, 'revealed seed matches commitment');
    assert(crashed1.crash.history[0].crashPoint === 5.1, 'history chip x5.10 for page');

    // ---------- page flow: manual bet, crash loss ----------
    await A.waitFor((m) => m.type === 'crash_state' && m.crash.roundId === 2 &&
      m.crash.phase === 'waiting', 'round 2 waiting');
    A.send({ type: 'crash_bet', stake: 50, autoCashAt: null });
    await A.waitFor((m) => m.type === 'crash_bet_ok' && m.bet.roundId === 2, 'round 2 bet ok');
    const crashed2 = await A.waitFor((m) => m.type === 'crash_state' && m.crash.roundId === 2 &&
      m.crash.phase === 'crashed', 'round 2 crashed');
    assert(crashed2.crash.crashPoint === 1.04 && crashed2.crash.myBet.status === 'crashed',
      'crash loss state for page');
    await sleep(300);
    assert((await bal(A)).balance_cents === 75, 'ledger balance 75 after loss');
    assert((await bal(A)).balances_nano.held_for_game === 0, 'nothing held after loss');

    // ---------- leave / return: unwatch then re-watch ----------
    A.send({ type: 'crash_unwatch' });
    await sleep(200);
    A.msgs.length = 0;
    A.send({ type: 'crash_watch' });
    const back = await A.waitFor((m) => m.type === 'crash_state' && m.crash.enabled === true, 're-watch state');
    assert(back.coins === 75, 're-watch returns ledger balance 75');

    // ---------- emergency stop rejects page bet ----------
    await api('POST', '/emergency-stop', { on: true, actor: 'integration-test' });
    A.msgs.length = 0;
    A.send({ type: 'crash_bet', stake: 25, autoCashAt: null });
    const stopErr = await A.waitFor((m) => m.type === 'error', 'stop error');
    assert(stopErr.error === 'بازی موقتاً متوقف است', 'emergency stop rejects page bet');
    assert((await bal(A)).balance_cents === 75, 'stop: balance unchanged');
    await api('POST', '/emergency-stop', { on: false, actor: 'integration-test' });

    // ---------- cancel before start refunds ----------
    A.msgs.length = 0;
    await A.waitFor((m) => m.type === 'crash_state' && m.crash.phase === 'waiting', 'waiting for cancel', 15000);
    A.send({ type: 'crash_bet', stake: 25, autoCashAt: null });
    await A.waitFor((m) => m.type === 'crash_bet_ok', 'cancel-test bet ok');
    A.send({ type: 'crash_cancel' });
    const cancelOk = await A.waitFor((m) => m.type === 'crash_cancel_ok', 'cancel ok');
    assert(cancelOk.refunded === 25 && cancelOk.coins === 75, 'cancel refunds stake, balance back to 75');
    assert((await api('GET', '/verify')).problems.length === 0, 'ledger verify clean');
    A.close();

    // ---------- flag off: page keeps local demo ----------
    game = 'page-off';
    const C = await guest(CASINO_OFF, 0);
    assert(C.auth.coins === 200, 'flag off: play-coin start 200');
    C.send({ type: 'crash_watch' });
    const offState = await C.waitFor((m) => m.type === 'crash_state', 'off probe answer');
    assert(offState.crash.enabled === false, 'flag off: probe says disabled, demo stays');
    C.send({ type: 'crash_bet', stake: 25 });
    const offErr = await C.waitFor((m) => m.type === 'error', 'off bet error');
    assert(offErr.error === 'crash_test_disabled', 'flag off: server bet refused');
    C.close();

    const total = Object.values(perGame).reduce((a, b) => a + b, 0);
    console.log(`\nCRASH PAGE PROTOCOL: ${total} checks passed, 0 failed`, perGame);
  } finally {
    for (const c of children) { try { c.kill('SIGTERM'); } catch { /* gone */ } }
    await sleep(500);
  }
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
