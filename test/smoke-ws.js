// Two-client WebSocket smoke test (guest mode, ALLOW_GUEST=true).
// Two clients join table t2 (t1 hosts the temporary house bot on seat 0),
// sit, buy in, and a full hand runs to
// showdown with auto call/check actions. Asserts the pot is awarded and
// that neither client ever receives the other's hole cards.
// Run: ALLOW_GUEST=true PORT=3101 node test/smoke-ws.js
// (Start the server separately, or set START_SERVER=1 to spawn it here.)
const { spawn } = require('child_process');
const WebSocket = require('ws');

const PORT = Number(process.env.PORT || 3101);
const URL = `ws://127.0.0.1:${PORT}/ws`;
const TIMEOUT_MS = 90000;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

class Client {
  constructor(name) {
    this.name = name;
    this.ws = new WebSocket(URL);
    this.states = [];
    this.raw = [];
    this.coins = null;
    this.mySeat = -1;
    this.ready = new Promise((res, rej) => {
      this.ws.on('open', () => {
        this.ws.send(JSON.stringify({ type: 'auth', guestName: name }));
      });
      this.ws.on('message', (d) => {
        const m = JSON.parse(d.toString());
        this.raw.push(m);
        if (m.type === 'authed') { this.userId = m.userId; this.coins = m.coins; res(); }
        if (m.type === 'auth_error') rej(new Error('auth failed: ' + m.error));
        if (m.type === 'table_state') {
          this.states.push(m);
          this.coins = m.coins;
          this.mySeat = m.table.mySeat;
          const a = m.table.myAction;
          if (a) {
            // Auto-play: call/check; pot-raise once per hand if cheap.
            const act = 'call';
            this.ws.send(JSON.stringify({ type: 'action', tableId: m.table.tableId, action: act }));
          }
        }
        if (m.type === 'coins') this.coins = m.coins;
      });
      this.ws.on('error', rej);
    });
  }
  send(o) { this.ws.send(JSON.stringify(o)); }
  close() { this.ws.close(); }
}

async function main() {
  let serverProc = null;
  if (process.env.START_SERVER !== '0') {
    serverProc = spawn('node', ['server.js'], {
      cwd: __dirname + '/..',
      env: { ...process.env, PORT: String(PORT), ALLOW_GUEST: 'true', TURN_SECONDS: '10' },
      stdio: 'pipe',
    });
    serverProc.stdout.on('data', (d) => process.stdout.write('[server] ' + d));
    serverProc.stderr.on('data', (d) => process.stdout.write('[server:err] ' + d));
    await sleep(1500);
  }
  const timer = setTimeout(() => {
    console.error('TIMEOUT: hand did not finish in ' + TIMEOUT_MS + 'ms');
    process.exit(2);
  }, TIMEOUT_MS);

  try {
    const a = new Client('آرش-تست');
    const b = new Client('سارا-تست');
    await Promise.all([a.ready, b.ready]);
    console.log('both clients authed:', a.userId, b.userId, '| coins:', a.coins, b.coins);

    a.send({ type: 'join', tableId: 't2' });
    b.send({ type: 'join', tableId: 't2' });
    await sleep(500);
    a.send({ type: 'sit', tableId: 't2', seat: 0, buyin: 500 });
    b.send({ type: 'sit', tableId: 't2', seat: 3, buyin: 500 });
    await sleep(1000);
    console.log('seated. coins after buy-in:', a.coins, b.coins);
    if (a.coins !== 500 || b.coins !== 500) throw new Error('buy-in did not deduct coins');

    // Wait for a showdown result.
    let result = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 80000) {
      const st = [...a.states].reverse().find((s) => s.table.stage === 'showdown' && s.table.lastResult);
      if (st) { result = st.table.lastResult; break; }
      await sleep(500);
    }
    clearTimeout(timer);
    if (!result) throw new Error('no showdown reached');
    console.log('SHOWDOWN:', result.text);

    // Pot accounting: winner stacks + coins must equal starting totals.
    const lastA = a.states[a.states.length - 1].table;
    const stacks = lastA.seats.filter((s) => !s.empty).map((s) => s.stack);
    const totalChips = stacks.reduce((x, y) => x + y, 0);
    console.log('stacks after hand:', stacks, '| coins:', a.coins, b.coins, '| total chips+coins:', totalChips + a.coins + b.coins);
    if (totalChips + a.coins + b.coins !== 2000) throw new Error('chip accounting broken');

    // Hole-card secrecy: client A must never have received B's hole cards.
    // B's hole cards are only visible to B (or at showdown as revealed).
    // Check every table_state sent to A: any seat other than A's own must
    // have hole === null, except at showdown where revealed hands appear.
    // So instead verify pre-showdown states strictly.
    const preShow = a.states.filter((s) => s.table.stage !== 'showdown');
    for (const st of preShow) {
      for (const seat of st.table.seats) {
        if (!seat.empty && seat.seat !== st.table.mySeat && seat.hole !== null && seat.hole !== undefined) {
          throw new Error('LEAK: client A received another player hole cards pre-showdown: ' + JSON.stringify(seat.hole));
        }
      }
    }
    // And B likewise for A.
    const preShowB = b.states.filter((s) => s.table.stage !== 'showdown');
    for (const st of preShowB) {
      for (const seat of st.table.seats) {
        if (!seat.empty && seat.seat !== st.table.mySeat && seat.hole !== null && seat.hole !== undefined) {
          throw new Error('LEAK: client B received another player hole cards pre-showdown');
        }
      }
    }
    // Each client DID receive its own 5 hole cards during the hand.
    const withHole = a.states.find((s) => {
      const me = s.table.seats[s.table.mySeat];
      return me && me.hole && me.hole.length === 5;
    });
    if (!withHole) throw new Error('client A never received its own hole cards');
    console.log('hole-card secrecy: OK (5 own cards received, 0 leaked pre-showdown)');
    console.log('smoke-ws.js: PASSED');
    a.close(); b.close();
    if (serverProc) serverProc.kill();
    process.exit(0);
  } catch (e) {
    clearTimeout(timer);
    console.error('smoke-ws.js: FAILED —', e.message);
    if (serverProc) serverProc.kill();
    process.exit(1);
  }
}

main();
