// Full hand-rules audit (owner's request, 2026-11-30): verify every
// category, the flush rule, the Hold'em best-5-of-7 rule, and the
// ranking order. Three Aces must be Three of a Kind, never a flush.
const assert = require('node:assert');
const { eval5, evalBestHoldem, cmpScore, HAND_EN } = require('../src/holdem');

// Card helper: 'As' = Ace of spades, 'Kh' = King of hearts, 'Td' = Ten of diamonds.
function C(str) {
  const r = { '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, T: 10, J: 11, Q: 12, K: 13, A: 14 }[str[0]];
  return { s: str[1], r };
}
function hand(...strs) { return strs.map(C); }
function cat(cards) { return eval5(cards)[0]; }
function name(cards) { return HAND_EN[cat(cards)]; }

let n = 0;
function check(cond, msg) { n++; assert.ok(cond, msg); }

(function () {
  // (1) Flush = 5 cards, all the same suit.
  check(cat(hand('Ah', 'Kh', 'Qh', 'Jh', '9h')) === 5, 'five hearts is a Flush');
  check(name(hand('Ah', 'Kh', 'Qh', 'Jh', '9h')) === 'Flush', 'flush name is Flush');
  // 4 of one suit + 1 of another is NOT a flush.
  check(cat(hand('Ah', 'Kh', 'Qh', 'Jh', '9s')) !== 5, 'four hearts + one spade is NOT a flush');
  check(cat(hand('Ah', 'Kh', 'Qh', 'Jh', '9s')) === 0, 'four hearts + one spade is just High Card');

  // (2) Three Aces = Three of a Kind, NEVER a flush (the owner's question).
  check(cat(hand('As', 'Ah', 'Ad', 'Kc', 'Qd')) === 3, 'three Aces is Three of a Kind, got ' + name(hand('As', 'Ah', 'Ad', 'Kc', 'Qd')));
  check(cat(hand('As', 'Ah', 'Ad', 'Kc', 'Qd')) !== 5, 'three Aces is NOT a flush');
  check(name(hand('As', 'Ah', 'Ad', 'Kc', 'Qd')) === 'Three of a Kind', 'three Aces name is Three of a Kind');
  // Even three Aces all in hearts is impossible (only one Ace of hearts),
  // but three Aces + two hearts is still trips, not a flush.
  check(cat(hand('As', 'Ah', 'Ad', 'Kh', 'Qh')) === 3, 'three Aces + two hearts is still Three of a Kind');

  // (3) Straight flush and royal flush.
  check(cat(hand('Th', 'Jh', 'Qh', 'Kh', 'Ah')) === 8, 'T-J-Q-K-A hearts is a Straight Flush');
  const rf = evalBestHoldem(hand('Th', 'Jh'), hand('2c', '3d'));
  check(rf === null, 'evalBestHoldem returns null when the board has fewer than 3 cards');
  check(cat(hand('9s', 'Ts', 'Js', 'Qs', 'Ks')) === 8, '9-T-J-Q-K spades is a Straight Flush');
  check(cat(hand('5h', '6h', '7h', '8h', '9h')) === 8, '5-6-7-8-9 hearts is a Straight Flush');

  // (4) Wheel straight A-2-3-4-5 (high 5), not a flush unless suited.
  const wheel = eval5(hand('Ah', '2d', '3c', '4s', '5h'));
  check(wheel[0] === 4 && wheel[1] === 5, 'A-2-3-4-5 is a Straight with high 5, got ' + JSON.stringify(wheel));
  const wheelFlush = eval5(hand('Ah', '2h', '3h', '4h', '5h'));
  check(wheelFlush[0] === 8 && wheelFlush[1] === 5, 'A-2-3-4-5 suited is a Straight Flush with high 5');

  // (5) Every category, in order.
  check(cat(hand('As', 'Kd', 'Qh', 'Jc', '9s')) === 0, 'A-K-Q-J-9 mixed is High Card');
  check(cat(hand('As', 'Ah', 'Kd', 'Qh', 'Jc')) === 1, 'one pair of Aces is a Pair');
  check(cat(hand('As', 'Ah', 'Kd', 'Kh', 'Jc')) === 2, 'Aces + Kings is Two Pair');
  check(cat(hand('As', 'Ah', 'Ad', 'Kd', 'Qh')) === 3, 'three Aces is Three of a Kind');
  check(cat(hand('9s', 'Th', 'Jd', 'Qc', 'Kh')) === 4, '9-T-J-Q-K mixed is a Straight');
  check(cat(hand('2h', '5h', '7h', '9h', 'Kh')) === 5, 'five hearts is a Flush');
  check(cat(hand('As', 'Ah', 'Ad', 'Kd', 'Kh')) === 6, 'Aces full of Kings is a Full House');
  check(cat(hand('As', 'Ah', 'Ad', 'Ac', 'Kd')) === 7, 'four Aces is Four of a Kind');
  check(cat(hand('Th', 'Jh', 'Qh', 'Kh', 'Ah')) === 8, 'royal is a Straight Flush');

  // (6) Ranking order: each category beats the one below it.
  const ordered = [
    hand('As', 'Kd', 'Qh', 'Jc', '9s'),       // 0 high card
    hand('As', 'Ah', 'Kd', 'Qh', 'Jc'),       // 1 pair
    hand('As', 'Ah', 'Kd', 'Kh', 'Jc'),       // 2 two pair
    hand('As', 'Ah', 'Ad', 'Kd', 'Qh'),       // 3 trips
    hand('9s', 'Th', 'Jd', 'Qc', 'Kh'),       // 4 straight
    hand('2h', '5h', '7h', '9h', 'Kh'),       // 5 flush
    hand('As', 'Ah', 'Ad', 'Kd', 'Kh'),       // 6 full house
    hand('As', 'Ah', 'Ad', 'Ac', 'Kd'),       // 7 quads
    hand('9s', 'Ts', 'Js', 'Qs', 'Ks'),       // 8 straight flush
  ];
  for (let i = 0; i < ordered.length - 1; i++) {
    const lo = eval5(ordered[i]), hi = eval5(ordered[i + 1]);
    check(cmpScore(hi, lo) > 0, HAND_EN[hi[0]] + ' must beat ' + HAND_EN[lo[0]]);
  }
  // A flush beats a straight and trips, but loses to a full house.
  check(cmpScore(eval5(hand('2h', '5h', '7h', '9h', 'Kh')), eval5(hand('9s', 'Th', 'Jd', 'Qc', 'Kh'))) > 0, 'Flush beats Straight');
  check(cmpScore(eval5(hand('2h', '5h', '7h', '9h', 'Kh')), eval5(hand('As', 'Ah', 'Ad', 'Kd', 'Qh'))) > 0, 'Flush beats Three of a Kind');
  check(cmpScore(eval5(hand('2h', '5h', '7h', '9h', 'Kh')), eval5(hand('As', 'Ah', 'Ad', 'Kd', 'Kh'))) < 0, 'Flush loses to Full House');

  // (7) Hold'em rule: best 5 cards from the 2 hole + the board, any
  // combination — 0, 1 or 2 hole cards may be used. A flush that uses
  // 1 hole card + 4 board cards DOES count, and a flush (or better)
  // on the board alone plays with 0 hole cards.
  // 1 hole heart + 4 board hearts IS a flush.
  const heFlush1 = evalBestHoldem(
    hand('Ah', '2c'),   // 1 heart in hand
    hand('Kh', 'Qh', 'Jh', '9h', '5d')    // 4 hearts on board
  );
  check(heFlush1.score[0] === 5, '1 hole heart + 4 board hearts IS a flush in Holdem, got ' + HAND_EN[heFlush1.score[0]]);
  // 0 hole cards: the board's royal flush plays.
  const heBoard = evalBestHoldem(
    hand('2c', '3d'),   // rags in hand
    hand('Ah', 'Kh', 'Qh', 'Jh', 'Th')    // royal flush on board
  );
  check(heBoard.score[0] === 8 && heBoard.score[1] === 14, 'board royal flush plays with 0 hole cards, got ' + HAND_EN[heBoard.score[0]]);
  check(heBoard.nameEn === 'Royal Flush', 'board royal is named Royal Flush');
  // 2 hole hearts + 3 board hearts IS a flush.
  // (Hearts chosen so they do NOT also make a straight: A-9 + Q-7-5.)
  const heFlush = evalBestHoldem(
    hand('Ah', '9h'),   // 2 hearts in hand
    hand('Qh', '7h', '5h', 'Ks', '8c')    // 3 hearts on board
  );
  check(heFlush.score[0] === 5, '2 hole hearts + 3 board hearts IS a flush, got ' + HAND_EN[heFlush.score[0]]);
  check(heFlush.nameEn === 'Flush', 'Holdem flush name is Flush');

  // (8) Royal Flush name: A-high straight flush is called Royal Flush.
  const royal5 = eval5(hand('Th', 'Jh', 'Qh', 'Kh', 'Ah'));
  check(royal5[0] === 8 && royal5[1] === 14, 'royal straight flush scores [8,14]');
  const heSF = evalBestHoldem(
    hand('Th', 'Jh'),
    hand('Qh', 'Kh', 'Ah', '9s', '8c')
  );
  check(heSF.score[0] === 8 && heSF.score[1] === 14, 'Holdem royal straight flush scores [8,14]');
  check(heSF.nameEn === 'Royal Flush', 'Holdem royal is named Royal Flush, got ' + heSF.nameEn);

  // (9) Three Aces in a real Hold'em hand: 2 hole Aces + 1 board Ace,
  // and 1 hole Ace + 2 board Aces (Hold'em allows either).
  const heTrips = evalBestHoldem(
    hand('As', 'Ah'),
    hand('Ad', 'Kd', 'Qh', '9s', '8c')
  );
  check(heTrips.score[0] === 3, 'Holdem three Aces is Three of a Kind, got ' + HAND_EN[heTrips.score[0]]);
  check(heTrips.nameEn === 'Three of a Kind', 'Holdem three Aces name is Three of a Kind');
  const heTrips1 = evalBestHoldem(
    hand('As', '2c'),
    hand('Ah', 'Ad', 'Kd', 'Qh', '9s')
  );
  check(heTrips1.score[0] === 3, 'Holdem three Aces via 1 hole + 2 board is Three of a Kind, got ' + HAND_EN[heTrips1.score[0]]);

  console.log('ok rules-audit: ' + n + ' checks, flush/trips/straight-flush/royal/Holdem best-5-of-7 all correct');
  process.exit(0);
})();
