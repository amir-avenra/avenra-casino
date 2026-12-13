// Online backgammon: server-authoritative rules, clock, forfeit, payout hooks.
const assert = require('assert');
const E = require('../src/nardi-engine');
const { NardiMatch, NARDI_STAKES } = require('../src/nardi');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function scripted(list) { let i = 0; return () => { const v = list[i % list.length]; i++; return v; }; }
function mk(opts) {
  const m = new NardiMatch(25, Object.assign({ passMs: 0, rollMs: 80, moveMs: 80 }, opts || {}));
  m.addPlayer('A', 'الف'); m.addPlayer('B', 'ب');
  m.onState = () => {};
  return m;
}
const uid = (m, color) => m.players[color === 'w' ? 0 : 1].userId;
function total(s, c) { let n = s.off[c] + s.bar[c]; for (const v of s.pts) if ((c === 'w' && v > 0) || (c === 'b' && v < 0)) n += Math.abs(v); return n; }

(async () => {
  assert.deepStrictEqual(NARDI_STAKES, [10, 25, 50]);

  // 1. Opening roll: higher die starts and plays exactly those two dice; ties re-roll.
  {
    const m = mk({ die: scripted([3, 5]) }); m.start();
    assert.strictEqual(m.turn, 'b'); assert.deepStrictEqual(m.diceVals, [3, 5]); assert.strictEqual(m.phase, 'moving');
    assert.deepStrictEqual(m.opening, { w: 3, b: 5, ties: 0 }); m.clearTimer();
    const t = mk({ die: scripted([4, 4, 2, 6]) }); t.start();
    assert.strictEqual(t.opening.ties, 1); assert.strictEqual(t.turn, 'b'); t.clearTimer();
  }

  // 2. Move validation: wrong player, wrong phase, illegal move, wrong die.
  {
    const m = mk({ die: scripted([6, 1]) }); m.start();   // w=6 b=1 -> white starts with 6-1
    assert.strictEqual(m.turn, 'w');
    assert.strictEqual(m.move(uid(m, 'b'), 23, 17, 6).ok, false, 'not your turn');
    assert.strictEqual(m.move(uid(m, 'w'), 23, 18, 5).ok, false, 'die 5 was not rolled');
    assert.strictEqual(m.roll(uid(m, 'w')).ok, false, 'cannot roll while moving');
    assert.strictEqual(m.move('X', 12, 6, 6).ok, false, 'stranger');
    const legal = E.legalNext(m.state, 'w', m.remaining);
    const bad = legal[0];
    assert.strictEqual(m.move(uid(m, 'w'), bad.from, bad.to, bad.die === 6 ? 1 : 6).ok, false, 'wrong die for that move');
    const before = E.key(m.state);
    assert.strictEqual(m.move(uid(m, 'w'), 0, 5, 1).ok, false, 'wrong direction');
    assert.strictEqual(E.key(m.state), before, 'rejected moves never change the board');
    const r = m.move(uid(m, 'w'), bad.from, bad.to, bad.die);
    assert.strictEqual(r.ok, true); assert.strictEqual(m.moveCount, 1); assert.strictEqual(m.remaining.length, 1);
    m.clearTimer();
  }

  // 3. Turn passes automatically after the last die; opponent must roll.
  {
    const m = mk({ die: scripted([6, 1, 2, 3]) }); m.start();
    for (let i = 0; i < 2; i++) { const l = E.legalNext(m.state, m.turn, m.remaining)[0]; assert(m.move(uid(m, m.turn), l.from, l.to, l.die).ok); }
    assert.strictEqual(m.phase, 'roll'); assert.strictEqual(m.turn, 'b');
    assert.strictEqual(m.roll(uid(m, 'w')).ok, false, 'not your roll');
    assert.strictEqual(m.roll(uid(m, 'b')).ok, true); assert.strictEqual(m.phase, 'moving'); assert.strictEqual(m.rollSeq, 2);
    m.clearTimer();
  }

  // 4. A roll with no legal move is passed automatically (bar entry blocked).
  {
    const m = mk({ die: scripted([6, 1, 6, 6]) }); m.start(); m.clearTimer();
    // Black checker on the bar, white holds every entry point 0..5 with 2 checkers.
    const s = E.newState(); s.pts.fill(0);
    for (let i = 0; i <= 5; i++) s.pts[i] = 2;
    s.pts[20] = 3; s.pts[19] = 2; s.bar.b = 1; s.pts[10] = 3;
    m.state = s; m.turn = 'b'; m.phase = 'roll';
    m.roll(uid(m, 'b'));
    assert.strictEqual(m.passSeq, 1, 'pass recorded'); await sleep(20);
    assert.strictEqual(m.phase, 'roll'); assert.strictEqual(m.turn, 'w', 'turn moved on');
    m.clearTimer();
  }

  // 5. Full random games: always finish, checkers conserved, winner correct, payout hook once.
  for (let g = 0; g < 8; g++) {
    const m = mk({ rollMs: 5000, moveMs: 5000 });
    let ends = 0; m.onEnd = () => { ends++; };
    m.start(); let plies = 0;
    while (m.phase !== 'finished' && plies++ < 4000) {
      const c = m.turn, u = uid(m, c);
      if (m.phase === 'roll') { assert(m.roll(u).ok); continue; }
      const legal = E.legalNext(m.state, c, m.remaining);
      if (!legal.length) { await sleep(3); continue; }   // pass pending
      const mv = legal[Math.floor(Math.random() * legal.length)];
      assert(m.move(u, mv.from, mv.to, mv.die).ok);
      assert.strictEqual(total(m.state, 'w'), 15); assert.strictEqual(total(m.state, 'b'), 15);
    }
    assert.strictEqual(m.phase, 'finished', 'game finished'); assert.strictEqual(ends, 1);
    const wc = m.colorOf(m.winner); assert.strictEqual(m.state.off[wc], 15);
    assert([1, 2, 3].includes(m.result.value)); assert.strictEqual(m.result.how, 'normal');
    assert.strictEqual(m.pot, 50);
    const sv = m.stateFor('A'); assert.strictEqual(sv.winner, m.winner);
  }

  // 6. Idle clock: auto-plays twice, forfeits on the third consecutive timeout.
  {
    const m = mk({ rollMs: 25, moveMs: 25, maxIdle: 3 }); let ended = null; m.onEnd = (mm) => { ended = mm; };
    m.start(); const first = m.turn;
    await sleep(40);
    assert(m.moveCount > 0, 'auto-play moved the idle player'); assert(!ended);
    await sleep(1500);
    assert(ended, 'idle player forfeited'); assert.strictEqual(ended.result.how, 'idle');
    assert.strictEqual(total(m.state, 'w'), 15); assert.strictEqual(total(m.state, 'b'), 15);
  }
  // an active player resets the idle counter
  {
    const m = mk({ rollMs: 60, moveMs: 60, maxIdle: 2 }); m.start(); m.clearTimer();
    const p = m.players[m.turn === 'w' ? 0 : 1]; p.idle = 1;
    const l = E.legalNext(m.state, m.turn, m.remaining)[0]; m.move(p.userId, l.from, l.to, l.die);
    assert.strictEqual(p.idle, 0); m.clearTimer();
  }

  // 7. Resign / disconnect hand the pot to the other player.
  {
    const m = mk({ die: scripted([6, 1]) }); let e = null; m.onEnd = (mm) => { e = mm; }; m.start();
    assert.strictEqual(m.resign('X').ok, false); assert.strictEqual(m.resign('A').ok, true);
    assert.strictEqual(e.winner, 1); assert.strictEqual(e.result.how, 'resign');
    assert.strictEqual(m.resign('B').ok, false, 'already finished');
    const d = mk({ die: scripted([6, 1]) }); let e2 = null; d.onEnd = (mm) => { e2 = mm; }; d.start(); d.playerDisconnected('B');
    assert.strictEqual(e2.winner, 0); assert.strictEqual(e2.result.how, 'left');
  }

  // 8. stateFor exposes a consistent view and a bounded move list.
  {
    const m = mk({ die: scripted([6, 1]) }); m.start();
    const s = m.stateFor('B'); m.clearTimer();
    assert.strictEqual(s.myColor, 'b'); assert.strictEqual(s.myIdx, 1); assert.strictEqual(s.players.length, 2);
    assert.strictEqual(m.stateFor('stranger').myColor, null);
    assert(s.msLeft > 0); assert(s.moves.length <= 16);
    assert.strictEqual(m.addPlayer('C', 'ج').ok, false, 'room is full');
  }

  // 9. Doubling cube (online): cap x8, take/drop, who may double, money hooks.
  {
    const charges = [];
    const mkc = (o) => {
      const m = mk(Object.assign({ cube: true, die: scripted([6, 1]), doubleMs: 60, charge: (x) => { charges.push(x); return { ok: true }; } }, o || {}));
      m.start();
      for (let i = 0; i < 2; i++) { const l = E.legalNext(m.state, m.turn, m.remaining)[0]; assert(m.move(uid(m, m.turn), l.from, l.to, l.die).ok); }
      assert.strictEqual(m.phase, 'roll'); return m;     // black's turn to roll, turnNo 2
    };
    // off by default
    const off = mk({ die: scripted([6, 1]) }); off.start();
    assert.strictEqual(off.offerDouble('A').ok, false); off.clearTimer();
    // not on the opening move
    const first = mk({ cube: true, die: scripted([6, 1]) }); first.start(); assert.strictEqual(first.canDoubleNow(uid(first, first.turn)), false);
    assert.strictEqual(first.offerDouble(uid(first, first.turn)).ok, false); first.clearTimer();

    const m = mkc();
    const dbl = uid(m, 'b'), tk = uid(m, 'w');
    assert.strictEqual(m.stateFor(dbl).canDouble, true); assert.strictEqual(m.stateFor(tk).canDouble, false);
    assert.strictEqual(m.offerDouble(tk).ok, false, 'not your turn');
    assert.strictEqual(m.offerDouble(dbl).ok, true); assert.strictEqual(m.phase, 'double');
    assert.strictEqual(m.roll(dbl).ok, false, 'cannot roll while a double is pending');
    assert.strictEqual(m.respondDouble(dbl, true).ok, false, 'doubler cannot answer');
    assert.strictEqual(m.stateFor(tk).canAccept, true); assert.strictEqual(m.stateFor(dbl).canAccept, false);
    assert.strictEqual(m.pot, 50, 'pot unchanged until taken');
    assert.strictEqual(m.respondDouble(tk, true).ok, true);
    assert.deepStrictEqual(charges, [25], 'each charged one more stake'); assert.strictEqual(m.cube.value, 2); assert.strictEqual(m.cube.owner, 'w');
    assert.strictEqual(m.paid, 50); assert.strictEqual(m.pot, 100); assert.strictEqual(m.phase, 'roll'); assert.strictEqual(m.turn, 'b');
    assert.strictEqual(m.stateFor(dbl).canDouble, false, 'cube now belongs to the taker');
    m.clearTimer();

    // drop: the doubler wins the pot as it stood; no charge
    const d = mkc(); let en = null; d.onEnd = (x) => { en = x; };
    const c0 = charges.length; d.offerDouble(uid(d, 'b')); d.respondDouble(uid(d, 'w'), false);
    assert.strictEqual(en.winner, 1); assert.strictEqual(en.result.how, 'drop'); assert.strictEqual(en.pot, 50); assert.strictEqual(charges.length, c0);

    // silence = drop
    const t = mkc(); let et = null; t.onEnd = (x) => { et = x; }; t.offerDouble(uid(t, 'b')); await sleep(120);
    assert(et && et.winner === 1 && et.result.how === 'drop');

    // affordability: no offer when someone could not pay; taker failing = drop; doubler failing = void
    const poor = mkc({ canAfford: (u) => u !== 'A' });
    assert.strictEqual(poor.canDoubleNow(uid(poor, 'b')), false); assert.strictEqual(poor.offerDouble(uid(poor, 'b')).ok, false); poor.clearTimer();
    const f1 = mkc();
    // black (idx 1, 'B') doubles; charge reports B (the doubler) could not pay -> offer void
    f1.charge = () => ({ ok: false, failed: 'B' }); let e1 = null; f1.onEnd = (x) => { e1 = x; };
    f1.offerDouble('B'); const rr = f1.respondDouble('A', true);
    assert.strictEqual(rr.ok, false); assert.strictEqual(f1.phase, 'roll'); assert.strictEqual(f1.cube.value, 1); assert(!e1); f1.clearTimer();
    const f2 = mkc(); f2.charge = () => ({ ok: false, failed: 'A' }); let e2 = null; f2.onEnd = (x) => { e2 = x; };
    f2.offerDouble('B'); f2.respondDouble('A', true); assert(e2 && e2.winner === 1 && e2.result.how === 'drop'); assert.strictEqual(f2.cube.value, 1);

    // cap: x8 is the ceiling, and ownership alternates
    const cap = mkc({ doubleMs: 5000 });
    cap.cube = { value: 4, owner: null };
    cap.offerDouble('B'); cap.respondDouble('A', true);           // x8, owned by white
    assert.strictEqual(cap.cube.value, 8); assert.strictEqual(cap.paid, 200);
    assert.strictEqual(cap.canDoubleNow('B'), false); assert.strictEqual(cap.offerDouble('B').ok, false); cap.clearTimer();
    assert(/سقف|مکعب/.test(cap.offerDouble('B').error));
  }
  console.log('nardi-online.test.js: all tests passed');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
