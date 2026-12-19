// Hokm card logic shared by the online engine: legal moves, trick winner,
// and the bot (also used to auto-play for a player who timed out, dropped
// or left). Pure functions; the engine owns all state. A card is
// { s: 's'|'h'|'d'|'c', r: 2..14, id }. The heuristics are the same ones the
// single-player table has used: lead a master or a long suit low, follow
// low unless a win is cheap, cut with the lowest trump, discard from the
// weakest side suit.
const SUITS = ['s', 'h', 'd', 'c'];

function legalCards(hand, trick) {
  if (!trick.length) return hand.slice();
  const led = trick[0].card.s;
  const follow = hand.filter((c) => c.s === led);
  return follow.length ? follow : hand.slice();
}

// Seat that is currently winning the (possibly unfinished) trick.
function trickWinner(trick, trump) {
  let best = trick[0];
  for (const t of trick) {
    const c = t.card, b = best.card;
    if (c.s === trump && b.s !== trump) best = t;
    else if (c.s === b.s && c.r > b.r) best = t;
  }
  return best.seat;
}

function newMem() {
  return { bySuit: { s: [], h: [], d: [], c: [] }, voidOf: [{}, {}, {}, {}] };
}
function remember(mem, trick, seat, card) {
  mem.bySuit[card.s].push(card.r);
  if (trick.length) {
    const led = trick[0].card.s;
    if (card.s !== led) mem.voidOf[seat][led] = true; // could not follow suit
  }
}

function topUnseen(mem, trick, suit, hand) {
  const seen = {};
  mem.bySuit[suit].forEach((r) => { seen[r] = true; });
  hand.forEach((c) => { if (c.s === suit) seen[c.r] = true; });
  trick.forEach((t) => { if (t.card.s === suit) seen[t.card.r] = true; });
  for (let r = 14; r >= 2; r--) if (!seen[r]) return r;
  return 0;
}
const isMaster = (mem, trick, card, hand) => card.r > topUnseen(mem, trick, card.s, hand);

function chooseTrump(hand) {
  const honor = { 14: 6, 13: 4, 12: 2.5, 11: 1.5, 10: 0.8 };
  let best = 's', bestScore = -1;
  for (const s of SUITS) {
    const cards = hand.filter((c) => c.s === s);
    let score = cards.length * 4.5 + cards.reduce((a, c) => a + (honor[c.r] || 0.15), 0);
    if (cards.length >= 3) score += 2;
    if (cards.some((c) => c.r === 14) && cards.length >= 2) score += 2;
    if (score > bestScore) { bestScore = score; best = s; }
  }
  return best;
}

function lead(ctx) {
  const { seat, hand, trump: T, hakem, mem, trick } = ctx;
  const trumps = hand.filter((c) => c.s === T).sort((a, b) => b.r - a.r);
  const sides = hand.filter((c) => c.s !== T);
  const hakemTeam = (hakem % 2) === (seat % 2);
  const bySuit = {};
  sides.forEach((c) => { (bySuit[c.s] = bySuit[c.s] || []).push(c); });
  const opp = [(seat + 1) % 4, (seat + 3) % 4];
  const risky = (s) => opp.some((o) => mem.voidOf[o][s]);
  if (trumps.length >= 3 && isMaster(mem, trick, trumps[0], hand) && hakemTeam) return trumps[0];
  if (trumps.length >= 4 && hakemTeam && trumps[0].r >= 13) return trumps[0];
  const masters = sides.filter((c) => isMaster(mem, trick, c, hand) && !risky(c.s));
  if (masters.length) {
    masters.sort((a, b) => (bySuit[b.s].length - bySuit[a.s].length) || (b.r - a.r));
    return masters[0];
  }
  let suits = Object.keys(bySuit).filter((s) => !risky(s));
  if (!suits.length) suits = Object.keys(bySuit);
  if (suits.length) {
    suits.sort((a, b) => bySuit[b].length - bySuit[a].length);
    return bySuit[suits[0]].slice().sort((a, b) => a.r - b.r)[0];
  }
  return trumps[0];
}

function discard(hand, T) {
  const sides = hand.filter((c) => c.s !== T);
  if (!sides.length) return hand.slice().sort((a, b) => a.r - b.r)[0];
  const by = {};
  sides.forEach((c) => { (by[c.s] = by[c.s] || []).push(c); });
  let best = null, bestScore = 1e9;
  for (const s of Object.keys(by)) {
    const l = by[s].slice().sort((a, b) => a.r - b.r);
    const guard = l.some((c) => c.r >= 13) ? 40 : 0;
    const sc = l.length * 3 + guard + l[0].r * 0.5;
    if (sc < bestScore) { bestScore = sc; best = l[0]; }
  }
  return best;
}

// ctx: { seat, hand, trick:[{seat,card}], trump, hakem, mem }
function chooseCard(ctx) {
  const { seat, hand, trick, trump: T, mem } = ctx;
  const partner = (seat + 2) % 4;
  const led = trick.length ? trick[0].card.s : null;
  const byRank = (a, b) => a.r - b.r;
  const follow = led ? hand.filter((c) => c.s === led).sort(byRank) : [];
  if (led && follow.length === 1) return follow[0];
  if (!led) return lead(ctx);
  const pos = trick.length, last = pos === 3;
  const winner = trickWinner(trick, T);
  const winCard = trick.find((t) => t.seat === winner).card;
  const partnerWinning = winner === partner;
  if (follow.length) {
    if (winCard.s !== led) return follow[0];
    if (partnerWinning) {
      if (last || isMaster(mem, trick, winCard, hand)) return follow[0];
      const topU = topUnseen(mem, trick, led, hand);
      if (winCard.r < topU && pos === 2) {
        const over = follow.filter((c) => c.r > winCard.r && c.r > topU);
        if (over.length) return over[0];
      }
      return follow[0];
    }
    const beaters = follow.filter((c) => c.r > winCard.r);
    if (!beaters.length) return follow[0];
    if (last) return beaters[0];
    const masters = beaters.filter((c) => isMaster(mem, trick, c, hand));
    if (masters.length) return masters[0];
    if (pos === 1) return follow[0];
    return beaters[beaters.length - 1];
  }
  const trumps = hand.filter((c) => c.s === T).sort(byRank);
  if (winCard.s === T) {
    const higher = trumps.filter((c) => c.r > winCard.r);
    if (!partnerWinning && higher.length) return higher[0];
    return discard(hand, T);
  }
  if (partnerWinning && (last || isMaster(mem, trick, winCard, hand))) return discard(hand, T);
  if (trumps.length) return trumps[0];
  return discard(hand, T);
}

// The card a player who ran out of time gets: shed the lowest non-trump.
function autoCard(hand, trick, trump) {
  const legal = legalCards(hand, trick);
  legal.sort((a, b) => {
    const at = a.s === trump ? 1 : 0, bt = b.s === trump ? 1 : 0;
    if (at !== bt) return at - bt;
    return a.r - b.r;
  });
  return legal[0] || null;
}

module.exports = { SUITS, legalCards, trickWinner, newMem, remember, chooseTrump, chooseCard, autoCard };
