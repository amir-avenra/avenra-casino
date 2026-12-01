// Hand-strength hint (client, Texas Hold'em): the hint is the best 5
// cards from the 2 hole cards + the board — any combination, no forced
// 2+3. Preflop (no board) a pocket pair shows "Pair", anything else
// shows nothing (there is no made hand yet).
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
assert.equal(pkHandHint([C(0, 14), C(0, 13)], [C(0, 12), C(0, 11), C(0, 10)]), 'Royal Flush', 'royal flush from 2 hole + 3 board');
assert.equal(pkHandHint([C(0, 13), C(0, 12)], [C(0, 11), C(0, 10), C(0, 9)]), 'Straight Flush', 'straight flush from 2 hole + 3 board');
assert.equal(pkHandHint([C(0, 14), C(0, 13)], [C(0, 10), C(0, 5), C(0, 3)]), 'Flush', 'flush from 2 hole + 3 board');
assert.equal(pkHandHint([C(1, 10), C(2, 9)], [C(2, 8), C(0, 7), C(1, 6)]), 'Straight', 'straight from 2 hole + 3 board');
assert.equal(pkHandHint([C(0, 14), C(1, 13)], [C(2, 14), C(0, 13), C(3, 14)]), 'Full House', 'full house from 2 hole + 3 board');
assert.equal(pkHandHint([C(0, 14), C(1, 14)], [C(2, 14), C(3, 14), C(0, 5)]), 'Four of a Kind', 'four of a kind from 2 hole + 3 board');
assert.equal(pkHandHint([C(0, 14), C(1, 13)], [C(2, 14), C(3, 13), C(0, 5)]), 'Two Pair', 'two pair from 2 hole + 3 board');
// A pocket pair stays a Pair when the board adds nothing (here only
// 3 hearts on the board + 1 in hand = 4, not a flush).
assert.equal(pkHandHint([C(0, 14), C(1, 14)], [C(0, 10), C(0, 5), C(0, 3)]), 'Pair', 'pocket Aces stay a Pair when the board has no flush');
// …but a board flush beats a pocket pair (the board can play).
assert.equal(pkHandHint([C(1, 14), C(2, 14)], [C(0, 10), C(0, 5), C(0, 3), C(0, 7), C(0, 9)]), 'Flush', 'board flush beats a pocket pair');
// Turn (4 board cards) and river (5 board cards) also use the board.
assert.equal(pkHandHint([C(0, 14), C(0, 13)], [C(0, 10), C(0, 5), C(0, 3), C(1, 7)]), 'Flush', 'flush on the turn');
assert.equal(pkHandHint([C(0, 14), C(0, 13)], [C(0, 10), C(0, 5), C(0, 3), C(1, 7), C(2, 9)]), 'Flush', 'flush on the river');
// Hold'em: the board can play — a board flush counts with 0 hole cards.
assert.equal(pkHandHint([C(0, 2), C(1, 3)], [C(0, 14), C(0, 13), C(0, 12), C(0, 11), C(0, 10)]), 'Royal Flush', 'board royal flush plays');
// Preflop: pocket pair shows Pair, anything else shows nothing.
assert.equal(pkHandHint([C(0, 14), C(1, 14)], []), 'Pair', 'preflop pocket pair');
assert.equal(pkHandHint([C(0, 14), C(1, 13)], []), '', 'preflop unpaired cards show nothing');
assert.equal(pkHandHint([C(0, 14), C(0, 13)], []), '', 'preflop suited unpaired cards show nothing');
// Trips: one hole Ace + two board Aces is Three of a Kind (Hold'em
// allows 1 hole + 2 board).
assert.equal(pkHandHint([C(0, 14), C(1, 2)], [C(2, 14), C(3, 14), C(0, 5)]), 'Three of a Kind', 'trips via 1 hole + 2 board');
console.log('ok hint: best 5 of 7 (Holdem), preflop pocket pair only');
