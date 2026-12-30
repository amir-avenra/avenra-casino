// Smoke test for the casino payment TEST stack (mock only).
// Checks: casino health, ledger health, Amir test balance, WS auth with a
// locally-signed initData (needs TELEGRAM_BOT_TOKEN from .env.test or env),
// crash_watch enabled, one 10-cent crash bet held in the ledger, then
// cancel/cash-out/crash resolution, and ledger /verify clean.
// Run from package root after start-test.sh:  node tools/smoke-test.js
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require(path.join(__dirname, '..', 'casino', 'node_modules', 'ws'));

const CASINO = 'http://127.0.0.1:13101';
const LEDGER = 'http://127.0.0.1:18791';
const UID = 704758220;
let failures = 0;
const ok = (cond, label) => { console.log((cond ? 'PASS' : 'FAIL') + ' ' + label); if (!cond) failures++; };

function token() {
  if (process.env.TELEGRAM_BOT_TOKEN) return process.env.TELEGRAM_BOT_TOKEN;
  try {
    const env = fs.readFileSync(path.join(__dirname, '..', '.env.test'), 'utf8');
    const m = env.match(/^TELEGRAM_BOT_TOKEN=(.+)$/m);
    return m ? m[1].trim() : '';
  } catch { return ''; }
}
function initData(tok) {
  const pairs = {
    auth_date: String(Math.floor(Date.now() / 1000)),
    query_id: 'smoke',
    user: JSON.stringify({ id: UID, first_name: 'Rich', username: 'Iam8ich' }),
  };
  const dcs = Object.keys(pairs).sort().map((k) => `${k}=${pairs[k]}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(tok).digest();
  const hash = crypto.createHmac('sha256', secret).update(dcs).digest('hex');
  return new URLSearchParams({ ...pairs, hash }).toString();
}

(async () => {
  const ch = await (await fetch(CASINO + '/health')).json();
  ok(ch.status === 'ok', 'casino test health ok ' + JSON.stringify(ch));
  const lh = await (await fetch(LEDGER + '/health')).json();
  ok(lh.ok === true, 'ledger health ok');
  const bal = await (await fetch(`${LEDGER}/balance?user_id=${UID}`)).json();
  ok(bal.balance_cents >= 10, `Amir test balance ${bal.balance_cents} cents`);
  const before = bal.balance_cents;

  const tok = token();
  if (!tok) { console.log('SKIP ws/crash: no TELEGRAM_BOT_TOKEN in .env.test'); }
  else {
    const ws = new WebSocket('ws://127.0.0.1:13101/ws');
    const queue = []; const waiters = [];
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      const i = waiters.findIndex((w) => w.pred(m));
      if (i >= 0) waiters.splice(i, 1)[0].res(m); else queue.push(m);
    });
    const waitFor = (pred, label, ms = 45000) => new Promise((res, rej) => {
      const i = queue.findIndex(pred);
      if (i >= 0) return res(queue.splice(i, 1)[0]);
      const t = setTimeout(() => rej(new Error('timeout: ' + label)), ms);
      waiters.push({ pred, res: (m) => { clearTimeout(t); res(m); } });
    });
    await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
    ws.send(JSON.stringify({ type: 'auth', initData: initData(tok) }));
    const authed = await waitFor((m) => m.type === 'authed' || m.type === 'auth_error', 'auth');
    ok(authed.type === 'authed' && authed.coins === before,
      `ws auth as tg:${UID}, coins=${authed.coins}`);
    ws.send(JSON.stringify({ type: 'crash_watch' }));
    const st = await waitFor((m) => m.type === 'crash_state', 'crash_state');
    ok(st.crash && st.crash.enabled !== false && !!st.crash.commitment,
      `crash engine enabled, phase=${st.crash && st.crash.phase}, commitment present`);
    ws.send(JSON.stringify({ type: 'crash_bet', stake: 10, autoCashAt: 1.5 }));
    const bet = await waitFor((m) => m.type === 'crash_bet_ok' || m.type === 'error', 'crash_bet');
    ok(bet.type === 'crash_bet_ok' && bet.coins === before - 10,
      `crash bet held in ledger, coins=${bet.coins}`);
    // Resolve: cancel if still waiting, else cash out / wait for crash.
    ws.send(JSON.stringify({ type: 'crash_cancel' }));
    const resolved = await waitFor((m) =>
      m.type === 'crash_cancel_ok' || m.type === 'crash_cashout_ok' ||
      (m.type === 'crash_state' && m.crash.phase === 'crashed' &&
        (!m.crash.myBet || ['cashed', 'lost'].includes(m.crash.myBet.status))),
      'bet resolution');
    ok(true, 'crash bet resolved via ' + resolved.type);
    ws.close();
  }
  const verify = await (await fetch(LEDGER + '/verify')).json();
  ok(Array.isArray(verify.problems) && verify.problems.length === 0,
    'ledger verify clean ' + JSON.stringify(verify));
  console.log(failures === 0 ? 'SMOKE OK' : `SMOKE FAILED (${failures})`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error('SMOKE ERROR', e.message); process.exit(1); });
