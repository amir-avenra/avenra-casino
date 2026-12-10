// House bot — a permanent server-side player at table 1 so a single human
// can start a hand. Temporary by the owner's decision: to remove it, delete
// the attachHouseBot() call in server.js (and this file). The bot is always
// labelled "🤖 ربات" so players know it is not a person. It plays with house
// chips (no Telegram account, no balance in the store) and rebuys itself
// when it runs low. It only ever sits at table 1.
const { evalBestHoldem, eval5, cmpScore } = require('./holdem');

// Best current hand from the available board (3 flop / 4 turn / 5 river):
// the best 5 cards from the 2 hole cards + the board, by cmpScore.
// (evalBestHoldem works with a partial board, so it is safe mid-hand.)
function evalCurrent(hole, board) {
  if (!hole || hole.length !== 2 || !board || board.length < 3) return null;
  const ev = evalBestHoldem(hole, board);
  return ev ? ev.score : null;
}

const BOT_USER_ID = 'house-bot';
const BOT_NAME = '🤖 ربات';
const BOT_SEAT = 0;
const BOT_BUYIN = 200;
const BOT_MIN_STACK = 40;

// Preflop strength of 2 hole cards (Hold'em): pocket pairs, suited cards,
// connectedness and high cards. Roughly 0..10 — strong hands score 7+,
// medium hands 4..7, weak hands below 4.
function preflopStrength(hole) {
  if (!hole || hole.length !== 2) return 0;
  const [a, b] = hole;
  const hi = Math.max(a.r, b.r), lo = Math.min(a.r, b.r);
  if (a.r === b.r) return 4 + (a.r - 2) * 0.5; // pocket pair: 2s -> 4, Aces -> 10
  let score = (hi + lo) / 4;
  if (a.s === b.s) score += 1; // suited
  const gap = hi - lo;
  if (gap === 1) score += 1; // connected
  else if (gap === 2) score += 0.5; // one-gap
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
  if (!seat.hole || seat.hole.length !== 2) return toCall === 0 ? 'call' : 'fold';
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

// Delay before the bot acts: RANDOM 4–7 seconds in production — the
// player's own action stays instant (optimistic feedback), but the bot
// waits a few seconds before replying so everyone can follow the game:
// its action pill stays visible and the flow never becomes a blur.
// Amir asked for this explicitly (2026-12-10): first a fixed 2s pause
// (head b1d0efe), then — still too fast, "بازی مشخص نیست" — random
// 4–7s. Random, not fixed, so the bot feels like a thinking human
// instead of a metronome. Tests can fix a delay with
// the BOT_ACT_DELAY_MS env var.
function botDelayMs() {
  const fixed = Number(process.env.BOT_ACT_DELAY_MS);
  if (Number.isFinite(fixed) && fixed >= 0) return fixed;
  return 4000 + Math.random() * 3000; // random 4–7s pause before the bot replies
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
