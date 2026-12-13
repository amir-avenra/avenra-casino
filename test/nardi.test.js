/* Backgammon engine: rules, scoring, AI. Run: node test/nardi.test.js */
'use strict';
const assert = require('assert');
const E = require('../src/nardi-engine.js');

let n = 0;
function t(name, fn) { fn(); n++; }
function blank() { return { pts: new Array(24).fill(0), bar: { w: 0, b: 0 }, off: { w: 0, b: 0 } }; }
function total(s, c) {
  let t = s.bar[c] + s.off[c];
  for (let i = 0; i < 24; i++) t += E.count(s, c, i);
  return t;
}
const mv = (a, die) => a.map((m) => m.from + '>' + m.to + ':' + m.die).sort();

t('start position: 15 checkers each, standard layout, 167 pips', () => {
  const s = E.newState();
  assert.strictEqual(total(s, 'w'), 15); assert.strictEqual(total(s, 'b'), 15);
  assert.strictEqual(E.pips(s, 'w'), 167); assert.strictEqual(E.pips(s, 'b'), 167);
  assert.deepStrictEqual([s.pts[23], s.pts[12], s.pts[7], s.pts[5]], [2, 5, 3, 5]);
  assert.deepStrictEqual([s.pts[0], s.pts[11], s.pts[16], s.pts[18]], [-2, -5, -3, -5]);
});

t('opening 3-1 and 6-5: known legal first moves', () => {
  const s = E.newState();
  const m31 = E.legalNext(s, 'w', [3, 1]);
  // 8/5 and 6/5 make the 5-point with the 3 and the 1.
  assert.ok(m31.some((m) => m.from === 7 && m.to === 4 && m.die === 3));
  assert.ok(m31.some((m) => m.from === 5 && m.to === 4 && m.die === 1));
  // 6-5: 24/18 is legal (idx 17 is empty) but 24/19 is blocked by black's six-point (idx 18).
  const m65 = E.legalNext(s, 'w', [6, 5]);
  assert.ok(m65.some((m) => m.from === 12 && m.to === 6 && m.die === 6));
  assert.ok(m65.some((m) => m.from === 23 && m.to === 17 && m.die === 6), '24/18 is legal');
  assert.ok(!m65.some((m) => m.from === 23 && m.die === 5), '24/19 is blocked by black\'s 6-point');
});

t('blocked entry from the bar: no moves at all', () => {
  const s = blank();
  s.bar.w = 1; s.pts[0] = 3; // keep checkers in play
  for (let i = 18; i < 24; i++) s.pts[i] = -2; // black holds the whole white entry board
  assert.deepStrictEqual(E.legalNext(s, 'w', [1, 2]), []);
  assert.deepStrictEqual(E.sequences(s, 'w', [1, 2]), []);
});

t('checker on the bar must enter first; open point enters and hits a blot', () => {
  const s = blank();
  s.bar.w = 1; s.pts[20] = -1; s.pts[10] = 2; s.pts[0] = -2; // black blot on idx 20 = white entry with a 4
  const m = E.legalNext(s, 'w', [4, 3]);
  assert.ok(m.every((x) => x.from === 'bar'), 'only bar moves while on the bar');
  const enter4 = m.find((x) => x.die === 4);
  const r = E.apply(s, 'w', enter4);
  assert.strictEqual(r.hit, true); assert.strictEqual(s.bar.b, 1); assert.strictEqual(s.pts[20], 1);
});

t('hitting a blot sends it to the bar; a point (2+) cannot be hit', () => {
  const s = blank();
  s.pts[10] = 1; s.pts[8] = -1; s.pts[6] = -2; s.pts[5] = 2; s.pts[23] = 12;
  const ms = E.singleMoves(s, 'w', 2).filter((m) => m.from === 10);
  assert.ok(ms.some((m) => m.to === 8), 'blot can be hit');
  assert.ok(!E.singleMoves(s, 'w', 4).some((m) => m.from === 10 && m.to === 6), 'made point blocks');
});

t('both dice must be used when possible (maximum-use rule)', () => {
  // White checker on idx 6. With a 6 it could go to idx 0 (then no 2 left to play
  // except from elsewhere). Construct: playing the 2 first leaves the 6 playable.
  const s = blank();
  s.pts[6] = 1; s.pts[12] = 14;
  s.pts[0] = -2;                 // idx 0 blocked for white
  s.pts[4] = 0;
  // dice [6,2]: 6: 6->0 blocked, 12->6 ok. 2: 6->4, 12->10 ok. Both can be used in many orders.
  const seqs = E.sequences(s, 'w', [6, 2]);
  assert.ok(seqs.length > 0 && seqs.every((q) => q.moves.length === 2));
});

t('only one die playable in some order: the other order is illegal', () => {
  // White has a lone checker; the 5 lands on a point black owns, but after playing 2 first
  // the 5 becomes playable and vice versa is not. Rule: must pick the order that uses both.
  const s = blank();
  s.pts[10] = 1; s.pts[23] = 14;
  s.pts[5] = -2;   // 10-5 = 5 blocked directly
  s.pts[8] = 0;
  // 2 then 5: 10->8 then 8-5=3 ok. 5 then 2: 10->5 blocked, so 5 must be played elsewhere (23->18).
  const next = E.legalNext(s, 'w', [5, 2]);
  assert.ok(next.length > 0);
  const M = E.maxUse(s, 'w', [5, 2]);
  assert.strictEqual(M, 2);
  E.sequences(s, 'w', [5, 2]).forEach((q) => assert.strictEqual(q.moves.length, 2));
});

t('only one die can be played: the larger one is forced', () => {
  const s = blank();
  s.pts[3] = 1;            // lone white checker, idx 3
  s.pts[0] = -2;           // blocks idx 0
  s.pts[1] = -2;           // blocks idx 1
  s.pts[23] = 14;          // 14 checkers far away (not home)
  // 3 would reach idx 0 (blocked), 2 would reach idx 1 (blocked)... use other checker instead:
  s.pts[22] = 0;
  // make far checkers blocked for both dice: idx 20 and 21 owned by black
  s.pts[20] = -2; s.pts[21] = -2;
  // white at 23: die 3 -> 20 blocked, die 2 -> 21 blocked; checker at 3: die 3 -> 0 blocked, die 2 -> 1 blocked.
  assert.deepStrictEqual(E.legalNext(s, 'w', [3, 2]), []);
  // Now free exactly one of each: allow die 2 from the lone checker (open idx 1) and die 3 from the far stack (open idx 20).
  s.pts[1] = 0; s.pts[20] = 0;
  // 3 first (23->20) then 2: 20->18 ok => both usable, so not the single-die case. Block that follow-up:
  s.pts[18] = -2; s.pts[19] = -2; s.pts[2] = 0;
  // After 2 (3->1): remaining die 3 from far stack 23->20 is fine => 2 dice. Use a position where it truly chokes:
  const t2 = blank();
  t2.pts[4] = 1; t2.pts[23] = 14;
  t2.pts[1] = -2;             // 4-3 = 1 blocked
  t2.pts[21] = -2;            // 23-2 = 21 blocked
  // die 3: 4->1 blocked, 23->20 ok. die 2: 4->2 ok, 23->21 blocked.
  // order 3 then 2: 23->20 then 2: 4->2 ok or 20->18 ok => both usable. So make 2 unusable after 3:
  t2.pts[2] = -2; t2.pts[18] = -2;
  // now: 3 (23->20), then 2: 4->2 blocked, 20->18 blocked, 23->21 blocked => only the 3 is playable.
  // And 2 first: 4->2 blocked, 23->21 blocked => 2 is not playable at all.
  const nx = E.legalNext(t2, 'w', [3, 2]);
  assert.ok(nx.length > 0 && nx.every((m) => m.die === 3), 'only the 3 can be played');
  // Larger-die rule proper: both dice individually playable but never both together.
  const t3 = blank();
  t3.pts[6] = 1;
  t3.pts[0] = 0;
  // one checker: die 6 -> idx 0 (open), die 5 -> idx 1 (open). After 6 (idx 0 = bear? not all home... idx6 not home).
  // Single checker on idx 6: 6 lands on idx 0 (open); then the 5 can't be played (not all home? idx 0 is home and it is the only checker so it bears off: with 5, idx 0 overshoot ok).
  // Use a blocker so the second die never fits:
  t3.pts[1] = -2;   // blocks the 5 (6-5=1)
  t3.pts[3] = -2;   // blocks a 3 (6-3=3)
  t3.pts[23] = 14;  // checkers outside home so no bear off
  t3.pts[22] = 0;
  t3.pts[17] = -2; t3.pts[18] = -2; t3.pts[19] = -2; t3.pts[20] = -2; t3.pts[21] = -2;
  // blocks 23->17..21 with dice 6..2, leaves 1 open (23->22) but dice are [6,5]: 23-6=17 blocked, 23-5=18 blocked.
  // checker on 6: die 6 -> idx 0 open; die 5 -> idx 1 blocked. After 6: remaining 5 -> from idx 0: not all home, no move. => only 6 playable.
  const nx3 = E.legalNext(t3, 'w', [6, 5]);
  assert.ok(nx3.length === 1 && nx3[0].die === 6 && nx3[0].from === 6 && nx3[0].to === 0, JSON.stringify(nx3));
});

t('both dice playable individually but not together: must play the LARGER', () => {
  const s = blank();
  s.pts[6] = 1;            // idx 6
  s.pts[23] = 14;
  s.pts[0] = 0;
  // die 6: 6->0 ok.  die 2: 6->4 ok.  After either, the other die can't be played:
  // after 6 (checker on idx 0): die 2 -> off? not all home (14 on idx 23) -> no; 23-2=21 must be blocked.
  // after 2 (checker on idx 4): die 6 -> 4-6<0 bear? no; 23-6=17 must be blocked.
  s.pts[21] = -2; s.pts[17] = -2;
  const nx = E.legalNext(s, 'w', [6, 2]);
  assert.ok(nx.length === 1 && nx[0].die === 6 && nx[0].to === 0, JSON.stringify(nx));
  assert.strictEqual(E.maxUse(s, 'w', [6, 2]), 1);
});

t('doubles: four moves when possible, fewer when blocked', () => {
  const s = E.newState();
  const q = E.sequences(s, 'w', [1, 1, 1, 1]);
  assert.ok(q.length > 0 && q.every((x) => x.moves.length === 4));
  const b = blank();
  b.pts[5] = 1; b.pts[23] = 14;
  b.pts[3] = -2;  // blocks the second step of a lone-checker 2,2: 5->3 blocked
  b.pts[21] = -2; // 23->21 blocked too
  assert.strictEqual(E.maxUse(b, 'w', [2, 2, 2, 2]), 0);
});

t('bearing off: exact, overshoot only from the rearmost, never while outside/bar', () => {
  const s = blank();
  s.pts[0] = 3; s.pts[2] = 2; s.pts[4] = 1;           // all home
  let m = E.singleMoves(s, 'w', 5).filter((x) => x.to === 'off');
  assert.deepStrictEqual(m.map((x) => x.from), [4], '5 bears off the 5-point checker (exact)');
  m = E.singleMoves(s, 'w', 6).filter((x) => x.to === 'off');
  assert.deepStrictEqual(m.map((x) => x.from), [4], '6 bears off the highest checker only');
  s.pts[4] = 0;
  m = E.singleMoves(s, 'w', 6).filter((x) => x.to === 'off');
  assert.deepStrictEqual(m.map((x) => x.from), [2], 'now the 3-point is rearmost');
  m = E.singleMoves(s, 'w', 1).filter((x) => x.to === 'off');
  assert.deepStrictEqual(m.map((x) => x.from), [0], '1 bears off the 1-point');
  s.pts[10] = 1; // a checker outside home
  assert.strictEqual(E.singleMoves(s, 'w', 6).filter((x) => x.to === 'off').length, 0);
  s.pts[10] = 0; s.bar.w = 1;
  assert.strictEqual(E.singleMoves(s, 'w', 6).filter((x) => x.to === 'off').length, 0);
  // black mirror
  const k = blank();
  k.pts[23] = -2; k.pts[20] = -1;
  m = E.singleMoves(k, 'b', 6).filter((x) => x.to === 'off');
  assert.deepStrictEqual(m.map((x) => x.from), [20], 'black 6 bears off the farthest (idx 20)');
  m = E.singleMoves(k, 'b', 1).filter((x) => x.to === 'off');
  assert.deepStrictEqual(m.map((x) => x.from), [23]);
});

t('scoring: single, gammon, backgammon (bar and winner\'s home board)', () => {
  const s = blank(); s.off.w = 15; s.off.b = 3; s.pts[10] = -12;
  assert.strictEqual(E.gameValue(s, 'w'), 1);
  s.off.b = 0;
  assert.strictEqual(E.gameValue(s, 'w'), 2);
  s.pts[3] = -1;                       // black checker in white's home board
  assert.strictEqual(E.gameValue(s, 'w'), 3);
  s.pts[3] = 0; s.bar.b = 1;
  assert.strictEqual(E.gameValue(s, 'w'), 3);
  const k = blank(); k.off.b = 15; k.pts[20] = 5;          // white checker in black's home (idx 18..23)
  assert.strictEqual(E.gameValue(k, 'b'), 3);
  k.pts[20] = 0; k.pts[9] = 5;
  assert.strictEqual(E.gameValue(k, 'b'), 2);
});

t('paths(): single-die and chained destinations', () => {
  const s = E.newState();
  const p = E.paths(s, 'w', [3, 1], 7);
  const dests = p.map((x) => x.to).sort((a, b) => a - b);
  assert.deepStrictEqual(dests, [3, 4, 6]);          // 7-1=6, 7-3=4, 7-4=3 via both dice
  const combo = p.find((x) => x.to === 3);
  assert.strictEqual(combo.moves.length, 2);
});

t('apply() keeps checker counts (200 random legal turns)', () => {
  let seed = 7; const rng = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let g = 0; g < 200; g++) {
    const s = E.newState();
    let c = 'w';
    for (let ply = 0; ply < 6; ply++) {
      const dice = E.diceFor(E.rollDie(rng), E.rollDie(rng));
      const list = E.sequences(s, c, dice);
      if (list.length) {
        const pick = list[Math.floor(rng() * list.length)].moves;
        pick.forEach((m) => E.apply(s, c, m));
      }
      assert.strictEqual(total(s, 'w'), 15); assert.strictEqual(total(s, 'b'), 15);
      c = E.opp(c);
    }
  }
});

t('hitChance: direct shot, blocked path, and no shot from behind', () => {
  const s = blank();
  s.pts[10] = 1;               // white blot idx 10
  s.pts[4] = -1;               // black checker 6 away: any 6 (11/36) plus 5-1, 4-2, 3-3, 2-2
  const p = E.hitChance(s, 'w', 10);
  assert.ok(Math.abs(p - 17 / 36) < 0.001, 'one checker 6 away = 17/36: ' + p);
  const s2 = blank();
  s2.pts[10] = 1; s2.pts[3] = -1;
  for (let i = 4; i <= 9; i++) s2.pts[i] = 2;      // a full prime between them
  assert.strictEqual(E.hitChance(s2, 'w', 10), 0, 'a six-point prime stops every shot');
  const s3 = blank(); s3.pts[10] = 1; s3.pts[16] = -1;   // black is already past the blot
  assert.strictEqual(E.hitChance(s3, 'w', 10), 0, 'no shot from behind');
  const s4 = blank(); s4.pts[10] = 1; s4.bar.b = 1;      // black on the bar enters with a 6-away...
  assert.ok(E.hitChance(s4, 'w', 10) > 0, 'a bar checker can hit by entering and running');
});

t('AI vs AI games always finish, rules stay consistent', () => {
  let seed = 99; const rng = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  let wWins = 0;
  for (let g = 0; g < 12; g++) {
    const s = E.newState();
    let c = rng() < 0.5 ? 'w' : 'b', plies = 0;
    while (!E.finished(s, 'w') && !E.finished(s, 'b')) {
      const dice = E.diceFor(E.rollDie(rng), E.rollDie(rng));
      const seq = E.chooseTurn(s, c, dice, c === 'w' ? 'pro' : 'normal', rng);
      const legal = E.sequences(s, c, dice);
      if (seq.length) assert.ok(legal.some((l) => l.moves.length === seq.length), 'AI used a legal-length turn');
      seq.forEach((m) => {
        const before = E.legalNext(s, c, dice.slice());
        E.apply(s, c, m);
      });
      assert.strictEqual(total(s, 'w'), 15); assert.strictEqual(total(s, 'b'), 15);
      c = E.opp(c);
      if (++plies > 800) assert.fail('game did not finish');
    }
    if (E.finished(s, 'w')) wWins++;
  }
  assert.ok(wWins >= 6, 'pro should beat normal over 12 games (got ' + wWins + ')');
});

t('AI (pro) clearly beats a random mover', () => {
  let seed = 5; const rng = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  let wins = 0; const N = 20;
  for (let g = 0; g < N; g++) {
    const s = E.newState();
    let c = g % 2 ? 'w' : 'b', plies = 0;
    while (!E.finished(s, 'w') && !E.finished(s, 'b')) {
      const dice = E.diceFor(E.rollDie(rng), E.rollDie(rng));
      let seq;
      if (c === 'w') seq = E.chooseTurn(s, c, dice, 'pro', rng);
      else { const l = E.sequences(s, c, dice); seq = l.length ? l[Math.floor(rng() * l.length)].moves : []; }
      seq.forEach((m) => E.apply(s, c, m));
      c = E.opp(c);
      if (++plies > 1000) assert.fail('stuck');
    }
    if (E.finished(s, 'w')) wins++;
  }
  assert.ok(wins >= 17, 'pro vs random: ' + wins + '/' + N);
});

t('performance: worst-case doubles search stays fast', () => {
  const s = E.newState();
  const t0 = Date.now();
  for (let i = 0; i < 20; i++) E.sequences(s, 'w', [1, 1, 1, 1]);
  const dt = Date.now() - t0;
  assert.ok(dt < 4000, 'sequences too slow: ' + dt + 'ms');
  const t1 = Date.now();
  E.chooseTurn(s, 'w', [4, 4, 4, 4], 'pro');
  assert.ok(Date.now() - t1 < 1500, 'AI turn too slow');
});

console.log('nardi.test.js: all ' + n + ' tests passed');
