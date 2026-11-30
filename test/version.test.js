// Version stamp check: /health reports the build version + start time, and
// the served HTML has the __APP_VERSION__ placeholder replaced (so the lobby
// can show which build is live — the answer to "did the redeploy take?").
// Run: PORT=3102 node test/version.test.js
const { spawn } = require('child_process');
const http = require('http');

const PORT = Number(process.env.PORT || 3102);

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function get(path) {
  return new Promise((res, rej) => {
    http.get({ host: '127.0.0.1', port: PORT, path }, (r) => {
      let b = '';
      r.on('data', (c) => { b += c; });
      r.on('end', () => res({ status: r.statusCode, body: b }));
    }).on('error', rej);
  });
}

async function main() {
  const proc = spawn('node', ['server.js'], {
    cwd: __dirname + '/..',
    env: { ...process.env, PORT: String(PORT), ALLOW_GUEST: 'true' },
    stdio: 'pipe',
  });
  proc.stdout.on('data', (d) => process.stdout.write('[server] ' + d));
  proc.stderr.on('data', (d) => process.stdout.write('[server:err] ' + d));
  try {
    let health = null;
    for (let i = 0; i < 20; i++) {
      await sleep(500);
      try {
        const r = await get('/health');
        if (r.status === 200) { health = JSON.parse(r.body); break; }
      } catch { /* not up yet */ }
    }
    if (!health) throw new Error('/health never came up');
    console.log('health:', JSON.stringify(health));
    if (health.status !== 'ok') throw new Error('health status not ok');
    if (typeof health.version !== 'string' || !health.version) throw new Error('health.version missing');
    if (isNaN(Date.parse(health.startedAt))) throw new Error('health.startedAt not a date');
    const root = await get('/');
    if (root.status !== 200) throw new Error('/ did not return 200');
    if (root.body.includes('__APP_VERSION__')) throw new Error('__APP_VERSION__ placeholder survived in served HTML');
    if (!root.body.includes(health.version)) throw new Error('served HTML does not contain the version');
    if (!root.body.includes('id="ploVer"')) throw new Error('lobby version line missing from served HTML');
    console.log('ok version stamp: version=' + health.version + ' startedAt=' + health.startedAt);
    console.log('version.test.js: all tests passed');
  } finally {
    proc.kill('SIGTERM');
  }
  process.exit(0);
}

main().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
