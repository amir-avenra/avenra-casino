// Full hand-rules audit (owner's request, 2026-11-30): verify every
// category, the flush rule, the PLO 2-hole + 3-board rule, and the
// ranking order. Three Aces must be Three of a Kind, never a flush.
const assert = require('node:assert');
const { eval5, evalBestPLO, cmpScore, HAND_EN } = require('../src/plo');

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
  const rf = evalBestPLO(hand('Th', 'Jh', 'Qh', 'Kh', 'Ah'), hand('2c', '3d'));
  check(rf === null, 'evalBestPLO returns null when the board has fewer than 3 cards');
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

  // (7) PLO rule: exactly 2 hole + 3 board. A flush that would need
  // 3 hole cards must NOT count.
  // Hole has 3 hearts, board has 2 hearts: using 3 hole hearts + 2
  // board hearts would be a flush, but PLO forbids it (max 2 hole).
  // Best legal hand: 2 hole hearts + 3 board (only 2 hearts on board
  // + 1 non-heart) = at most 4 hearts, so NO flush.
  const ploNoFlush = evalBestPLO(
    hand('Ah', 'Kh', 'Qh', '2c', '3d'),   // 3 hearts in hand
    hand('Jh', 'Th', '9s', '8c', '7d')    // 2 hearts on board
  );
  check(ploNoFlush.score[0] !== 5, '3 hole hearts + 2 board hearts is NOT a flush in PLO (needs exactly 2 hole), got ' + HAND_EN[ploNoFlush.score[0]]);
  // But 2 hole hearts + 3 board hearts IS a flush.
  // (Hearts chosen so they do NOT also make a straight: A-9 + Q-7-5.)
  const ploFlush = evalBestPLO(
    hand('Ah', '9h', '2c', '3d', '4s'),   // 2 hearts in hand
    hand('Qh', '7h', '5h', 'Ks', '8c')    // 3 hearts on board
  );
  check(ploFlush.score[0] === 5, '2 hole hearts + 3 board hearts IS a flush, got ' + HAND_EN[ploFlush.score[0]]);
  check(ploFlush.nameEn === 'Flush', 'PLO flush name is Flush');

  // (8) Royal Flush name: A-high straight flush is called Royal Flush.
  const royal5 = eval5(hand('Th', 'Jh', 'Qh', 'Kh', 'Ah'));
  check(royal5[0] === 8 && royal5[1] === 14, 'royal straight flush scores [8,14]');
  const ploSF = evalBestPLO(
    hand('Th', 'Jh', '2c', '3d', '4s'),
    hand('Qh', 'Kh', 'Ah', '9s', '8c')
  );
  check(ploSF.score[0] === 8 && ploSF.score[1] === 14, 'PLO royal straight flush scores [8,14]');
  check(ploSF.nameEn === 'Royal Flush', 'PLO royal is named Royal Flush, got ' + ploSF.nameEn);

  // (9) Three Aces in a real PLO hand: hole has 2 Aces, board has 1 Ace.
  const ploTrips = evalBestPLO(
    hand('As', 'Ah', '2c', '3d', '4s'),
    hand('Ad', 'Kd', 'Qh', '9s', '8c')
  );
  check(ploTrips.score[0] === 3, 'PLO three Aces is Three of a Kind, got ' + HAND_EN[ploTrips.score[0]]);
  check(ploTrips.nameEn === 'Three of a Kind', 'PLO three Aces name is Three of a Kind');

  console.log('ok rules-audit: ' + n + ' checks, flush/trips/straight-flush/royal/PLO 2+3 all correct');
  process.exit(0);
})();
