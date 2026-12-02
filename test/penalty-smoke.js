// Penalty WS smoke test (guest mode) — verifies the v3 penalty server flow:
// join -> bot match -> state carries history[] + kickNo -> choose -> resolving
// with lastKick -> next choosing round after the 5.4s animation beat.
// Run: ALLOW_GUEST=true PORT=3103 node test/penalty-smoke.js
// (Spawns the server itself unless START_SERVER=0.)
const { spawn } = require('child_process');
const WebSocket = require('ws');

const PORT = Number(process.env.PORT || 3103);
const URL = `ws://127.0.0.1:${PORT}/ws`;
const TIMEOUT_MS = 60000;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function main() {
  let serverProc = null;
  if (process.env.START_SERVER !== '0') {
    serverProc = spawn('node', ['server.js'], {
      cwd: __dirname + '/..',
      env: { ...process.env, PORT: String(PORT), ALLOW_GUEST: 'true' },
      stdio: 'pipe',
    });
    serverProc.stdout.on('data', (d) => process.stdout.write('[server] ' + d));
    serverProc.stderr.on('data', (d) => process.stdout.write('[server:err] ' + d));
    await sleep(1500);
  }

  const ws = new WebSocket(URL);
  let states = [];
  let lobby = null;
  let authed = false;
  let joined = false; // join once; the server re-broadcasts the lobby and rejects a second join
  const fail = (msg) => { throw new Error(msg); };

  const done = new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('timeout waiting for penalty flow')), TIMEOUT_MS);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', guestName: 'TestPen' })));
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (m.type === 'authed') { authed = true; ws.send(JSON.stringify({ type: 'penalty_lobby' })); }
      else if (m.type === 'penalty_lobby') { lobby = m.lobbies; if (!joined) { joined = true; ws.send(JSON.stringify({ type: 'penalty_join', stake: 10 })); } }
      else if (m.type === 'penalty_queued') { /* waiting for the bot (5s) */ }
      else if (m.type === 'penalty_state') {
        states.push(m.match);
        const s = m.match;
        // every state must carry the new v3 fields
        if (!Array.isArray(s.history)) return reject(new Error('state missing history[]'));
        if (typeof s.kickNo !== 'number') return reject(new Error('state missing kickNo'));
        if (s.phase === 'choosing' && s.myRole && s.myChoice == null) {
          ws.send(JSON.stringify({ type: 'penalty_choose', zone: (s.kickNo % 6) }));
        }
        // two kicks resolved = flow works end to end
        if (s.kickNo >= 2 && s.phase === 'choosing') {
          clearTimeout(to);
          resolve(s);
        }
      } else if (m.type === 'error') {
        console.log('server error msg:', m.error);
      }
    });
    ws.on('error', reject);
  });

  try {
    const final = await done;
    if (!authed) fail('never authed');
    if (!lobby || !lobby.some((l) => l.stake === 10)) fail('lobby missing $0.10 stake');
    const kicks = states.filter((s) => s.lastKick);
    if (kicks.length < 2) fail('fewer than 2 kicks seen, got ' + kicks.length);
    const last = kicks[kicks.length - 1].lastKick;
    if (typeof last.shotZone !== 'number' || typeof last.diveZone !== 'number' || typeof last.goal !== 'boolean') {
      fail('lastKick shape wrong: ' + JSON.stringify(last));
    }
    if (final.history.length !== final.kickNo) fail('history length != kickNo');
    console.log('ok penalty-smoke: lobby + bot match + history/kickNo in state +',
      final.kickNo, 'kicks resolved, lastKick =', JSON.stringify(last));
    console.log('penalty-smoke: all checks passed');
  } finally {
    ws.close();
    if (serverProc) serverProc.kill();
  }
}

main().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
