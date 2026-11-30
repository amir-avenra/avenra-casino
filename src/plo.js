// PLO5 hand evaluation. Card: { s: 's'|'h'|'d'|'c', r: 2..14 }.
// A final hand uses EXACTLY 2 hole cards + 3 board cards.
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

// All 2-card combos of the 5 hole cards x all 3-card combos of the board.
// Works with a full board (5 cards) and with a partial board (3 flop /
// 4 turn cards): the best hand so far, which is what a fold win shows
// when the hand ends before the river.
function evalBestPLO(hole, board) {
  if (!hole || hole.length !== 5 || !board || board.length < 3) return null;
  let best = null;
  let bestHand = null;
  for (let h1 = 0; h1 < 4; h1++) {
    for (let h2 = h1 + 1; h2 < 5; h2++) {
      for (let b1 = 0; b1 < board.length - 2; b1++) {
        for (let b2 = b1 + 1; b2 < board.length - 1; b2++) {
          for (let b3 = b2 + 1; b3 < board.length; b3++) {
            const hand = [hole[h1], hole[h2], board[b1], board[b2], board[b3]];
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

module.exports = { eval5, cmpScore, evalBestPLO, scoringCards, newDeck, HAND_FA, HAND_EN };
