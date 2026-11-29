// Wheel tests: one spin per user per day, prize only 0/25/50,
// decided by the server, auth required.
// Run: node test/wheel.test.js  (spawns the server itself on PORT 3104)
const { spawn } = require('child_process');
const crypto = require('crypto');
const assert = require('assert');

const PORT = 3104;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'test-token-123';

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function makeInitData(tgId) {
  const user = JSON.stringify({ id: tgId, first_name: 'Test' });
  const authDate = Math.floor(Date.now() / 1000);
  const pairs = [`auth_date=${authDate}`, `user=${user}`];
  const dataCheckString = pairs.slice().sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(TOKEN).digest();
  const hash = crypto.createHmac('sha256', secret).update(dataCheckString).digest('hex');
  return new URLSearchParams({ auth_date: String(authDate), user, hash }).toString();
}

async function call(path, initData, method = 'GET') {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': initData || '' },
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

async function main() {
  const serverProc = spawn('node', ['server.js'], {
    cwd: __dirname + '/..',
    env: {
      ...process.env, PORT: String(PORT), ALLOW_GUEST: 'false',
      TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ADMIN_IDS: '704758220',
    },
    stdio: 'pipe',
  });
  serverProc.stdout.on('data', (d) => process.stdout.write('[server] ' + d));
  serverProc.stderr.on('data', (d) => process.stdout.write('[server:err] ' + d));
  await sleep(1500);
  try {
    // 1. No auth -> 401.
    let r = await call('/api/wheel/status', '');
    assert.strictEqual(r.status, 401, 'wheel without auth must be 401');
    console.log('ok (1) no auth -> 401');

    // 2. Fresh user: not spun yet.
    const init = makeInitData(555666777);
    r = await call('/api/wheel/status', init);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.spun, false);
    assert.strictEqual(r.json.coins, 1000);
    console.log('ok (2) fresh user: not spun, 1000 coins');

    // 3. Spin: prize is only ever 0, 25 or 50; coins move by exactly prize.
    r = await call('/api/wheel/spin', init, 'POST');
    assert.strictEqual(r.status, 200);
    assert.ok([0, 25, 50].includes(r.json.prize), 'prize must be 0/25/50, got ' + r.json.prize);
    assert.strictEqual(r.json.coins, 1000 + r.json.prize);
    console.log('ok (3) spin: prize=' + r.json.prize + ', coins=' + r.json.coins);

    // 4. Second spin the same day: same prize, no extra coins.
    const first = r.json;
    r = await call('/api/wheel/spin', init, 'POST');
    assert.strictEqual(r.json.alreadySpun, true);
    assert.strictEqual(r.json.prize, first.prize);
    assert.strictEqual(r.json.coins, first.coins);
    console.log('ok (4) second spin same day: alreadySpun, no extra coins');

    // 5. Another user is independent and also only gets 0/25/50.
    const init2 = makeInitData(999888777);
    r = await call('/api/wheel/spin', init2, 'POST');
    assert.ok([0, 25, 50].includes(r.json.prize));
    assert.strictEqual(r.json.coins, 1000 + r.json.prize);
    console.log('ok (5) second user independent, prize=' + r.json.prize);

    // 6. Distribution sanity: 60 fresh users, every prize in {0,25,50}.
    let wins = 0;
    for (let i = 0; i < 60; i++) {
      const ri = await call('/api/wheel/spin', makeInitData(700000000 + i), 'POST');
      assert.ok([0, 25, 50].includes(ri.json.prize));
      if (ri.json.prize > 0) wins++;
    }
    assert.ok(wins < 30, 'win rate should be ~10%, got ' + wins + '/60');
    console.log('ok (6) 60 fresh spins: ' + wins + ' wins (~10% expected), all prizes in {0,25,50}');

    console.log('wheel.test.js: all 6 tests passed');
    serverProc.kill();
    process.exit(0);
  } catch (e) {
    console.error('wheel.test.js: FAILED —', e.message);
    serverProc.kill();
    process.exit(1);
  }
}

main();
