// Texas Hold'em hand evaluation. Card: { s: 's'|'h'|'d'|'c', r: 2..14 }.
// A final hand is the BEST 5 cards from the player's 2 hole cards + the
// board (3 flop / 4 turn / 5 river) — any combination, no forced 2+3.
// Categories: 0 high card, 1 pair, 2 two pair, 3 trips, 4 straight,
// 5 flush, 6 full house, 7 quads, 8 straight flush (royal = 8 with high 14).
const HAND_FA = [
  'کارت بالا', 'یک جفت', 'دو جفت', 'سه‌تایی',
  'استریت (ردیف)', 'فلاش (هم‌خال)', 'فول‌هاوس',
  'چهارتایی (کار)', 'استریت فلاش'
];
// English category names (shown on the table: "Straight", "Two Pair", ...).
const HAND_EN = [
  'High Card', 'Pair', 'Two Pair', 'Three of a Kind',
  'Straight', 'Flush', 'Full House',
  'Four of a Kind', 'Straight Flush'
];

function eval5(cards) {
  const ranks = cards.map((c) => c.r).sort((a, b) => b - a);
  const flush = cards.every((c) => c.s === cards[0].s);
  const uniq = ranks.filter((r, i) => ranks.indexOf(r) === i);
  let straight = false;
  let sHigh = 0;
  if (uniq.length === 5) {
    if (uniq[0] - uniq[4] === 4) { straight = true; sHigh = uniq[0]; }
    else if (uniq.join() === '14,5,4,3,2') { straight = true; sHigh = 5; }
  }
  const counts = {};
  ranks.forEach((r) => { counts[r] = (counts[r] || 0) + 1; });
  const groups = Object.keys(counts)
    .map((r) => ({ r: +r, n: counts[r] }))
    .sort((a, b) => b.n - a.n || b.r - a.r);
  if (straight && flush) return [8, sHigh];
  if (groups[0].n === 4) return [7, groups[0].r, groups[1].r];
  if (groups[0].n === 3 && groups[1].n === 2) return [6, groups[0].r, groups[1].r];
  if (flush) return [5].concat(ranks);
  if (straight) return [4, sHigh];
  if (groups[0].n === 3) {
    return [3, groups[0].r].concat(groups.slice(1).map((g) => g.r).sort((a, b) => b - a));
  }
  if (groups[0].n === 2 && groups[1].n === 2) {
    const pairs = groups.slice(0, 2).map((g) => g.r).sort((a, b) => b - a);
    return [2].concat(pairs, [groups[2].r]);
  }
  if (groups[0].n === 2) {
    return [1, groups[0].r].concat(groups.slice(1).map((g) => g.r).sort((a, b) => b - a));
  }
  return [0].concat(ranks);
}

function cmpScore(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] || 0) - (b[i] || 0);
    if (d) return d;
  }
  return 0;
}

// The cards that actually MAKE the hand — the scoring cards, not the
// kickers. A pair is 2 cards, two pair is 4, trips is 3, quads is 4;
// a straight, flush, full house or straight flush is all 5. A high
// card has no made hand, so only its top card decides it. The table
// highlights exactly these, so a pair never lights up its kickers.
function scoringCards(hand, score) {
  const cat = score[0];
  if (cat === 8 || cat === 6 || cat === 5 || cat === 4) return hand.slice();
  if (cat === 7) return hand.filter((c) => c.r === score[1]);
  if (cat === 3) return hand.filter((c) => c.r === score[1]);
  if (cat === 2) return hand.filter((c) => c.r === score[1] || c.r === score[2]);
  if (cat === 1) return hand.filter((c) => c.r === score[1]);
  const top = score[1];
  return hand.filter((c) => c.r === top).slice(0, 1);
}

// Best 5-card hand from the 2 hole cards + the board (3 flop / 4 turn /
// 5 river): every 5-card combination of the combined cards, best by
// cmpScore. Works with a partial board, which is what a fold win shows
// when the hand ends before the river.
function evalBestHoldem(hole, board) {
  if (!hole || hole.length !== 2 || !board || board.length < 3) return null;
  const all = hole.concat(board);
  const n = all.length;
  let best = null;
  let bestHand = null;
  for (let a = 0; a < n - 4; a++) {
    for (let b = a + 1; b < n - 3; b++) {
      for (let c = b + 1; c < n - 2; c++) {
        for (let d = c + 1; d < n - 1; d++) {
          for (let e = d + 1; e < n; e++) {
            const hand = [all[a], all[b], all[c], all[d], all[e]];
            const sc = eval5(hand);
            if (!best || cmpScore(sc, best) > 0) { best = sc; bestHand = hand; }
          }
        }
      }
    }
  }
  if (!best) return null;
  return { score: best, hand: bestHand, scoring: scoringCards(bestHand, best), nameFa: HAND_FA[best[0]], nameEn: best[0] === 8 && best[1] === 14 ? 'Royal Flush' : HAND_EN[best[0]] };
}

function newDeck() {
  const suits = ['s', 'h', 'd', 'c'];
  const deck = [];
  for (const s of suits) for (let r = 2; r <= 14; r++) deck.push({ s, r });
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

module.exports = { eval5, cmpScore, evalBestHoldem, scoringCards, newDeck, HAND_FA, HAND_EN };
