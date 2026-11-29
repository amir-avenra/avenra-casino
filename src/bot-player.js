// House bot — a permanent server-side player at table 1 so a single human
// can start a hand. Temporary by the owner's decision: to remove it, delete
// the attachHouseBot() call in server.js (and this file). The bot is always
// labelled "🤖 ربات" so players know it is not a person. It plays with house
// chips (no Telegram account, no balance in the store) and rebuys itself
// when it runs low. It only ever sits at table 1.
const { eval5, cmpScore } = require('./plo');

// Best current hand from the available board (3 flop / 4 turn / 5 river):
// every 2 hole cards x every 3 board cards, best by cmpScore.
// (evalBestPLO assumes a full 5-card board — never use it mid-hand.)
function evalCurrent(hole, board) {
  if (!hole || hole.length !== 5 || !board || board.length < 3) return null;
  let best = null;
  for (let h1 = 0; h1 < 4; h1++) {
    for (let h2 = h1 + 1; h2 < 5; h2++) {
      for (let b1 = 0; b1 < board.length - 2; b1++) {
        for (let b2 = b1 + 1; b2 < board.length - 1; b2++) {
          for (let b3 = b2 + 1; b3 < board.length; b3++) {
            const sc = eval5([hole[h1], hole[h2], board[b1], board[b2], board[b3]]);
            if (!best || cmpScore(sc, best) > 0) best = sc;
          }
        }
      }
    }
  }
  return best;
}

const BOT_USER_ID = 'house-bot';
const BOT_NAME = '🤖 ربات';
const BOT_SEAT = 0;
const BOT_BUYIN = 200;
const BOT_MIN_STACK = 40;

// Preflop strength of 5 hole cards (no board yet): pairs, suited cards,
// connectedness and high cards. Roughly 0..12.
function preflopStrength(hole) {
  const ranks = hole.map((c) => c.r);
  const counts = {};
  ranks.forEach((r) => { counts[r] = (counts[r] || 0) + 1; });
  let score = 0;
  Object.values(counts).forEach((n) => {
    if (n === 2) score += 2;
    if (n === 3) score += 5;
    if (n === 4) score += 9;
  });
  const suits = {};
  hole.forEach((c) => { suits[c.s] = (suits[c.s] || 0) + 1; });
  Object.values(suits).forEach((n) => { if (n >= 3) score += (n - 2); });
  score += ranks.filter((r) => r >= 11).length * 0.5;
  const sorted = [...new Set(ranks)].sort((a, b) => a - b);
  let run = 1;
  let best = 1;
  for (let i = 1; i < sorted.length; i++) {
    run = sorted[i] === sorted[i - 1] + 1 ? run + 1 : 1;
    best = Math.max(best, run);
  }
  if (best >= 4) score += 2;
  else if (best === 3) score += 1;
  return score;
}

// One action for the bot: 'fold' | 'call' | 'pot'. Never folds when the
// call is free, and only raises when a pot raise is actually possible.
function decideBotAction(table, seatIdx) {
  const seat = table.seats[seatIdx];
  if (!seat) return 'fold';
  const toCall = table.toCall(seatIdx);
  const canPot = table.potRaiseTo(seatIdx) > table.currentBet;
  const rnd = Math.random();
  if (!seat.hole || seat.hole.length !== 5) return toCall === 0 ? 'call' : 'fold';
  if (table.stage === 'preflop' || table.board.length === 0) {
    const s = preflopStrength(seat.hole);
    if (toCall === 0) return (s >= 6 && rnd < 0.25 && canPot) ? 'pot' : 'call';
    if (s >= 7) return (rnd < 0.25 && canPot) ? 'pot' : 'call';
    if (s >= 4) return rnd < 0.7 ? 'call' : 'fold';
    return rnd < 0.3 ? 'call' : 'fold';
  }
  const ev = evalCurrent(seat.hole, table.board);
  const cat = ev ? ev[0] : 0; // 0..8
  if (toCall === 0) return (cat >= 5 && rnd < 0.3 && canPot) ? 'pot' : 'call';
  if (cat >= 6) return (rnd < 0.3 && canPot) ? 'pot' : 'call';
  if (cat >= 3) return rnd < 0.75 ? 'call' : 'fold';
  if (cat >= 1) return rnd < 0.45 ? 'call' : 'fold';
  return rnd < 0.2 ? 'call' : 'fold';
}

// Delay before the bot acts: 1.5–3.5s in production; tests can fix it with
// the BOT_ACT_DELAY_MS env var.
function botDelayMs() {
  const fixed = Number(process.env.BOT_ACT_DELAY_MS);
  if (Number.isFinite(fixed) && fixed >= 0) return fixed;
  return 9000 + Math.random() * 2000; // ~10s: slow enough to follow the game
}

function attachHouseBot(table) {
  if (table.seatOf(BOT_USER_ID) >= 0) return { ok: true, already: true };
  if (table.seats[BOT_SEAT]) return { ok: false, error: 'seat taken' };
  const r = table.sit(BOT_USER_ID, BOT_NAME, BOT_SEAT, BOT_BUYIN, BOT_BUYIN);
  if (r.ok) {
    const seat = table.seats[BOT_SEAT];
    if (seat) seat.isBot = true;
  }
  return r;
}

function rebuyHouseBot(table) {
  const i = table.seatOf(BOT_USER_ID);
  if (i < 0) return attachHouseBot(table);
  const seat = table.seats[i];
  if (seat.stack < BOT_MIN_STACK) seat.stack = BOT_BUYIN; // house rebuy
  return { ok: true };
}

module.exports = {
  BOT_USER_ID, BOT_NAME, BOT_SEAT, BOT_BUYIN,
  attachHouseBot, rebuyHouseBot, decideBotAction, preflopStrength, botDelayMs, evalCurrent,
};
