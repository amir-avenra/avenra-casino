// Admin API tests (initData signature generated the same way Telegram does).
// Run: node test/admin.test.js   (spawns the server itself on PORT 3103)
// Env used by the test: TELEGRAM_BOT_TOKEN=test-token-123,
// TELEGRAM_ADMIN_IDS=704758220, ALLOW_GUEST=true.
const { spawn } = require('child_process');
const crypto = require('crypto');
const assert = require('assert');
const WebSocket = require('ws');

const PORT = 3103;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'test-token-123';
const ADMIN_ID = 704758220;
const USER_ID = 111222333;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// Build a valid initData string for a given Telegram user id.
function makeInitData(tgId) {
  const user = JSON.stringify({ id: tgId, first_name: 'Test', username: 'testuser' });
  const authDate = Math.floor(Date.now() / 1000);
  const pairs = [`auth_date=${authDate}`, `user=${user}`];
  const dataCheckString = pairs.slice().sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(TOKEN).digest();
  const hash = crypto.createHmac('sha256', secret).update(dataCheckString).digest('hex');
  return new URLSearchParams({ auth_date: String(authDate), user, hash }).toString();
}

async function api(path, initData, method = 'GET', body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': initData || '' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

async function main() {
  const serverProc = spawn('node', ['server.js'], {
    cwd: __dirname + '/..',
    env: {
      ...process.env, PORT: String(PORT), ALLOW_GUEST: 'true',
      TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ADMIN_IDS: String(ADMIN_ID),
      TURN_SECONDS: '10',
    },
    stdio: 'pipe',
  });
  serverProc.stdout.on('data', (d) => process.stdout.write('[server] ' + d));
  serverProc.stderr.on('data', (d) => process.stdout.write('[server:err] ' + d));
  await sleep(1500);
  try {
    const adminInit = makeInitData(ADMIN_ID);
    const userInit = makeInitData(USER_ID);

    // 1. No initData -> 401.
    let r = await api('/api/admin/user?tgId=111222333', '');
    assert.strictEqual(r.status, 401, 'no initData must be 401, got ' + r.status);
    console.log('ok (1) no initData -> 401');

    // 2. Non-admin initData -> 403.
    r = await api('/api/admin/user?tgId=111222333', userInit);
    assert.strictEqual(r.status, 403, 'non-admin must be 403, got ' + r.status);
    console.log('ok (2) non-admin -> 403');

    // 3. Admin lookup: new user starts with 200 cents ($2.00), not banned.
    r = await api('/api/admin/user?tgId=' + USER_ID, adminInit);
    assert.strictEqual(r.status, 200, 'admin lookup failed: ' + JSON.stringify(r.json));
    assert.strictEqual(r.json.coins, 200);
    assert.strictEqual(r.json.banned, false);
    console.log('ok (3) admin lookup: coins=200, banned=false');

    // 4. Admin adds 500 cents ($5), then subtracts 200.
    r = await api('/api/admin/coins', adminInit, 'POST', { tgId: USER_ID, amount: 500 });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.coins, 700);
    r = await api('/api/admin/coins', adminInit, 'POST', { tgId: USER_ID, amount: -200 });
    assert.strictEqual(r.json.coins, 500);
    console.log('ok (4) add +500 then -200 -> 1300');

    // 5. Cannot drive a balance below zero.
    r = await api('/api/admin/coins', adminInit, 'POST', { tgId: USER_ID, amount: -99999 });
    assert.strictEqual(r.status, 400);
    console.log('ok (5) over-subtract rejected');

    // 6. Ban the user: lookup shows banned; a WS join attempt is rejected.
    r = await api('/api/admin/ban', adminInit, 'POST', { tgId: USER_ID, reason: 'test ban' });
    assert.strictEqual(r.status, 200);
    r = await api('/api/admin/user?tgId=' + USER_ID, adminInit);
    assert.strictEqual(r.json.banned, true);
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    const joinErr = await new Promise((resolve, reject) => {
      const to = setTimeout(() => reject(new Error('no join response')), 10000);
      ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', initData: userInit })));
      ws.on('message', (d) => {
        const m = JSON.parse(d.toString());
        if (m.type === 'authed') {
          assert.strictEqual(m.banned, true, 'authed must flag banned');
          ws.send(JSON.stringify({ type: 'join', tableId: 't1' }));
        }
        if (m.type === 'error') { clearTimeout(to); resolve(m.error); }
      });
      ws.on('error', reject);
    });
    assert.ok(joinErr.includes('مسدود'), 'banned join must be rejected, got: ' + joinErr);
    ws.close();
    console.log('ok (6) banned user cannot join a table');

    // 7. Unban: lookup shows not banned.
    r = await api('/api/admin/unban', adminInit, 'POST', { tgId: USER_ID });
    assert.strictEqual(r.status, 200);
    r = await api('/api/admin/user?tgId=' + USER_ID, adminInit);
    assert.strictEqual(r.json.banned, false);
    console.log('ok (7) unban works');

    // 7b. Stats reflect the actions above; log records them.
    r = await api('/api/admin/stats', adminInit);
    assert.strictEqual(r.status, 200);
    assert.ok(r.json.totalUsers >= 1, 'stats.totalUsers');
    assert.ok(r.json.coinsInCirculation >= 1000, 'stats.coinsInCirculation');
    assert.strictEqual(r.json.bannedCount, 0, 'no one banned after unban');
    r = await api('/api/admin/log', adminInit);
    assert.strictEqual(r.status, 200);
    const acts = r.json.entries.map((e) => e.action);
    for (const a of ['add_coins', 'subtract_coins', 'ban', 'unban']) {
      assert.ok(acts.includes(a), 'log must contain ' + a + ', got ' + acts.join(','));
    }
    assert.ok(r.json.entries.every((e) => e.admin === String(ADMIN_ID)), 'log entries carry the admin id');
    console.log('ok (7b) stats + admin log recorded (add/subtract/ban/unban)');

    // 8. Welcome message: admin version mentions the admin panel.
    const { buildStartMessage } = require('../src/bot');
    const adminMsg = buildStartMessage('https://example.test/casino', true);
    const userMsg = buildStartMessage('https://example.test/casino', false);
    assert.ok(adminMsg.text.includes('ادمین'), 'admin welcome must mention admin panel');
    assert.ok(!userMsg.text.includes('ادمین'), 'normal welcome must not mention admin panel');
    assert.ok(adminMsg.reply_markup.inline_keyboard[0][0].web_app.url.includes('example.test'));
    console.log('ok (8) /start welcome: admin vs normal');

    console.log('admin.test.js: all 8 tests passed');
    serverProc.kill();
    process.exit(0);
  } catch (e) {
    console.error('admin.test.js: FAILED —', e.message);
    serverProc.kill();
    process.exit(1);
  }
}

main();
