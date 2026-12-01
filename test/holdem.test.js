// Unit tests for the Texas Hold'em evaluator (best 5 cards from the
// 2 hole cards + the board — any combination, no forced 2+3).
// Run: node test/holdem.test.js
const assert = require('assert');
const { eval5, evalBestHoldem, scoringCards, cmpScore } = require('../src/holdem');

const C = (s, r) => ({ s, r });

// (a) Best 5 of 7, any combination: the board can play (0 hole cards).
// Hole is rags; the board itself is a royal flush.
{
  const hole = [C('c', 2), C('d', 3)];
  const board = [C('h', 14), C('h', 13), C('h', 12), C('h', 11), C('h', 10)];
  const ev = evalBestHoldem(hole, board);
  assert.deepStrictEqual(ev.score, [8, 14], 'board royal flush plays, got ' + JSON.stringify(ev.score));
  assert.strictEqual(ev.nameEn, 'Royal Flush');
  console.log('ok (a) board plays: royal flush from 0 hole cards, best =', ev.nameFa, ev.score);
}

// (b) flush beats straight.
{
  const hole = [C('h', 14), C('h', 9)];
  const board = [C('h', 6), C('h', 5), C('h', 4), C('d', 8), C('c', 7)];
  const ev = evalBestHoldem(hole, board);
  // Flush: Ah 9h + 6h 5h 4h. A straight 4-5-6-7-8 is also possible,
  // but the flush outranks it.
  assert.strictEqual(ev.score[0], 5, 'flush should win, got ' + JSON.stringify(ev.score));
  const straight = eval5([C('s', 6), C('d', 8), C('c', 7), C('d', 5), C('s', 4)]);
  assert.ok(cmpScore(ev.score, straight) > 0, 'flush must outrank straight');
  console.log('ok (b) flush beats straight, best =', ev.nameFa);
}

// (c) split pot: identical best hands tie.
{
  const board = [C('s', 14), C('h', 14), C('d', 13), C('c', 12), C('s', 11)];
  const h1 = [C('s', 2), C('h', 3)];
  const h2 = [C('h', 2), C('d', 3)];
  const e1 = evalBestHoldem(h1, board);
  const e2 = evalBestHoldem(h2, board);
  assert.strictEqual(cmpScore(e1.score, e2.score), 0, 'identical boards must tie');
  console.log('ok (c) split-pot tie, both =', e1.nameFa, e1.score);
}

// (d) straight flush / royal: 2 hole + board.
{
  const hole = [C('s', 14), C('s', 13)];
  const board = [C('s', 12), C('s', 11), C('s', 10), C('h', 7), C('d', 8)];
  const ev = evalBestHoldem(hole, board);
  assert.strictEqual(ev.score[0], 8, 'royal straight flush, got ' + JSON.stringify(ev.score));
  assert.strictEqual(ev.score[1], 14);
  console.log('ok (d) royal straight flush, best =', ev.nameFa);
}

// (e) scoring cards: only the cards that MAKE the hand light up —
// a pair is 2, two pair is 4, trips is 3, quads is 4; a straight,
// flush, full house or straight flush is all 5; a high card is just
// its top card. Kickers are never part of the highlight.
{
  const cases = [
    { name: 'pair', hole: [C('s', 14), C('d', 14)], board: [C('s', 5), C('h', 7), C('d', 9), C('c', 11), C('h', 12)], n: 2 },
    { name: 'two pair', hole: [C('s', 14), C('s', 13)], board: [C('d', 14), C('d', 13), C('s', 5), C('h', 7), C('d', 9)], n: 4 },
    { name: 'trips', hole: [C('s', 14), C('d', 14)], board: [C('h', 14), C('s', 5), C('h', 7), C('d', 9), C('c', 11)], n: 3 },
    { name: 'straight', hole: [C('s', 14), C('d', 13)], board: [C('h', 12), C('h', 11), C('h', 10), C('s', 5), C('c', 6)], n: 5 },
    { name: 'flush', hole: [C('h', 14), C('h', 13)], board: [C('h', 12), C('h', 11), C('h', 9), C('d', 5), C('c', 6)], n: 5 },
    { name: 'full house', hole: [C('s', 14), C('d', 14)], board: [C('h', 14), C('s', 13), C('d', 13), C('s', 5), C('h', 7)], n: 5 },
    { name: 'quads', hole: [C('s', 14), C('d', 14)], board: [C('h', 14), C('c', 14), C('s', 5), C('h', 7), C('d', 9)], n: 4 },
    { name: 'high card', hole: [C('s', 14), C('d', 13)], board: [C('h', 12), C('h', 11), C('d', 9), C('s', 7), C('c', 5)], n: 1 },
  ];
  for (const t of cases) {
    const ev = evalBestHoldem(t.hole, t.board);
    assert.ok(ev.scoring, 'scoring must be returned for ' + t.name);
    assert.strictEqual(ev.scoring.length, t.n, t.name + ' should highlight ' + t.n + ' cards, got ' + ev.scoring.length + ' (' + JSON.stringify(ev.scoring) + ')');
    // Every scoring card must be one of the 5 cards in the best hand.
    for (const c of ev.scoring) {
      assert.ok(ev.hand.some((h) => h.s === c.s && h.r === c.r), 'scoring card must be in the best hand for ' + t.name);
    }
    // The scoring cards must be exactly the ones that form the hand:
    // a pair's scoring cards are all the same rank; two pair's are the
    // two pair ranks; trips' are one rank; quads' are one rank.
    if (t.name === 'pair' || t.name === 'trips' || t.name === 'quads') {
      assert.strictEqual(new Set(ev.scoring.map((c) => c.r)).size, 1, t.name + ' scoring cards must share one rank');
    }
    if (t.name === 'two pair') {
      assert.strictEqual(new Set(ev.scoring.map((c) => c.r)).size, 2, 'two pair scoring cards must be two ranks');
    }
    console.log('ok (e) scoring:', t.name, '->', ev.scoring.length, 'cards');
  }
}

console.log('holdem.test.js: all 5 tests passed');
