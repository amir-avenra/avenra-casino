// Integration test: wired casino copy + unified-ledger test service.
// Boots both, funds two guest users via mock deposit, plays a full
// two-player penalty match to settlement through the ledger, then checks
// duplicate settlement, emergency stop, conservation, and default-off
// play-coin behavior. Test/mock only; no real money, no Telegram.
'use strict';
process.env.CASINO_LEDGER_TEST = '1'; // so ledger-test.js mapping loads enabled
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('../casino/node_modules/ws');
const ledger = require('../casino/src/ledger-test');

const ROOT = path.join(__dirname, '..');
const SVC = 'http://127.0.0.1:18791';
const CASINO = 'ws://127.0.0.1:13001/ws';
const CASINO_OFF = 'ws://127.0.0.1:13002/ws';
let checks = 0;
function assert(cond, label) {
  checks++;
  if (!cond) throw new Error('ASSERT FAILED: ' + label);
  console.log('ok -', label);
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
  lastCoins() {
    for (let i = this.msgs.length - 1; i >= 0; i--) {
      if (typeof this.msgs[i].coins === 'number') return this.msgs[i].coins;
    }
    return null;
  }
  close() { try { this.ws.close(); } catch { /* gone */ } }
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'casino-wired-'));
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
      env: { ...process.env, CASINO_LEDGER_TEST: '1', CASINO_LEDGER_TEST_PORT: '18791', CASINO_LEDGER_TEST_DB: path.join(tmp, 'ledger.db') },
    });
    await waitHttp(SVC + '/health', 'ledger service');
    const casinoEnv = { ...process.env, ALLOW_GUEST: 'true', PENALTY_RESOLVE_MS: '10', PENALTY_CHOOSE_MS: '5000' };
    delete casinoEnv.TELEGRAM_BOT_TOKEN;
    spawnChild('node', ['server.js'], {
      label: 'casino-wired', cwd: path.join(ROOT, 'casino'),
      env: { ...casinoEnv, PORT: '13001', DATA_DIR: path.join(tmp, 'data-wired'), CASINO_LEDGER_TEST: '1', CASINO_LEDGER_TEST_URL: SVC },
    });
    await waitHttp('http://127.0.0.1:13001/health', 'wired casino');

    // Two guests; displayed balance must come from the ledger (0, not the
    // 200 play-coin start balance).
    const A = new Client('A'), B = new Client('B');
    await A.connect(CASINO); await B.connect(CASINO);
    A.send({ type: 'auth', guestName: 'AliceTest' });
    B.send({ type: 'auth', guestName: 'BobTest' });
    const authA = await A.waitFor((m) => m.type === 'authed', 'auth A');
    const authB = await B.waitFor((m) => m.type === 'authed', 'auth B');
    assert(authA.coins === 0 && authB.coins === 0, 'authed coins from ledger = 0 (not 200 play coins)');

    // Fund both via mock deposit (bind mock wallet first), 100 cents each.
    for (const [auth, tag] of [[authA, 'a'], [authB, 'b']]) {
      const uid = ledger.ledgerUserId(auth.userId);
      await api('POST', '/wallet/bind', { user_id: uid, wallet_address: 'MOCK_WALLET_' + tag });
      const dep = await api('POST', '/deposit/mock', {
        user_id: uid, amount_cents: 100, client_request_id: 'dep-' + tag, tx_hash: 'mocktx-' + tag,
      });
      assert(dep.status === 'confirmed', 'mock deposit confirmed for ' + tag);
    }
    assert((await api('GET', `/balance?user_id=${ledger.ledgerUserId(authA.userId)}`)).balance_cents === 100, 'A ledger balance 100');
    assert((await api('GET', `/balance?user_id=${ledger.ledgerUserId(authB.userId)}`)).balance_cents === 100, 'B ledger balance 100');

    // Play a full two-player penalty match, stake 50. A (player 0) scores
    // every kick, B is saved every kick -> A wins early.
    for (const c of [A, B]) {
      const chosen = new Set();
      c.onMsg = (m) => {
        if (m.type !== 'penalty_state' || m.match.phase !== 'choosing') return;
        const key = m.match.matchId + ':' + m.match.kickNo;
        if (chosen.has(key)) return;
        chosen.add(key);
        const zone = m.match.myIdx === 0 ? 0 : (m.match.myRole === 'shooter' ? 0 : 1);
        c.send({ type: 'penalty_choose', zone });
      };
    }
    A.send({ type: 'penalty_join', stake: 50 });
    await A.waitFor((m) => m.type === 'penalty_queued', 'A queued');
    B.send({ type: 'penalty_join', stake: 50 });
    const startA = await A.waitFor((m) => m.type === 'penalty_state' && m.match.phase === 'choosing', 'match choosing A');
    const matchId = startA.match.matchId;
    assert(startA.coins === 50, 'A displayed coins 50 after hold (100-50)');
    const startB = await B.waitFor((m) => m.type === 'penalty_state' && m.match.phase === 'choosing', 'match choosing B');
    assert(startB.coins === 50, 'B displayed coins 50 after hold (100-50)');
    const heldA = await api('GET', `/balance?user_id=${ledger.ledgerUserId(authA.userId)}`);
    assert(heldA.balances_nano.held_for_game > 0, 'A stake held_for_game in ledger during match');

    const finA = await A.waitFor((m) => m.type === 'penalty_state' && m.match.phase === 'finished', 'match finished A', 60000);
    assert(finA.match.winner === 0, 'A won the match');
    await A.waitFor((m) => m.type === 'coins' && m.coins === 150, 'A coins 150 after settle', 10000);
    await B.waitFor((m) => m.type === 'coins' && m.coins === 50, 'B coins 50 after settle', 10000);
    assert(A.lastCoins() === 150 && B.lastCoins() === 50, 'displayed balances A=150 B=50');
    const balA = await api('GET', `/balance?user_id=${ledger.ledgerUserId(authA.userId)}`);
    const balB = await api('GET', `/balance?user_id=${ledger.ledgerUserId(authB.userId)}`);
    assert(balA.balance_cents === 150 && balB.balance_cents === 50, 'ledger balances A=150 B=50 (pot 100 to winner)');
    assert(balA.balances_nano.held_for_game === 0 && balB.balances_nano.held_for_game === 0, 'no funds left held_for_game');
    assert(balA.balance_cents + balB.balance_cents === 200, 'conservation: A+B = 200 deposited');
    assert((await api('GET', '/verify')).problems.length === 0, 'ledger verify clean after match');

    // Duplicate settlement replay must not double-pay.
    await api('POST', '/bet/settle', { bet_id: ledger.betId(matchId, authA.userId), payout_cents: 100 });
    await api('POST', '/bet/settle', { bet_id: ledger.betId(matchId, authB.userId), payout_cents: 0 });
    assert((await api('GET', `/balance?user_id=${ledger.ledgerUserId(authA.userId)}`)).balance_cents === 150, 'duplicate settle: A still 150');
    assert((await api('GET', `/balance?user_id=${ledger.ledgerUserId(authB.userId)}`)).balance_cents === 50, 'duplicate settle: B still 50');
    assert((await api('GET', '/verify')).problems.length === 0, 'ledger verify clean after duplicate settle');

    // Emergency stop blocks new bets.
    await api('POST', '/emergency-stop', { on: true, actor: 'integration-test' });
    const markA = A.msgs.length, markB = B.msgs.length;
    A.send({ type: 'penalty_join', stake: 50 });
    B.send({ type: 'penalty_join', stake: 50 });
    await A.waitFor((m) => m.type === 'penalty_dequeued', 'A dequeued by stop', 15000);
    await B.waitFor((m) => m.type === 'penalty_dequeued', 'B dequeued by stop', 15000);
    await sleep(1500);
    const newChoosing = [...A.msgs.slice(markA), ...B.msgs.slice(markB)]
      .some((m) => m.type === 'penalty_state' && m.match.phase === 'choosing');
    assert(!newChoosing, 'emergency stop: no new match started');
    assert((await api('GET', `/balance?user_id=${ledger.ledgerUserId(authA.userId)}`)).balance_cents === 150, 'stop: A balance unchanged 150');
    assert((await api('GET', `/balance?user_id=${ledger.ledgerUserId(authB.userId)}`)).balance_cents === 50, 'stop: B balance unchanged 50');
    assert((await api('GET', '/verify')).problems.length === 0, 'ledger verify clean after stop');
    await api('POST', '/emergency-stop', { on: false, actor: 'integration-test' });
    A.close(); B.close();

    // Default off: exact current play-coin behavior (200 start, bot match,
    // stake deducted from play coins, ledger never involved).
    const offEnv = { ...casinoEnv, PORT: '13002', DATA_DIR: path.join(tmp, 'data-off') };
    delete offEnv.CASINO_LEDGER_TEST;
    spawnChild('node', ['server.js'], { label: 'casino-off', cwd: path.join(ROOT, 'casino'), env: offEnv });
    await waitHttp('http://127.0.0.1:13002/health', 'default-off casino');
    const C = new Client('C');
    await C.connect(CASINO_OFF);
    C.send({ type: 'auth', guestName: 'CarolTest' });
    const authC = await C.waitFor((m) => m.type === 'authed', 'auth C');
    assert(authC.coins === 200, 'default off: authed coins = 200 play coins');
    C.send({ type: 'penalty_join', stake: 50 });
    const botState = await C.waitFor((m) => m.type === 'penalty_state' && m.match.phase === 'choosing', 'bot match choosing', 20000);
    assert(botState.coins === 150, 'default off: stake deducted from play coins (200-50)');
    C.send({ type: 'penalty_leave' });
    await C.waitFor((m) => m.type === 'coins' && m.coins === 150, 'forfeit coins 150', 10000);
    assert(true, 'default off: forfeit settled in play coins');
    C.close();

    console.log(`\nINTEGRATION PASS: ${checks} checks`);
  } finally {
    for (const c of children) { try { c.kill('SIGTERM'); } catch { /* gone */ } }
    await sleep(500);
    for (const c of children) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e.stack || e); process.exit(1); });
