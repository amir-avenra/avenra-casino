// Poker history test: a finished Hold'em hand must be recorded to the
// player stats and the public results feed (History), the same way
// penalty/race are. Before the onHandEnd hook, poker wins never appeared
// in the feed at all. Runs against a temp DATA_DIR so it never touches
// the real balances/feed.
// Run: node test/poker-feed.test.js (spawns the server itself on PORT 3105)
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

const PORT = 3105;
const URL = `ws://127.0.0.1:${PORT}/ws`;
const TIMEOUT_MS = 90000;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

class Client {
  constructor(name) {
    this.name = name;
    this.ws = new WebSocket(URL);
    this.states = [];
    this.feed = null;
    this.stats = null;
    this.ready = new Promise((res, rej) => {
      this.ws.on('open', () => {
        this.ws.send(JSON.stringify({ type: 'auth', guestName: name }));
      });
      this.ws.on('message', (d) => {
        const m = JSON.parse(d.toString());
        if (m.type === 'authed') { this.userId = m.userId; res(); }
        if (m.type === 'auth_error') rej(new Error('auth failed: ' + m.error));
        if (m.type === 'table_state') {
          this.states.push(m);
          const a = m.table.myAction;
          if (a) this.ws.send(JSON.stringify({ type: 'action', tableId: m.table.tableId, action: 'call' }));
        }
        if (m.type === 'feed') this.feed = m.feed;
        if (m.type === 'stats') this.stats = m.stats;
      });
      this.ws.on('error', rej);
    });
  }
  send(o) { this.ws.send(JSON.stringify(o)); }
  close() { this.ws.close(); }
}

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'casino-poker-feed-'));
  let serverProc = null;
  const timer = setTimeout(() => {
    console.error('TIMEOUT: hand did not finish in ' + TIMEOUT_MS + 'ms');
    process.exit(2);
  }, TIMEOUT_MS);
  try {
    serverProc = spawn('node', ['server.js'], {
      cwd: __dirname + '/..',
      env: {
        ...process.env, PORT: String(PORT), ALLOW_GUEST: 'true',
        TURN_SECONDS: '10', BOT_ACT_DELAY_MS: '50', DATA_DIR: dataDir,
      },
      stdio: 'pipe',
    });
    serverProc.stdout.on('data', (d) => process.stdout.write('[server] ' + d));
    serverProc.stderr.on('data', (d) => process.stdout.write('[server:err] ' + d));
    await sleep(1500);

    const a = new Client('آرش-تست');
    const b = new Client('سارا-تست');
    await Promise.all([a.ready, b.ready]);
    a.send({ type: 'join', tableId: 't2' });
    b.send({ type: 'join', tableId: 't2' });
    await sleep(500);
    a.send({ type: 'sit', tableId: 't2', seat: 0, buyin: 100 });
    b.send({ type: 'sit', tableId: 't2', seat: 3, buyin: 100 });
    await sleep(1000);

    // Wait for a showdown result.
    let result = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 80000) {
      const st = [...a.states].reverse().find((s) => s.table.stage === 'showdown' && s.table.lastResult);
      if (st) { result = st.table.lastResult; break; }
      await sleep(500);
    }
    if (!result) throw new Error('no showdown reached');
    console.log('SHOWDOWN:', result.text);

    // The hand is recorded: ask the server for the feed and my stats.
    a.send({ type: 'feed' });
    a.send({ type: 'stats' });
    await sleep(800);
    if (!a.feed || !Array.isArray(a.feed)) throw new Error('no feed received');
    const pokerRow = a.feed.find((it) => it.game === 'پوکر');
    if (!pokerRow) throw new Error('no poker row in feed: ' + JSON.stringify(a.feed));
    console.log('FEED poker row:', JSON.stringify(pokerRow));
    if (!(pokerRow.payout > 0)) throw new Error('poker payout must be > 0');
    if (!a.stats || a.stats.played < 1) throw new Error('stats.played must be >= 1, got ' + JSON.stringify(a.stats));
    console.log('STATS:', JSON.stringify(a.stats));

    clearTimeout(timer);
    a.close(); b.close();
    serverProc.kill();
    fs.rmSync(dataDir, { recursive: true, force: true });
    console.log('poker-feed.test.js: all checks passed');
    process.exit(0);
  } catch (e) {
    clearTimeout(timer);
    console.error('poker-feed.test.js: FAILED —', e.message);
    if (serverProc) serverProc.kill();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
    process.exit(1);
  }
}

main();
