// Unit tests for the PLO5 evaluator (exactly 2 hole + 3 board).
// Run: node test/plo.test.js
const assert = require('assert');
const { eval5, evalBestPLO, cmpScore } = require('../src/plo');

const C = (s, r) => ({ s, r });

// (a) 2+3 rule: hole has 4 hearts, board has 1 heart. A Hold'em-style
// best-5-of-9 would make a flush using 4 hole cards; PLO must NOT.
// Hole: Ah Kh Qh Jh + 2c. Board: 9h 5d 4s 3c 2d.
// Legal best: 2 hole + 3 board -> pair of 2s? Let's compute: best legal is
// a pair (2s) or A-high... while illegal 5-card flush Ah Kh Qh Jh 9h exists.
{
  const hole = [C('h', 14), C('h', 13), C('h', 12), C('h', 11), C('c', 2)];
  const board = [C('h', 9), C('d', 5), C('s', 4), C('c', 3), C('d', 2)];
  const ev = evalBestPLO(hole, board);
  assert.notStrictEqual(ev.score[0], 5, 'PLO must not make a flush from 4 hole cards');
  // Legal best: wheel straight A-2-3-4-5 using Ah+2c and 5d/4s/3c
  // (exactly 2 hole + 3 board) — not a pair, not a flush.
  assert.deepStrictEqual(ev.score, [4, 5], 'best legal hand should be the wheel straight, got ' + JSON.stringify(ev.score));
  console.log('ok (a) 2+3 rule enforced, best =', ev.nameFa, ev.score);
}

// (b) flush beats straight.
{
  const hole = [C('h', 14), C('h', 9), C('h', 7), C('d', 2), C('c', 3)];
  const board = [C('h', 5), C('h', 4), C('h', 6), C('d', 8), C('c', 10)];
  const ev = evalBestPLO(hole, board);
  // Flush: Ah 9h + 6h 5h 4h (exactly 2 hole + 3 board hearts).
  // A straight 6-7-8-9-10 is also possible, but the flush outranks it.
  assert.strictEqual(ev.score[0], 5, 'flush should win, got ' + JSON.stringify(ev.score));
  const straight = eval5([C('s', 6), C('d', 8), C('c', 10), C('d', 5), C('s', 4)]);
  assert.ok(cmpScore(ev.score, straight) > 0, 'flush must outrank straight');
  console.log('ok (b) flush beats straight, best =', ev.nameFa);
}

// (c) split pot: identical best hands tie.
{
  const board = [C('s', 14), C('h', 14), C('d', 13), C('c', 12), C('s', 11)];
  const h1 = [C('s', 2), C('h', 3), C('d', 4), C('c', 5), C('s', 6)];
  const h2 = [C('h', 2), C('d', 3), C('s', 4), C('h', 5), C('c', 6)];
  const e1 = evalBestPLO(h1, board);
  const e2 = evalBestPLO(h2, board);
  assert.strictEqual(cmpScore(e1.score, e2.score), 0, 'identical boards must tie');
  console.log('ok (c) split-pot tie, both =', e1.nameFa, e1.score);
}

// (d) straight flush / royal: 2 hole + 3 board.
{
  const hole = [C('s', 14), C('s', 13), C('h', 2), C('d', 3), C('c', 4)];
  const board = [C('s', 12), C('s', 11), C('s', 10), C('h', 7), C('d', 8)];
  const ev = evalBestPLO(hole, board);
  assert.strictEqual(ev.score[0], 8, 'royal straight flush, got ' + JSON.stringify(ev.score));
  assert.strictEqual(ev.score[1], 14);
  console.log('ok (d) royal straight flush, best =', ev.nameFa);
}

console.log('plo.test.js: all 4 tests passed');
