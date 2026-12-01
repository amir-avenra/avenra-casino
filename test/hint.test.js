// Hand-strength hint (client): postflop it must use exactly 2 hole cards
// + 3 board cards (PLO), never the hole cards alone. Preflop (no board)
// it shows what you HOLD — a pair, two pairs, trips or quads among the 5
// hole cards (the owner's choice: three of a kind in hand reads
// "Three of a Kind" preflop). Straights/flushes are NOT shown preflop
// (only 2 hole cards are usable in the final hand), but two pairs in hand
// IS "Two Pair" — showing just "Pair" for 9-9-6-6 looked like a bug.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'tools', 'plo-client.js'), 'utf8');
function grab(name) {
  const i = src.indexOf('function ' + name);
  if (i < 0) throw new Error('not found: ' + name);
  let j = src.indexOf('{', i), depth = 0;
  for (let k = j; k < src.length; k++) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}') { depth--; if (depth === 0) return src.slice(i, k + 1); }
  }
  throw new Error('unbalanced: ' + name);
}
const HAND_EN = ['High Card', 'Pair', 'Two Pair', 'Three of a Kind', 'Straight', 'Flush', 'Full House', 'Four of a Kind', 'Straight Flush'];
const fns = grab('pkEval5') + '\n' + grab('pkCmpScore') + '\n' + grab('pkBestHand') + '\n' + grab('pkHandHint');
const pkHandHint = new Function('HAND_EN', fns + '\nreturn pkHandHint;')(HAND_EN);
const C = (s, r) => ({ s, r }); // s = suit 0..3, r = rank 2..14

// The hint uses the board, not just the hole cards.
assert.equal(pkHandHint([C(0, 14), C(0, 13), C(1, 12), C(2, 11), C(3, 2)], [C(0, 10), C(0, 5), C(0, 3)]), 'Flush', 'flush from 2 hole + 3 board');
assert.equal(pkHandHint([C(1, 10), C(2, 9), C(0, 14), C(3, 13), C(1, 2)], [C(2, 8), C(0, 7), C(1, 6)]), 'Straight', 'straight from 2 hole + 3 board');
assert.equal(pkHandHint([C(0, 14), C(1, 13), C(2, 12), C(3, 11), C(1, 2)], [C(2, 14), C(0, 13), C(3, 14)]), 'Full House', 'full house from 2 hole + 3 board');
assert.equal(pkHandHint([C(0, 14), C(1, 14), C(2, 12), C(3, 11), C(1, 2)], [C(2, 14), C(3, 14), C(0, 5)]), 'Four of a Kind', 'four of a kind from 2 hole + 3 board');
assert.equal(pkHandHint([C(0, 9), C(0, 8), C(2, 12), C(3, 11), C(1, 2)], [C(0, 7), C(0, 6), C(0, 5)]), 'Straight Flush', 'straight flush from 2 hole + 3 board');
assert.equal(pkHandHint([C(0, 14), C(1, 13), C(2, 12), C(3, 11), C(1, 2)], [C(2, 14), C(3, 13), C(0, 5)]), 'Two Pair', 'two pair from 2 hole + 3 board');
// A better hand on the board beats a pair in hand.
assert.equal(pkHandHint([C(0, 14), C(1, 14), C(0, 13), C(2, 11), C(3, 2)], [C(0, 10), C(0, 5), C(0, 3)]), 'Flush', 'board flush beats a pair in hand');
// Turn (4 board cards) and river (5 board cards) also use the board.
assert.equal(pkHandHint([C(0, 14), C(0, 13), C(2, 12), C(3, 11), C(1, 2)], [C(0, 10), C(0, 5), C(0, 3), C(1, 7)]), 'Flush', 'flush on the turn');
assert.equal(pkHandHint([C(0, 14), C(0, 13), C(2, 12), C(3, 11), C(1, 2)], [C(0, 10), C(0, 5), C(0, 3), C(1, 7), C(2, 9)]), 'Flush', 'flush on the river');
// Preflop: what you hold — pair, two pairs, trips, quads. No board,
// so no straight/flush.
assert.equal(pkHandHint([C(0, 14), C(1, 14), C(2, 12), C(3, 11), C(1, 2)], []), 'Pair', 'preflop pair');
assert.equal(pkHandHint([C(0, 9), C(1, 9), C(2, 6), C(3, 6), C(1, 12)], []), 'Two Pair', 'preflop two pairs in hand (9-9-6-6)');
assert.equal(pkHandHint([C(0, 14), C(1, 14), C(2, 14), C(3, 11), C(1, 2)], []), 'Three of a Kind', 'preflop trips in hand shows Three of a Kind (owner choice)');
assert.equal(pkHandHint([C(0, 14), C(1, 14), C(2, 14), C(3, 14), C(1, 2)], []), 'Four of a Kind', 'preflop four in hand shows Four of a Kind (owner choice)');
// The same hand after the flop: trips in hand with no matching board
// card stays a Pair (no downgrade from "Three of a Kind" to "Pair").
assert.equal(pkHandHint([C(0, 14), C(1, 14), C(2, 14), C(3, 11), C(1, 2)], [C(0, 5), C(1, 2), C(2, 7)]), 'Pair', 'trips in hand, no board match: Pair');
// …but with a matching board card it IS Three of a Kind (2 hole + 1 board).
assert.equal(pkHandHint([C(0, 14), C(1, 14), C(2, 14), C(3, 11), C(1, 2)], [C(0, 14), C(1, 5), C(2, 2)]), 'Three of a Kind', 'trips via 2 hole + 1 board');
assert.equal(pkHandHint([C(0, 14), C(1, 13), C(2, 12), C(3, 11), C(1, 2)], []), '', 'preflop high card shows nothing');
assert.equal(pkHandHint([C(0, 14), C(0, 13), C(0, 12), C(0, 11), C(0, 10)], []), '', 'preflop five suited/sequential cards is not a flush or straight');
console.log('ok hint: board counts (2 hole + 3 board), preflop shows pairs held');
