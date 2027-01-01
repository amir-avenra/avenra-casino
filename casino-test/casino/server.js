// Casino — real online multiplayer Texas Hold'em poker (Telegram Mini App only).
// Serves the casino HTML from /public and runs the poker tables over
// WebSocket at /ws. No real money: play coins only (server-side balances).
// Identity: Telegram initData, verified with TELEGRAM_BOT_TOKEN — the same
// pattern as the exchange server. Guest mode exists ONLY for local testing
// (ALLOW_GUEST=true) and is off by default.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');
const { verifyInitData } = require('./src/telegram');
const { createStore } = require('./src/store');
const { Table } = require('./src/table');
const { attachHouseBot, BOT_USER_ID } = require('./src/bot-player');
const { PenaltyMatch, PENALTY_STAKES, PENALTY_BOT_USER_ID, PENALTY_BOT_NAME } = require('./src/penalty');
const { NardiMatch, NARDI_STAKES } = require('./src/nardi');
const { NardiRooms } = require('./src/nardi-rooms');
const { HokmMatch, HOKM_STAKES } = require('./src/hokm');
const { HokmRooms } = require('./src/hokm-rooms');
const { TradeMatch, TRADE_STAKES } = require('./src/trade');
const { TradeRooms } = require('./src/trade-rooms');
const { TradeBot, TRADE_BOT_NAME, normalizeDifficulty } = require('./src/trade-bot');
const { TradeNormalMatch, TradeNormalBot, NORMAL_STAKES } = require('./src/trade-normal');
const { BtcFeed } = require('./src/btc-feed');
const { RaceMatch, RACE_STAKES, RACE_BOT_USER_ID, RACE_BOT_NAME, trackData } = require('./src/race');
const { fetchAvatar, avatarRouter } = require('./src/avatars');
const { startBot, isAdminId, callApi: tgCallApi } = require('./src/bot');
const { makeNotifier: makeTradeNotifier } = require('./src/notify');
const { createAdminRouter } = require('./src/admin');
const { createWheel } = require('./src/wheel');
const { CrashEngine } = require('./src/crash');
const { securityHeaders, clientIp, createRateLimiter, createBucket, originAllowed } = require('./src/security');

const PORT = Number(process.env.PORT || 3000);
const ALLOW_GUEST = process.env.ALLOW_GUEST === 'true';
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TURN_SECONDS = Number(process.env.TURN_SECONDS || 30);
const IS_PROD = process.env.NODE_ENV === 'production';
// Behind nginx/Cloudflare set TRUST_PROXY=true so rate limits use the real
// client IP (X-Forwarded-For). Leave it off when exposed directly.
const TRUST_PROXY = process.env.TRUST_PROXY === 'true';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map((x) => x.trim()).filter(Boolean);
const WS_MAX_PER_IP = Number(process.env.WS_MAX_PER_IP || 8);
const RECONNECT_GRACE_MS = Number(process.env.RECONNECT_GRACE_MS || 10000);
// Guest mode mints a brand-new 2.00 GRAM balance on every connection: it is a
// local-testing switch and must never be on in production.
if (IS_PROD && ALLOW_GUEST) {
  console.error('[casino] FATAL: ALLOW_GUEST=true with NODE_ENV=production is refused (free-money exploit). Unset ALLOW_GUEST.');
  process.exit(1);
}

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const store = createStore(DATA_DIR);
// TEST ONLY (CASINO_LEDGER_TEST=1, wired copy): penalty holds/settlement and
// the displayed balance go through the unified-ledger test service. Default
// off = exact current play-coin behavior; the ledger is never called.
const ledger = require('./src/ledger-test');
async function coinsOf(userId, fresh) {
  if (!ledger.enabled) return store.getCoins(userId);
  try { return await ledger.balanceCents(userId, fresh); }
  catch (e) { console.error('[ledger-test] balance failed:', e.message); return ledger.cachedCoins(userId); }
}
// TEST ONLY generic stake handling for every wired game. Flag off: exact
// play-coin behavior. Flag on: hold each human's stake in the ledger under
// bet_id <game>:<matchId>:<userId>[:suffix]; on any failure refund the
// players already charged and report { fail, error } (error 'games_stopped'
// = emergency stop). Bots are the house and never pay.
async function chargeStakes(game, matchId, players, stake, suffix) {
  if (stake <= 0) return { ok: true, paid: [] };
  const paid = [];
  for (const p of players) {
    if (p.isBot) continue;
    let fail = null;
    if (ledger.enabled) {
      try { await ledger.holdBet(p.userId, stake, ledger.betIdFor(game, matchId, p.userId, suffix)); }
      catch (e) { fail = e.message; }
    } else if (store.addCoins(p.userId, -stake) === null) fail = 'insufficient_available';
    if (fail) {
      for (const q of paid) await refundStake(game, matchId, q.userId, stake, suffix);
      return { fail: p.userId, error: fail, paid };
    }
    paid.push(p);
  }
  return { ok: true, paid };
}
async function refundStake(game, matchId, userId, stake, suffix) {
  if (stake <= 0) return;
  if (ledger.enabled) {
    await settleRetry('refund ' + game + ' ' + matchId,
      () => ledger.refundBet(ledger.betIdFor(game, matchId, userId, suffix)));
  } else store.addCoins(userId, stake);
}
// Balance display push that follows the flag (ledger balance in test mode).
async function sendCoinsOf(userId) {
  const c = clients.get(userId);
  if (c) send(c.ws, { type: 'coins', coins: await coinsOf(userId, true) });
}
// Queue check that follows the flag; returns true if the player can pay.
async function canAffordStake(userId, stake) {
  return (ledger.enabled ? await coinsOf(userId, true) : store.getCoins(userId)) >= stake;
}
// Matchmaker queue sweep that follows the flag (async balance in test mode).
async function dropBroke(q, stake, dequeuedType) {
  for (let i = q.length - 1; i >= 0; i--) {
    if (!(await canAffordStake(q[i].userId, stake))) {
      const c = clients.get(q[i].userId);
      if (c) { send(c.ws, { type: 'error', error: 'موجودی GRAM کافی نیست' }); send(c.ws, { type: dequeuedType }); }
      q.splice(i, 1);
    }
  }
}
// TEST ONLY poker: buy-in/top-up are ledger holds under
// poker:<tableId>:<userId>:<seq>; leaving/standing settles the session's
// holds with total payout = stack returned (first hold carries the whole
// payout, the rest settle at 0; house nets the difference vs the bot/other
// players exactly like play coins). Flag off: untouched play-coin path.
// Settlement retry: bet_id idempotency makes replay safe, so a transient
// ledger failure must never lock stakes — retry with backoff in background.
function settleRetry(label, fn) {
  let attempt = 0;
  const run = () => fn().catch((e) => {
    attempt++;
    if (attempt > 60) { console.error('[ledger] ' + label + ' gave up:', e.message); return; }
    const t = setTimeout(run, Math.min(30000, 1000 * attempt));
    if (t.unref) t.unref();
  });
  return run();
}
const pokerOpenBets = new Map(); // tableId:userId -> [betId]
let pokerBetSeq = 0;
async function pokerHold(tableId, userId, amount) {
  const betId = ledger.betIdFor('poker', tableId, userId, String(++pokerBetSeq));
  await ledger.holdBet(userId, amount, betId);
  const key = tableId + ':' + userId;
  if (!pokerOpenBets.has(key)) pokerOpenBets.set(key, []);
  pokerOpenBets.get(key).push(betId);
  return betId;
}
async function pokerSettle(tableId, userId, back) {
  const key = tableId + ':' + userId;
  const bets = (pokerOpenBets.get(key) || []).slice();
  // Remove each bet only after it settles; a mid-loop failure keeps the
  // rest tracked and the whole settle retries (replay is idempotent).
  await settleRetry('poker settle ' + key, async () => {
    for (let i = 0; i < bets.length; i++) {
      await ledger.settleBet(bets[i], i === 0 ? back : 0);
      const cur = pokerOpenBets.get(key) || [];
      pokerOpenBets.set(key, cur.filter((x) => x !== bets[i]));
    }
    if (!(pokerOpenBets.get(key) || []).length) pokerOpenBets.delete(key);
  });
  return bets;
}
const wheel = createWheel(store, DATA_DIR, { manualCredit: ledger.enabled });
const tables = [new Table('t1', 'میز ۱'), new Table('t2', 'میز ۲')];
tables.forEach((t) => { t.turnSeconds = TURN_SECONDS; });

let APP_VERSION = String(Date.now());
try {
  APP_VERSION = require('child_process')
    .execSync('git rev-parse --short HEAD', { cwd: __dirname, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })
    .trim() || APP_VERSION;
} catch { /* keep the timestamp fallback */ }
const STARTED_AT = new Date().toISOString();

const app = express();
app.disable('x-powered-by');
if (TRUST_PROXY) app.set('trust proxy', true);
app.use(securityHeaders);
app.use(express.json({ limit: '16kb' }));
const httpLimiter = createRateLimiter({ windowMs: 60000, max: 120 });
app.use('/api', httpLimiter.middleware((req) => clientIp(req, TRUST_PROXY)));
const PUBLIC_DIR = path.join(__dirname, 'public');

app.get(['/', '/index.html'], (req, res, next) => {
  fs.readFile(path.join(PUBLIC_DIR, 'casino-mini-app.html'), 'utf8', (err, html) => {
    if (err) return next(err);
    res.setHeader('Cache-Control', 'no-cache');
    res.type('html').send(html.split('__APP_VERSION__').join(APP_VERSION));
  });
});
// TON Connect manifest (test): derived from ONE configured public base
// URL — CASINO_PUBLIC_BASE_URL, fallback TELEGRAM_MINI_APP_URL (the
// temporary tunnel link for now; no stable domain yet). Tunnel change:
// update that one .env.test value + BotFather menu button, restart.
// Request-host fallback keeps it working before the env value is set.
app.get('/tonconnect-manifest.json', (req, res) => {
  const configured = (process.env.CASINO_PUBLIC_BASE_URL
    || process.env.TELEGRAM_MINI_APP_URL || '').trim().replace(/\/+$/, '');
  const base = `${req.protocol}://${req.get('host')}` || configured;
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-cache');
  res.json({
    url: base,
    name: process.env.TONCONNECT_APP_NAME || 'Casino Test',
    iconUrl: process.env.TONCONNECT_ICON_URL
      || `${base}/tonconnect-icon.png`,
  });
});
app.use(express.static(PUBLIC_DIR, { dotfiles: 'ignore', index: false }));

// Player profile photos (cached from Telegram, token stays server-side).
app.use('/avatars', avatarRouter());

// Public health check: status + build stamp only. Operational detail
// (tables, queues, guest mode, admin config) is NOT public information.
// Set HEALTH_TOKEN and send it as X-Health-Token to get the detailed view.
app.get('/health', (req, res) => {
  const base = { status: 'ok', version: APP_VERSION, startedAt: STARTED_AT };
  const token = process.env.HEALTH_TOKEN;
  if (token && req.get('X-Health-Token') === token) {
    return res.json({
      ...base,
      startedAt: STARTED_AT,
      game: 'Holdem online',
      tables: tables.map((t) => t.lobbyInfo()),
      penalty: penaltyLobbyInfo(),
      nardi: nardiLobbyInfo(),
      hokm: hokmLobbyInfo(),
      trade: tradeLobbyInfo(),
      race: raceLobbyInfo(),
      guestMode: ALLOW_GUEST,
      online: clients.size,
      uptime_seconds: Math.floor(process.uptime()),
      time: new Date().toISOString(),
    });
  }
  res.json(base);
});

// Admin API: initData + TELEGRAM_ADMIN_IDS verified on every request.
app.use('/api/admin', createAdminRouter(store, tables, (userId) => {
  // A banned user is forced off every table immediately; chips return.
  for (const t of tables) {
    if (t.seatOf(userId) >= 0) {
      const r = t.leave(userId);
      if (r.ok && ledger.enabled) pokerSettle(t.id, userId, r.back || 0).catch((e) => console.error('[ledger-test] poker ban settle failed:', e.message));
      else if (r.ok && r.back > 0) store.addCoins(userId, r.back);
    }
  }
  removeFromQueuesAndMatches(userId);
}, () => clients.size));

// ---- Penalty shootout (1v1, server-authoritative) ----
// One waiting queue per stake. A human who waits 5s without a real
// opponent gets the temporary test bot (owner's call) so a game can
// start solo; two humans in the same queue always play each other.
// The bot is the house: it plays with house chips (no store balance).
const penaltyQueues = new Map(PENALTY_STAKES.map((s) => [s, []])); // stake -> [{ userId, name, joinedAt }]
const penaltyMatches = new Map(); // matchId -> PenaltyMatch

function penaltyLobbyInfo() {
  return PENALTY_STAKES.map((s) => ({
    stake: s,
    waiting: (penaltyQueues.get(s) || []).length,
    playing: [...penaltyMatches.values()].filter((m) => m.stake === s && m.phase !== 'finished').length,
  }));
}

// The player's ACTIVE match (a finished one lingers 30 s and must not block a rematch).
function penaltyClientMatch(userId) {
  for (const m of penaltyMatches.values()) {
    if (m.phase !== 'finished' && m.players.some((p) => p.userId === userId)) return m;
  }
  return null;
}

async function broadcastPenalty(match) {
  for (const p of match.players) {
    if (p.isBot) continue;
    const c = clients.get(p.userId);
    if (c) send(c.ws, { type: 'penalty_state', match: match.stateFor(p.userId), coins: await coinsOf(p.userId) });
  }
  broadcastPenaltyLobby();
}

function broadcastPenaltyLobby() {
  const msg = { type: 'penalty_lobby', lobbies: penaltyLobbyInfo() };
  for (const c of clients.values()) send(c.ws, msg);
}

// Start a match: collect the entry from each human (the bot is the house
// and pays nothing), then open the first choosing window.
async function startPenaltyMatch(stake, a, b) {
  // Match first so the ledger bet_id (penalty:<matchId>:<userId>) is unique
  // per bet and settlement replays stay idempotent.
  const m = new PenaltyMatch(stake, ledger.enabled
    ? { resolveMs: Number(process.env.PENALTY_RESOLVE_MS || 5400), chooseMs: Number(process.env.PENALTY_CHOOSE_MS || 15000) }
    : {});
  // Collect the entry first; if a human can no longer pay, abort cleanly.
  const paid = [];
  for (const p of [a, b]) {
    if (p.isBot) continue;
    let fail = null;
    if (ledger.enabled) {
      try { await ledger.holdBet(p.userId, stake, ledger.betId(m.id, p.userId)); }
      catch (e) { fail = e.message; }
    } else if (store.addCoins(p.userId, -stake) === null) fail = 'insufficient_available';
    if (fail) {
      for (const q of paid) { // refund the other player
        if (ledger.enabled) { try { await ledger.refundBet(ledger.betId(m.id, q.userId)); } catch (e) { console.error('[ledger-test] refund failed:', e.message); } }
        else store.addCoins(q.userId, stake);
      }
      if (fail === 'games_stopped') {
        // Emergency stop: new bets are blocked; both players leave the
        // queue and must rejoin after the stop is lifted.
        for (const x of [a, b]) {
          if (x.isBot) continue;
          const c = clients.get(x.userId);
          if (c) { send(c.ws, { type: 'error', error: 'بازی موقتاً متوقف است' }); send(c.ws, { type: 'penalty_dequeued' }); send(c.ws, { type: 'penalty_lobby', lobbies: penaltyLobbyInfo() }); }
        }
        return null;
      }
      const c = clients.get(p.userId);
      if (c) { send(c.ws, { type: 'error', error: 'موجودی GRAM کافی نیست' }); send(c.ws, { type: 'penalty_dequeued' }); send(c.ws, { type: 'penalty_lobby', lobbies: penaltyLobbyInfo() }); }
      const other = [a, b].find((x) => x !== p && !x.isBot);
      if (other) penaltyQueues.get(stake).unshift({ userId: other.userId, name: other.name, joinedAt: Date.now() });
      return null;
    }
    paid.push(p);
  }
  m.onState = () => broadcastPenalty(m);
  m.onEnd = (mm) => {
    mm._settlePromise = (async () => {
      await settleMatch('penalty', 'پنالتی', mm);
      await broadcastPenalty(mm);
      broadcastPenaltyLobby();
    })().catch((e) => console.error('[ledger-test] penalty settle failed:', e.message));
    setTimeout(() => penaltyMatches.delete(mm.id), 30000);
  };
  m.addPlayer(a.userId, a.name, !!a.isBot);
  m.addPlayer(b.userId, b.name, !!b.isBot);
  penaltyMatches.set(m.id, m);
  m.start();
  return m;
}

// Matchmaker: runs every second. Two humans in a queue play each other;
// a lone human who waited 5s gets the temporary bot (any number of bot
// matches can run at once).
let penaltyMatchmaking = false;
setInterval(async () => {
  if (penaltyMatchmaking) return;
  penaltyMatchmaking = true;
  try {
    for (const stake of PENALTY_STAKES) {
      const q = penaltyQueues.get(stake);
      if (!q || q.length === 0) continue;
      if (ledger.enabled) await dropBrokeFromPenaltyQueue(q, stake);
      else dropBrokeFromQueue(q, stake, 'penalty_dequeued');
      if (q.length === 0) continue;
      if (q.length >= 2) {
        const a = q.shift();
        const b = q.shift();
        await startPenaltyMatch(stake, a, b);
        continue;
      }
      const only = q[0];
      if (Date.now() - only.joinedAt >= 5000) {
        q.shift();
        await startPenaltyMatch(stake, only, { userId: PENALTY_BOT_USER_ID, name: PENALTY_BOT_NAME, isBot: true });
      }
    }
  } catch (e) { console.error('[penalty] matchmaker error:', e.message); }
  finally { penaltyMatchmaking = false; }
}, 1000);

// Ledger-mode queue check: balance comes from the unified ledger.
async function dropBrokeFromPenaltyQueue(q, stake) {
  for (let i = q.length - 1; i >= 0; i--) {
    if (await coinsOf(q[i].userId) < stake) {
      const c = clients.get(q[i].userId);
      if (c) { send(c.ws, { type: 'error', error: 'موجودی GRAM کافی نیست' }); send(c.ws, { type: 'penalty_dequeued' }); }
      q.splice(i, 1);
    }
  }
}

// ---- Backgammon (online 1v1, server-authoritative) ----
// One waiting queue per stake. Only humans play each other here (the
// computer opponent lives in the client, with local demo coins). The
// stake is collected from both players when the match starts; the winner
// takes the pot. A disconnect gets the usual grace window, then forfeits.
const nqKey = (stake, cube) => stake + ':' + (cube ? 1 : 0);
const nardiQueues = new Map(); // 'stake:cube' -> [{ userId, name, joinedAt }]
for (const s of NARDI_STAKES) { nardiQueues.set(nqKey(s, false), []); nardiQueues.set(nqKey(s, true), []); }
const nardiMatches = new Map(); // matchId -> NardiMatch

function nardiLobbyInfo() {
  const out = [];
  for (const s of NARDI_STAKES) {
    for (const cube of [false, true]) {
      out.push({
        stake: s, cube,
        waiting: (nardiQueues.get(nqKey(s, cube)) || []).length,
        playing: [...nardiMatches.values()].filter((m) => m.stake === s && m.cubeOn === cube && !m.priv && m.phase !== 'finished').length,
      });
    }
  }
  return out;
}
function nardiClientMatch(userId) {
  for (const m of nardiMatches.values()) {
    if (m.phase !== 'finished' && m.players.some((p) => p.userId === userId)) return m;
  }
  return null;
}
function nardiInQueue(userId) {
  for (const q of nardiQueues.values()) if (q.some((e) => e.userId === userId)) return true;
  return false;
}
async function sendNardiState(match, userId) {
  const c = clients.get(userId);
  if (!c) return;
  // Refresh the ledger balance cache BEFORE stateFor: cube canDouble /
  // canAccept read cachedCoins, and a stale/empty cache falsely hid the
  // double button for a player who could afford it.
  const coins = await coinsOf(userId, true);
  send(c.ws, { type: 'nardi_state', match: match.stateFor(userId), coins });
}
function broadcastNardi(match) {
  for (const p of match.players) sendNardiState(match, p.userId);
}
function broadcastNardiLobby() {
  const msg = { type: 'nardi_lobby', lobbies: nardiLobbyInfo() };
  for (const c of clients.values()) send(c.ws, msg);
}
async function startNardiMatch(stake, a, b, priv, cube) {
  const m = new NardiMatch(stake, {
    priv: !!priv, cube: !!cube,
    // Money hooks for the doubling cube: both must afford the extra charge,
    // and it is taken from both or neither. Ledger mode: canAfford reads the
    // last known ledger balance (refreshed on every state push); charge
    // holds the extra stake in the ledger under a cube bet_id.
    canAfford: (uid, cents) => (ledger.enabled ? ledger.cachedCoins(uid) : store.getCoins(uid)) >= cents,
    charge: async (cents) => {
      const suffix = 'cube' + m.cube.value;
      const charged = await chargeStakes('nardi', m.id, m.players, cents, suffix);
      if (!charged.ok) return { ok: false, failed: charged.fail, error: charged.error };
      if (ledger.enabled) {
        m._ledgerExtraBets = m._ledgerExtraBets || [];
        for (const pl of m.players) m._ledgerExtraBets.push({ userId: pl.userId, suffix });
      }
      for (const pl of m.players) await sendCoinsOf(pl.userId);
      return { ok: true };
    },
    // Cube extra charged while the match finished: refund both extras.
    refundCharge: async (cents) => {
      const suffix = 'cube' + m.cube.value;
      for (const pl of m.players) await refundStake('nardi', m.id, pl.userId, cents, suffix);
      if (m._ledgerExtraBets) m._ledgerExtraBets = m._ledgerExtraBets.filter((x) => x.suffix !== suffix);
      for (const pl of m.players) await sendCoinsOf(pl.userId);
    },
  });
  const charged = await chargeStakes('nardi', m.id, [a, b], stake);
  if (!charged.ok) {
    const stopped = charged.error === 'games_stopped';
    for (const x of stopped ? [a, b] : [a, b].filter((y) => y.userId === charged.fail)) {
      const c = clients.get(x.userId);
      if (c) { send(c.ws, { type: 'error', error: stopped ? 'بازی موقتاً متوقف است' : 'موجودی GRAM کافی نیست' }); send(c.ws, { type: 'nardi_dequeued' }); }
    }
    const other = [a, b].find((x) => x.userId !== charged.fail);
    if (!priv && !stopped && other) nardiQueues.get(nqKey(stake, cube)).unshift({ userId: other.userId, name: other.name, joinedAt: Date.now() });
    return { fail: charged.fail, error: charged.error };
  }
  m.onState = () => broadcastNardi(m);
  m.onEnd = (mm) => {
    mm._settlePromise = (async () => {
      await settleMatch('nardi', 'تخته‌نرد', mm);
      broadcastNardi(mm);
      broadcastNardiLobby();
    })().catch((e) => console.error('[ledger-test] nardi settle failed:', e.message));
    setTimeout(() => nardiMatches.delete(mm.id), 30000);
  };
  m.addPlayer(a.userId, a.name);
  m.addPlayer(b.userId, b.name);
  nardiMatches.set(m.id, m);
  m.start();
  for (const p of [a, b]) await sendCoinsOf(p.userId);
  broadcastNardiLobby();
  return m;
}
// ---- Backgammon: play with a friend (private room + invite link) ----
// Link: https://t.me/<bot>[/<short name>]?startapp=nd_<CODE>. Needs
// TELEGRAM_BOT_USERNAME (and TELEGRAM_MINI_APP_SHORTNAME for a direct-link
// Mini App); without them players share the 6-letter code instead.
const BOT_USERNAME = (process.env.TELEGRAM_BOT_USERNAME || '').replace(/^@/, '').trim();
const MINI_APP_SHORT = (process.env.TELEGRAM_MINI_APP_SHORTNAME || '').trim();
const nardiRooms = new NardiRooms();
function nardiInviteUrl(code) {
  if (!BOT_USERNAME) return '';
  return 'https://t.me/' + BOT_USERNAME + (MINI_APP_SHORT ? '/' + MINI_APP_SHORT : '') + '?startapp=nd_' + code;
}
function nardiRoomView(room) {
  return room ? { code: room.code, stake: room.stake, cube: !!room.cube, expiresInMs: Math.max(0, room.expiresAt - Date.now()), inviteUrl: nardiInviteUrl(room.code) } : null;
}
function sendNardiRoom(userId, reason) {
  const c = clients.get(userId);
  if (c) send(c.ws, { type: 'nardi_room', room: nardiRoomView(nardiRooms.roomOf(userId)), reason: reason || null });
}
setInterval(() => {
  for (const room of nardiRooms.sweep()) sendNardiRoom(room.hostId, 'expired');
}, 5000);
let nardiMatchmaking = false;
setInterval(async () => {
  if (nardiMatchmaking) return;
  nardiMatchmaking = true;
  try {
    for (const stake of NARDI_STAKES) {
      for (const cube of [false, true]) {
        const q = nardiQueues.get(nqKey(stake, cube));
        if (!q || q.length === 0) continue;
        await dropBroke(q, stake, 'nardi_dequeued');
        while (q.length >= 2) {
          const a = q.shift();
          const b = q.shift();
          await startNardiMatch(stake, a, b, false, cube);
        }
      }
    }
  } catch (e) { console.error('[nardi] matchmaker error:', e.message); }
  finally { nardiMatchmaking = false; }
}, 1000);

// ---- Hokm online (2v2, server-authoritative) ----
// Public tables (stake 10/25/50c) only start with 4 real players, so a bot
// can never win or lose house money. Friend rooms (link / code) can be free
// and then the host may fill the empty seats with bots; a room with a stake
// needs 4 humans too. Each human is charged the stake when the match starts;
// the winning team's players who did not leave get 2 x stake. A player who
// leaves (or stays disconnected for 2 minutes) forfeits; the AI plays the
// seat to the end. Friend rooms are never counted in stats or the feed.
const hokmQueues = new Map(HOKM_STAKES.map((s) => [s, []])); // stake -> [{ userId, name, joinedAt }]
const hokmMatches = new Map();                               // matchId -> HokmMatch
const hokmRooms = new HokmRooms();
// Test-only hook: HOKM_TIMING_JSON='{"paceMs":1,...}' shortens the clocks so a
// whole match runs in seconds. Numbers only; anything else is ignored.
const HOKM_TIMING = (() => {
  try {
    const o = JSON.parse(process.env.HOKM_TIMING_JSON || '{}'), out = {};
    for (const k of Object.keys(o)) if (typeof o[k] === 'number' && o[k] >= 0 && o[k] < 3600000) out[k] = o[k];
    return out;
  } catch { return {}; }
})();
const HOKM_BOT_NAMES = ['آرمان', 'سارا', 'کیان', 'مهسا', 'نیما', 'پریسا'];

function hokmLobbyInfo() {
  return HOKM_STAKES.map((s) => ({
    stake: s,
    waiting: (hokmQueues.get(s) || []).length,
    playing: [...hokmMatches.values()].filter((m) => m.stake === s && !m.priv && m.phase !== 'finished').length,
  }));
}
function hokmClientMatch(userId) {
  for (const m of hokmMatches.values()) {
    if (m.phase === 'finished') continue;
    const i = m.seatOf(userId);
    if (i >= 0 && !m.seats[i].forfeited) return m;
  }
  return null;
}
function hokmInQueue(userId) {
  for (const q of hokmQueues.values()) if (q.some((e) => e.userId === userId)) return true;
  return false;
}
async function sendHokmState(m, userId) {
  const c = clients.get(userId);
  if (c) send(c.ws, { type: 'hokm_state', match: m.stateFor(userId), coins: await coinsOf(userId) });
}
function broadcastHokm(m) {
  for (const s of m.humans()) if (!s.forfeited) sendHokmState(m, s.userId);
}
function broadcastHokmLobby() {
  const msg = { type: 'hokm_lobby', lobbies: hokmLobbyInfo() };
  for (const c of clients.values()) send(c.ws, msg);
}
function hokmInviteUrl(code) {
  if (!BOT_USERNAME) return '';
  return 'https://t.me/' + BOT_USERNAME + (MINI_APP_SHORT ? '/' + MINI_APP_SHORT : '') + '?startapp=hk_' + code;
}
function hokmRoomView(room) {
  if (!room) return null;
  return {
    code: room.code, stake: room.stake, hostId: room.hostId,
    members: room.members.map((m) => ({ userId: m.userId, name: m.name, seat: m.seat })),
    full: room.members.length === 4,
    hostAway: !clients.has(room.hostId),
    expiresInMs: Math.max(0, room.expiresAt - Date.now()),
    inviteUrl: hokmInviteUrl(room.code),
  };
}
function sendHokmRoom(userId, reason) {
  const c = clients.get(userId);
  if (c) send(c.ws, { type: 'hokm_room', room: hokmRoomView(hokmRooms.roomOf(userId)), reason: reason || null });
}
function sendHokmRoomToAll(room) { for (const m of room.members) sendHokmRoom(m.userId); }
function shuffleCrypto(a) {
  const b = a.slice();
  for (let i = b.length - 1; i > 0; i--) { const j = crypto.randomInt(0, i + 1); const t = b[i]; b[i] = b[j]; b[j] = t; }
  return b;
}
function sendCoins(userId) { sendCoinsOf(userId); }

// entries: [{ userId, name, seat? }]. stake > 0 needs exactly 4 humans.
async function startHokmMatch(stake, entries, priv) {
  const m = new HokmMatch({ stake, priv: !!priv, timing: HOKM_TIMING });
  let paid = [];
  if (stake > 0) {
    if (entries.length !== 4) return { fail: null };
    const charged = await chargeStakes('hokm', m.id, entries, stake);
    if (!charged.ok) {
      const stopped = charged.error === 'games_stopped';
      for (const q of charged.paid) sendCoins(q.userId);
      for (const x of stopped ? entries : entries.filter((y) => y.userId === charged.fail)) {
        const c = clients.get(x.userId);
        if (c) { send(c.ws, { type: 'error', error: stopped ? 'بازی موقتاً متوقف است' : 'موجودی GRAM کافی نیست' }); if (!priv) send(c.ws, { type: 'hokm_dequeued' }); }
      }
      if (!priv && !stopped) {
        const q = hokmQueues.get(stake);
        for (const o of entries.slice().reverse()) if (o.userId !== charged.fail) q.unshift({ userId: o.userId, name: o.name, joinedAt: Date.now() });
      }
      return { fail: charged.fail, error: charged.error };
    }
    paid = charged.paid;
  }
  const seated = priv ? entries.map((e) => ({ ...e })) : shuffleCrypto(entries).map((e, i) => ({ ...e, seat: i }));
  const used = new Set();
  for (const e of seated) { m.sit(e.seat, e.userId, e.name); used.add(e.seat); }
  const names = shuffleCrypto(HOKM_BOT_NAMES);
  for (let seat = 0; seat < 4; seat++) if (!used.has(seat)) m.sitBot(seat, 'ربات ' + names.pop());
  m.onState = () => broadcastHokm(m);
  m.onForfeit = (uid) => {
    if (!m.priv && m.stake > 0) {
      store.recordNegative(uid);
      const c = clients.get(uid);
      if (c) send(c.ws, { type: 'stats', stats: store.getStats(uid) });
    }
  };
  m.onEnd = (mm) => {
    mm._settlePromise = (async () => {
      await settleHokmMatch(mm);
      broadcastHokm(mm);
      broadcastHokmLobby();
    })().catch((e) => console.error('[ledger-test] hokm settle failed:', e.message));
    setTimeout(() => hokmMatches.delete(mm.id), 30000);
  };
  hokmMatches.set(m.id, m);
  const st = m.start();
  if (!st.ok) { // cannot happen with the checks above; never keep anyone's money
    hokmMatches.delete(m.id);
    for (const p of paid) { await refundStake('hokm', m.id, p.userId, stake); sendCoins(p.userId); }
    return { fail: null };
  }
  for (const p of entries) sendCoins(p.userId);
  broadcastHokmLobby();
  return m;
}

// Pay out a finished match. Winners (team) who did not leave get 2 x stake;
// everybody else who paid has lost their stake; if every human left, all get
// their stake back. Free matches change no coins and record nothing.
async function settleHokmMatch(mm) {
  if (ledger.enabled) return settleHokmLedger(mm);
  if (mm._recorded) return; // double onEnd must never double-pay
  mm._recorded = true;
  const st = mm.settlement();
  const record = !mm.priv && mm.stake > 0;
  const nameOf = (uid) => { const i = mm.seatOf(uid); return i >= 0 ? String(mm.seats[i].name).split(' ')[0] : ''; };
  if (st.kind === 'paid') {
    for (const uid of st.winners) {
      store.addCoins(uid, st.payoutEach);
      mm.result.payouts[uid] = st.stake;
      if (record && !mm._recorded) {
        store.recordMatch(uid, 'win', st.stake);
        store.pushFeed({ game: 'حکم', name: nameOf(uid), stake: st.stake, payout: st.payoutEach, vsBot: false });
      }
    }
    for (const uid of st.losers) {
      mm.result.payouts[uid] = -st.stake;
      if (record && !mm._recorded) store.recordMatch(uid, 'loss', -st.stake);
    }
  } else if (st.kind === 'void') {
    for (const uid of st.refund) { store.addCoins(uid, mm.stake); mm.result.payouts[uid] = 0; }
  }
  mm.result.settled = true;
  for (const s of mm.humans()) {
    sendCoins(s.userId);
    const c = clients.get(s.userId);
    if (c) send(c.ws, { type: 'stats', stats: store.getStats(s.userId) });
  }
  if (record) broadcastFeed();
}

// TEST ONLY: settle a finished hokm match through the unified ledger.
// Winners who did not leave settle at payoutEach (2x stake), losers at 0,
// void refunds every stake. A forfeited winner's stake stays with the
// house, exactly like the play-coin path. Replay never double-pays.
function settleHokmLedger(mm) {
  return settleRetry('settle hokm ' + mm.id, () => settleHokmLedgerOnce(mm));
}
async function settleHokmLedgerOnce(mm) {
  const st = mm.settlement();
  const record = !mm.priv && mm.stake > 0;
  const nameOf = (uid) => { const i = mm.seatOf(uid); return i >= 0 ? String(mm.seats[i].name).split(' ')[0] : ''; };
  if (st.kind === 'paid') {
    for (const uid of st.winners) {
      await ledger.settleBet(ledger.betIdFor('hokm', mm.id, uid), st.payoutEach);
      mm.result.payouts[uid] = st.stake;
      if (record) {
        store.recordMatch(uid, 'win', st.stake);
        store.pushFeed({ game: 'حکم', name: nameOf(uid), stake: st.stake, payout: st.payoutEach, vsBot: false });
      }
    }
    for (const uid of st.losers) {
      await ledger.settleBet(ledger.betIdFor('hokm', mm.id, uid), 0);
      mm.result.payouts[uid] = -st.stake;
      if (record) store.recordMatch(uid, 'loss', -st.stake);
    }
  } else if (st.kind === 'void') {
    for (const uid of st.refund) {
      await ledger.refundBet(ledger.betIdFor('hokm', mm.id, uid));
      mm.result.payouts[uid] = 0;
    }
  }
  mm._recorded = true;
  mm.result.settled = true;
  for (const s of mm.humans()) {
    await sendCoinsOf(s.userId);
    const c = clients.get(s.userId);
    if (c) send(c.ws, { type: 'stats', stats: store.getStats(s.userId) });
  }
  if (record) broadcastFeed();
}

// Start a friend room (4 humans, or the host's choice when it is free).
async function startHokmRoom(room) {
  const offline = room.members.filter((m) => !clients.has(m.userId));
  if (offline.length) {
    // Nobody is charged or seated while someone is away: the room waits
    // (until it expires), the absent player gets a Telegram nudge and the
    // match starts by itself the moment they are back (see resendActive).
    if (BOT_TOKEN) for (const o of offline) tradeTgNotify(o.userId, 'room-full', { ttlMin: Math.max(1, Math.round((room.expiresAt - Date.now()) / 60000)) });
    return;
  }
  const members = room.members.slice();
  const res = await startHokmMatch(room.stake, members.map((m) => ({ userId: m.userId, name: m.name, seat: m.seat })), true);
  if (res && res.fail !== undefined) {
    if (res.fail != null) {
      hokmRooms.leave(res.fail);
      sendHokmRoom(res.fail, 'broke');
      const cur = hokmRooms.roomOf(room.hostId) || (members.find((m) => hokmRooms.roomOf(m.userId)) && hokmRooms.roomOf(members.find((m) => hokmRooms.roomOf(m.userId)).userId));
      if (cur) sendHokmRoomToAll(cur);
    }
    return;
  }
  hokmRooms.remove(room.code);
  for (const m of members) sendHokmRoom(m.userId, 'started');
}
setInterval(() => {
  for (const room of hokmRooms.sweep()) for (const m of room.members) sendHokmRoom(m.userId, 'expired');
}, 5000);
let hokmMatchmaking = false;
setInterval(async () => {
  if (hokmMatchmaking) return;
  hokmMatchmaking = true;
  try {
    for (const stake of HOKM_STAKES) {
      const q = hokmQueues.get(stake);
      if (!q || q.length === 0) continue;
      await dropBroke(q, stake, 'hokm_dequeued');
      while (q.length >= 4) {
        const four = q.splice(0, 4);
        await startHokmMatch(stake, four.map((e) => ({ userId: e.userId, name: e.name })), false);
      }
    }
  } catch (e) { console.error('[hokm] matchmaker error:', e.message); }
  finally { hokmMatchmaking = false; }
}, 1000);

// ---- Trading Race: binary options + normal trading on real BTC ----
// 1v1, server-authoritative. Binary: first to 3 correct 60-second calls.
// Normal: 100 GRAM virtual balance, first equity to 110 GRAM wins, liquidation
// loses, 2-hour cap. Normal stakes 1/3/5 GRAM; binary stays 0.10/0.25/0.50 GRAM. Entry/exit prices are the server's, never the
// client's. A disconnect gets 2 minutes to return (the match owns that
// timer), unlike the short grace of the other 1v1 games.
const TRADE_KINDS = ['binary', 'normal'];
const tradeStakes = (kind) => (kind === 'normal' ? NORMAL_STAKES : TRADE_STAKES);
const tradeKind = (k) => (k === 'normal' ? 'normal' : 'binary');
const tradeQKey = (kind, stake) => kind + ':' + stake;
const tradeQueues = new Map();
for (const k of TRADE_KINDS) for (const s of tradeStakes(k)) tradeQueues.set(tradeQKey(k, s), []);
const tradeMatches = new Map(); // matchId -> TradeMatch
const tradeRooms = new TradeRooms();
const tradeWatchers = new Set(); // userIds with the trade view open (price ticks)
const btcFeed = new BtcFeed({ onTick: () => broadcastTradePrice() });
btcFeed.start();
// TEST ONLY deterministic trade feed (CASINO_LEDGER_TEST=1 + TRADE_TEST_FEED=1,
// wired test copy only): a steadily rising fresh price so integration tests
// can force binary win (enter 'up') / loss (enter 'down') in milliseconds
// instead of waiting on real BTC. Never active in the live casino: the
// ledger flag itself is test-only and this needs its own env opt-in.
const TRADE_TEST_FEED = ledger.enabled && process.env.TRADE_TEST_FEED === '1';
const tradeFeed = TRADE_TEST_FEED ? (() => {
  const t0 = Date.now();
  const step = Number(process.env.TRADE_TEST_PRICE_STEP || 10); // $/s, rising
  const price = () => 100000 + ((Date.now() - t0) / 1000) * step;
  return {
    getPrice: price,
    isFresh: () => true,
    candles: () => [],
    priceTs: () => Date.now(),
    snapshot: () => ({ price: price(), ts: Date.now(), fresh: true, candles: [], candles5: [] }),
  };
})() : btcFeed;
const tradeTestOpts = TRADE_TEST_FEED ? {
  expiryMs: Number(process.env.TRADE_TEST_EXPIRY_MS || 300),
  targetPoints: Number(process.env.TRADE_TEST_TARGET_POINTS || 1),
} : {};

function tradeLobbyInfo() {
  const out = [];
  for (const kind of TRADE_KINDS) for (const s of tradeStakes(kind)) out.push({
    stake: s, mode: kind,
    waiting: (tradeQueues.get(tradeQKey(kind, s)) || []).length,
    playing: [...tradeMatches.values()].filter((m) => (m.mode || 'binary') === kind && m.stake === s && !m.priv && !m.vsBot && m.phase !== 'finished').length,
  });
  return out;
}
// Telegram push for the normal-trade race (only to players whose app is closed).
const tradeTgNotify = makeTradeNotifier({
  miniAppUrl: process.env.TELEGRAM_MINI_APP_URL || '',
  send: (chatId, text, reply_markup) => tgCallApi(BOT_TOKEN, 'sendMessage', { chat_id: chatId, text, reply_markup }, 10000),
});
function wireTradeNotify(m) {
  if (typeof m.placeOrder !== 'function') return; // binary mode has no pushes
  m.onNotify = (idx, kind, data) => (BOT_TOKEN ? tradeTgNotify(m.players[idx].userId, kind, data) : false);
}
function tradeClientMatch(userId) {
  for (const m of tradeMatches.values()) {
    if (m.phase !== 'finished' && m.players.some((p) => p.userId === userId)) return m;
  }
  return null;
}
function tradeInQueue(userId) {
  for (const q of tradeQueues.values()) if (q.some((e) => e.userId === userId)) return true;
  return false;
}
async function sendTradeState(match, userId) {
  const c = clients.get(userId);
  if (c) send(c.ws, { type: 'trade_state', match: match.stateFor(userId), coins: await coinsOf(userId) });
}
function broadcastTrade(match) {
  for (const p of match.players) if (!p.isBot) sendTradeState(match, p.userId);
}
function broadcastTradeLobby() {
  const msg = { type: 'trade_lobby', lobbies: tradeLobbyInfo(), price: btcFeed.getPrice(), fresh: btcFeed.isFresh(), now: Date.now() };
  for (const c of clients.values()) send(c.ws, msg);
}
// Live price ticks, throttled: aggTrade can fire many times a second, the
// chart only needs ~5/s (it interpolates between ticks).
let _tradeTickAt = 0;
function broadcastTradePrice() {
  const now = Date.now();
  if (now - _tradeTickAt < 200) return;
  _tradeTickAt = now;
  const targets = new Set(tradeWatchers);
  for (const m of tradeMatches.values()) if (m.phase !== 'finished') for (const p of m.players) if (!p.isBot) targets.add(p.userId);
  if (targets.size === 0) return;
  const msg = { type: 'trade_price', price: btcFeed.getPrice(), ts: btcFeed.priceTs(), fresh: btcFeed.isFresh(), now: Date.now() };
  for (const uid of targets) { const c = clients.get(uid); if (c) send(c.ws, msg); }
}
function sendTradeSnapshot(userId) {
  const c = clients.get(userId);
  if (!c) return;
  const snap = btcFeed.snapshot();
  send(c.ws, { type: 'trade_price', price: snap.price, ts: snap.ts, fresh: snap.fresh, candles: snap.candles, candles5: snap.candles5, now: Date.now() });
}
async function startTradeMatch(stake, a, b, priv, kind) {
  kind = tradeKind(kind);
  const m = kind === 'normal'
    ? new TradeNormalMatch(stake, { priv: !!priv, feed: tradeFeed })
    : new TradeMatch(stake, { priv: !!priv, feed: tradeFeed, ...tradeTestOpts });
  const charged = await chargeStakes('trade', m.id, [a, b], stake);
  if (!charged.ok) {
    const stopped = charged.error === 'games_stopped';
    for (const x of stopped ? [a, b] : [a, b].filter((y) => y.userId === charged.fail)) {
      const c = clients.get(x.userId);
      if (c) { send(c.ws, { type: 'error', error: stopped ? 'بازی موقتاً متوقف است' : 'موجودی GRAM کافی نیست' }); send(c.ws, { type: 'trade_dequeued' }); }
    }
    const other = [a, b].find((x) => x.userId !== charged.fail);
    if (!priv && !stopped && other) tradeQueues.get(tradeQKey(kind, stake)).unshift({ userId: other.userId, name: other.name, joinedAt: Date.now() });
    return { fail: charged.fail, error: charged.error };
  }
  m.mode = kind;
  m.priv = !!priv;
  wireTradeNotify(m);
  m.onState = () => broadcastTrade(m);
  m.onEnd = (mm) => {
    mm._settlePromise = (async () => {
      await settleMatch('trade', 'مسابقهٔ ترید', mm);
      broadcastTrade(mm);
      broadcastTradeLobby();
    })().catch((e) => console.error('[ledger-test] trade settle failed:', e.message));
    setTimeout(() => tradeMatches.delete(mm.id), 30000);
  };
  m.addPlayer(a.userId, a.name);
  m.addPlayer(b.userId, b.name);
  tradeMatches.set(m.id, m);
  m.start();
  for (const p of [a, b]) {
    await sendCoinsOf(p.userId);
    sendTradeSnapshot(p.userId);
  }
  broadcastTradeLobby();
  return m;
}
// Solo vs the house bot (بازی با ربات): same economics as the race/
// penalty house bots — the bot pays no entry, the human's stake is
// escrowed at start and settleMatch pays the winner the whole pot (2x).
// Stake 0 is a free practice match (priv: no stats, no public feed) so
// the game can be tested without spending. The bot plays through
// match.enter() under the identical rules; disconnect/refresh behave
// exactly like online (server state, 2-minute reconnect clock).
let tradeBotSeq = 0;
async function startTradeBotMatch(user, stake, difficulty, kind) {
  kind = tradeKind(kind);
  const diff = normalizeDifficulty(difficulty);
  const botId = 'trade-bot:' + (++tradeBotSeq) + ':' + Date.now().toString(36);
  const m = kind === 'normal'
    ? new TradeNormalMatch(stake, { priv: stake === 0, vsBot: true, difficulty: diff, feed: tradeFeed })
    : new TradeMatch(stake, { priv: stake === 0, vsBot: true, difficulty: diff, feed: tradeFeed, ...tradeTestOpts });
  const charged = await chargeStakes('trade', m.id, [user], stake);
  if (!charged.ok) {
    const c = clients.get(user.userId);
    if (c) send(c.ws, { type: 'error', error: charged.error === 'games_stopped' ? 'بازی موقتاً متوقف است' : 'موجودی GRAM کافی نیست' });
    return null;
  }
  m.mode = kind;
  wireTradeNotify(m);
  const bot = kind === 'normal'
    ? new TradeNormalBot(m, botId, { difficulty: diff })
    : new TradeBot(m, botId, { difficulty: diff });
  m.onState = () => { broadcastTrade(m); bot.notify(); };
  m.onEnd = (mm) => {
    bot.stop();
    mm._settlePromise = (async () => {
      await settleMatch('trade', 'مسابقهٔ ترید', mm);
      broadcastTrade(mm);
      broadcastTradeLobby();
    })().catch((e) => console.error('[ledger-test] trade settle failed:', e.message));
    setTimeout(() => tradeMatches.delete(mm.id), 30000);
  };
  m.addPlayer(user.userId, user.name, false);
  m.addPlayer(botId, TRADE_BOT_NAME, true);
  tradeMatches.set(m.id, m);
  m.start();
  bot.start();
  await sendCoinsOf(user.userId);
  sendTradeSnapshot(user.userId);
  broadcastTradeLobby();
  return m;
}
// Friend rooms: link https://t.me/<bot>[/<short>]?startapp=tr_<CODE>,
// same optional env vars as backgammon rooms; code-sharing works without.
function tradeInviteUrl(code) {
  if (!BOT_USERNAME) return '';
  return 'https://t.me/' + BOT_USERNAME + (MINI_APP_SHORT ? '/' + MINI_APP_SHORT : '') + '?startapp=tr_' + code;
}
function tradeRoomView(room) {
  return room ? { code: room.code, stake: room.stake, mode: room.mode || 'binary', expiresInMs: Math.max(0, room.expiresAt - Date.now()), inviteUrl: tradeInviteUrl(room.code) } : null;
}
function sendTradeRoom(userId, reason) {
  const c = clients.get(userId);
  if (c) send(c.ws, { type: 'trade_room', room: tradeRoomView(tradeRooms.roomOf(userId)), reason: reason || null });
}
setInterval(() => {
  for (const room of tradeRooms.sweep()) sendTradeRoom(room.hostId, 'expired');
}, 5000);
let tradeMatchmaking = false;
setInterval(async () => {
  if (tradeMatchmaking) return;
  tradeMatchmaking = true;
  try {
    for (const kind of TRADE_KINDS) for (const stake of tradeStakes(kind)) {
      const q = tradeQueues.get(tradeQKey(kind, stake));
      if (!q || q.length === 0) continue;
      await dropBroke(q, stake, 'trade_dequeued');
      while (q.length >= 2) {
        const a = q.shift();
        const b = q.shift();
        await startTradeMatch(stake, a, b, false, kind);
      }
    }
  } catch (e) { console.error('[trade] matchmaker error:', e.message); }
  finally { tradeMatchmaking = false; }
}, 1000);

// Drop anyone who can no longer pay the entry (spent it elsewhere).
function dropBrokeFromQueue(q, stake, dequeuedType) {
  for (let i = q.length - 1; i >= 0; i--) {
    if (store.getCoins(q[i].userId) < stake) {
      const c = clients.get(q[i].userId);
      if (c) { send(c.ws, { type: 'error', error: 'موجودی GRAM کافی نیست' }); send(c.ws, { type: dequeuedType }); }
      q.splice(i, 1);
    }
  }
}

// Pay out a finished 1v1 match (penalty / race), record real player stats
// and the public results feed. A draw (-2) refunds both entries.
async function settleMatch(game, gameFa, mm) {
  if (ledger.enabled) return settleLedgerMatch(game, gameFa, mm);
  if (mm._settledOnce) return;
  mm._settledOnce = true;
  const humans = mm.players.filter((p) => !p.isBot);
  const vsBot = mm.players.some((p) => p.isBot);
  // Trading Race friend rooms are priv (hidden from lobby counts) but paid,
  // so their results still belong in stats + the history feed; only free
  // practice (stake 0) records nothing. Other games keep the priv rule.
  const record = game === 'trade' ? mm.stake > 0 : !mm.priv;
  if (mm.winner === -2) {
    for (const p of humans) { store.addCoins(p.userId, mm.paid != null ? mm.paid : mm.stake); if (record) store.recordMatch(p.userId, 'draw', 0); }
  } else {
    const w = mm.players[mm.winner];
    for (const p of humans) {
      if (p === w) {
        store.addCoins(p.userId, mm.pot);
        if (record) {
          const each = mm.paid != null ? mm.paid : mm.stake;     // backgammon: grows with the cube
          store.recordMatch(p.userId, 'win', mm.pot - each);
          store.pushFeed({ game: gameFa, name: String(p.name).split(' ')[0], stake: each, payout: mm.pot, vsBot });
        }
      } else if (record) store.recordMatch(p.userId, 'loss', -(mm.paid != null ? mm.paid : mm.stake));
    }
  }
  for (const p of humans) {
    const c = clients.get(p.userId);
    if (c) { send(c.ws, { type: 'coins', coins: store.getCoins(p.userId) }); send(c.ws, { type: 'stats', stats: store.getStats(p.userId) }); }
  }
  broadcastFeed();
}
// TEST ONLY: settle a finished 1v1 match through the unified ledger.
// Winner settle payout = pot on the base bet, loser payout = 0, draw =
// refund every held bet. Extra held bets (backgammon cube doubles, tracked
// in mm._ledgerExtraBets) settle at 0 for both sides, so the winner still
// nets exactly the pot and the house nets zero on a human-vs-human match.
// Replaying the same bet_id never double-pays (adapter idempotency).
function settleLedgerMatch(game, gameFa, mm) {
  return settleRetry('settle ' + game + ' ' + mm.id, () => settleLedgerMatchOnce(game, gameFa, mm));
}
async function settleLedgerMatchOnce(game, gameFa, mm) {
  const humans = mm.players.filter((p) => !p.isBot);
  const vsBot = mm.players.some((p) => p.isBot);
  const record = game === 'trade' ? mm.stake > 0 : !mm.priv;
  const each = mm.paid != null ? mm.paid : mm.stake;
  const extras = mm._ledgerExtraBets || [];
  if (mm.stake > 0) {
    if (mm.winner === -2) {
      for (const p of humans) {
        await ledger.refundBet(ledger.betIdFor(game, mm.id, p.userId));
        if (record && !mm._recorded) store.recordMatch(p.userId, 'draw', 0);
      }
      mm._recorded = true;
      for (const x of extras) await ledger.refundBet(ledger.betIdFor(game, mm.id, x.userId, x.suffix));
    } else {
      const w = mm.players[mm.winner];
      for (const p of humans) {
        await ledger.settleBet(ledger.betIdFor(game, mm.id, p.userId), p === w ? mm.pot : 0);
        if (p === w) {
          if (record && !mm._recorded) {
            store.recordMatch(p.userId, 'win', mm.pot - each);
            store.pushFeed({ game: gameFa, name: String(p.name).split(' ')[0], stake: each, payout: mm.pot, vsBot });
          }
        } else if (record && !mm._recorded) store.recordMatch(p.userId, 'loss', -each);
      }
      mm._recorded = true;
      for (const x of extras) await ledger.settleBet(ledger.betIdFor(game, mm.id, x.userId, x.suffix), 0);
    }
  }
  for (const p of humans) {
    const c = clients.get(p.userId);
    if (c) { send(c.ws, { type: 'coins', coins: await coinsOf(p.userId) }); send(c.ws, { type: 'stats', stats: store.getStats(p.userId) }); }
  }
  broadcastFeed();
}
function broadcastFeed() {
  const msg = { type: 'feed', feed: store.getFeed() };
  for (const c of clients.values()) send(c.ws, msg);
}

// ---- Wheel of fortune (server-side, one spin per user per day) ----
// Identity: Telegram initData when present; in local test mode only
// (ALLOW_GUEST=true) a stable guest id from the X-Guest-Id header.

// ---- Car race (1v1, server-authoritative, same shape as penalty) ----
const raceQueues = new Map(RACE_STAKES.map((s) => [s, []])); // stake -> [{ userId, name, joinedAt }]
const raceMatches = new Map(); // matchId -> RaceMatch

function raceLobbyInfo() {
  return RACE_STAKES.map((s) => ({
    stake: s,
    waiting: (raceQueues.get(s) || []).length,
    playing: [...raceMatches.values()].filter((m) => m.stake === s && m.phase !== 'finished').length,
  }));
}

// The player's ACTIVE match. A finished match stays in the map for 30 s
// (so late state broadcasts work) but must not block a rematch.
function raceClientMatch(userId) {
  for (const m of raceMatches.values()) {
    if (m.phase !== 'finished' && m.players.some((p) => p.userId === userId)) return m;
  }
  return null;
}

async function broadcastRace(match) {
  for (const p of match.players) {
    if (p.isBot) continue;
    const c = clients.get(p.userId);
    if (c) send(c.ws, { type: 'race_state', match: match.stateFor(p.userId), coins: await coinsOf(p.userId) });
  }
  broadcastRaceLobby();
}

function broadcastRaceLobby() {
  const msg = { type: 'race_lobby', lobbies: raceLobbyInfo() };
  for (const c of clients.values()) send(c.ws, msg);
}

// Send the static track once per human player when a match starts, so
// per-tick race_state messages stay small (positions only).
function sendRaceTrack(match) {
  const track = trackData();
  for (const p of match.players) {
    if (p.isBot) continue;
    const c = clients.get(p.userId);
    if (c) send(c.ws, { type: 'race_track', matchId: match.id, track });
  }
}

// Start a match: collect the entry from each human (the bot is the house
// and pays nothing), then run the 3-2-1 countdown.
async function startRaceMatch(stake, a, b) {
  const m = new RaceMatch(stake);
  const charged = await chargeStakes('race', m.id, [a, b], stake);
  if (!charged.ok) {
    if (charged.error === 'games_stopped') {
      for (const x of [a, b]) {
        if (x.isBot) continue;
        const c = clients.get(x.userId);
        if (c) { send(c.ws, { type: 'error', error: 'بازی موقتاً متوقف است' }); send(c.ws, { type: 'race_dequeued' }); }
      }
      return null;
    }
    const c = clients.get(charged.fail);
    if (c) { send(c.ws, { type: 'error', error: 'موجودی GRAM کافی نیست' }); send(c.ws, { type: 'race_dequeued' }); }
    const other = [a, b].find((x) => x.userId !== charged.fail && !x.isBot);
    if (other) raceQueues.get(stake).unshift({ userId: other.userId, name: other.name, joinedAt: Date.now() });
    return null;
  }
  m.onState = () => broadcastRace(m);
  m.onTrack = () => sendRaceTrack(m);
  m.onEnd = (mm) => {
    mm._settlePromise = (async () => {
      await settleMatch('race', 'مسابقهٔ ماشین', mm);
      await broadcastRace(mm);
      broadcastRaceLobby();
    })().catch((e) => console.error('[ledger-test] race settle failed:', e.message));
    setTimeout(() => raceMatches.delete(mm.id), 30000);
  };
  m.addPlayer(a.userId, a.name, !!a.isBot);
  m.addPlayer(b.userId, b.name, !!b.isBot);
  raceMatches.set(m.id, m);
  m.start();
  return m;
}

// Matchmaker: runs every second. Two humans in a queue race each other;
// a lone human who waited 5s gets the temporary bot.
let raceMatchmaking = false;
setInterval(async () => {
  if (raceMatchmaking) return;
  raceMatchmaking = true;
  try {
    for (const stake of RACE_STAKES) {
      const q = raceQueues.get(stake);
      if (!q || q.length === 0) continue;
      await dropBroke(q, stake, 'race_dequeued');
      if (q.length === 0) continue;
      if (q.length >= 2) {
        const a = q.shift();
        const b = q.shift();
        await startRaceMatch(stake, a, b);
        continue;
      }
      const only = q[0];
      if (Date.now() - only.joinedAt >= 5000) {
        q.shift();
        await startRaceMatch(stake, only, { userId: RACE_BOT_USER_ID, name: RACE_BOT_NAME, isBot: true });
      }
    }
  } catch (e) { console.error('[race] matchmaker error:', e.message); }
  finally { raceMatchmaking = false; }
}, 1000);

// Remove a user from every queue and forfeit their live matches (ban / hard disconnect).
function removeFromQueuesAndMatches(userId) {
  for (const q of penaltyQueues.values()) { const i = q.findIndex((e) => e.userId === userId); if (i >= 0) q.splice(i, 1); }
  for (const q of raceQueues.values()) { const i = q.findIndex((e) => e.userId === userId); if (i >= 0) q.splice(i, 1); }
  for (const q of nardiQueues.values()) { const i = q.findIndex((e) => e.userId === userId); if (i >= 0) q.splice(i, 1); }
  for (const q of tradeQueues.values()) { const i = q.findIndex((e) => e.userId === userId); if (i >= 0) q.splice(i, 1); }
  for (const q of hokmQueues.values()) { const i = q.findIndex((e) => e.userId === userId); if (i >= 0) q.splice(i, 1); }
  { const hr = hokmRooms.leave(userId); if (hr && !hr.removed) sendHokmRoomToAll(hr.room); }
  const hm = hokmClientMatch(userId); if (hm) hm.leave(userId, 'ban');
  tradeRooms.cancel(userId);
  nardiRooms.cancel(userId);
  tradeWatchers.delete(userId);
  const pm = penaltyClientMatch(userId); if (pm) pm.playerDisconnected(userId);
  const rm = raceClientMatch(userId); if (rm) rm.playerDisconnected(userId);
  const nm = nardiClientMatch(userId); if (nm) nm.playerDisconnected(userId);
  const tm = tradeClientMatch(userId); if (tm) tm.forfeit(userId); // ban = immediate, no 2-minute wait
  if (crashEngine) crashEngine.cancelBet(userId).catch(() => {});
  broadcastPenaltyLobby(); broadcastRaceLobby(); broadcastNardiLobby(); broadcastTradeLobby(); broadcastHokmLobby();
}

function resolveUser(req) {
  const initData = req.get('X-Telegram-Init-Data');
  if (initData) {
    const v = verifyInitData(initData, BOT_TOKEN);
    if (!v.ok) return { error: v.error };
    return {
      userId: 'tg:' + v.user.id,
      name: [v.user.first_name, v.user.last_name].filter(Boolean).join(' ') || v.user.username || ('بازیکن ' + v.user.id),
    };
  }
  if (ALLOW_GUEST) {
    const gid = req.get('X-Guest-Id');
    if (gid && /^[A-Za-z0-9_-]{6,40}$/.test(gid)) return { userId: 'guest:' + gid, name: 'مهمان', guest: true };
  }
  return { error: 'auth required' };
}

app.get('/api/wheel/status', async (req, res) => {
  const u = resolveUser(req);
  if (u.error) return res.status(401).json({ error: u.error });
  res.json({ ...wheel.status(u.userId), coins: await coinsOf(u.userId) });
});

app.post('/api/wheel/spin', async (req, res) => {
  const u = resolveUser(req);
  if (u.error) return res.status(401).json({ error: u.error });
  if (store.isBanned(u.userId)) return res.status(403).json({ error: 'حساب شما مسدود شده است.' });
  if (ledger.enabled) {
    // Emergency stop blocks the spin BEFORE it is recorded for the day.
    try {
      const stops = await ledger.stops();
      if (stops.stop_games) return res.status(403).json({ error: 'بازی موقتاً متوقف است' });
    } catch (e) { return res.status(503).json({ error: 'سرویس پرداخت موقتاً در دسترس نیست' }); }
  }
  const r = wheel.spin(u.userId);
  // Idempotent re-credit: if the first credit failed after the spin was
  // recorded, a retry (alreadySpun) must still pay the prize, never lose it.
  if (ledger.enabled && r.prize > 0) {
    try {
      await ledger.creditPrize(u.userId, r.prize, `wheel:${u.userId}:${r.date}`);
    } catch (e) { console.error('[ledger-test] wheel prize failed:', e.message); }
  }
  if (ledger.enabled) r.coins = await coinsOf(u.userId);
  // A wheel prize is a real result: record it to the player stats and
  // the public History feed (it used to only bump the balance, so wheel
  // wins never appeared in the feed). stake = prize, so the row reads
  // as a ×1.00 win on a free spin.
  if (!r.alreadySpun && r.prize > 0) {
    store.recordMatch(u.userId, 'win', r.prize);
    store.pushFeed({ game: 'گردونه', name: String(u.name || '').split(' ')[0], stake: r.prize, payout: r.prize, vsBot: false });
    broadcastFeed();
  }
  res.json(r);
});

app.use((err, req, res, next) => {
  console.error('[http error]', err);
  res.status(500).json({ error: 'internal error' });
});

const server = http.createServer(app);
// Hardened WebSocket endpoint:
//  - 8 KB max frame (the ws default is 100 MB);
//  - browsers must connect from this site (Origin check);
//  - limited number of sockets per IP;
//  - idle/unauthenticated sockets are dropped (see the connection handler).
const ipConns = new Map();
const wss = new WebSocketServer({
  server,
  path: '/ws',
  maxPayload: 8 * 1024,
  verifyClient: (info, done) => {
    if (!originAllowed(info.origin, info.req.headers.host, ALLOWED_ORIGINS)) return done(false, 403, 'bad origin');
    const ip = clientIp(info.req, TRUST_PROXY);
    if ((ipConns.get(ip) || 0) >= WS_MAX_PER_IP) return done(false, 429, 'too many connections');
    done(true);
  },
});

// Disconnect grace: a mobile network blip must not instantly forfeit a
// stake. The player has RECONNECT_GRACE_MS to come back (re-auth) before a
// live penalty/race match is forfeited.
const graceTimers = new Map(); // userId -> timeout
function clearGrace(userId) {
  const t = graceTimers.get(userId);
  if (t) { clearTimeout(t); graceTimers.delete(userId); }
}
// After a (re)connect: resend whatever live match the player is in.
function resendActive(userId, ws) {
  const pm = penaltyClientMatch(userId);
  if (pm) coinsOf(userId).then((coins) => send(ws, { type: 'penalty_state', match: pm.stateFor(userId), coins }));
  if (nardiRooms.roomOf(userId)) send(ws, { type: 'nardi_room', room: nardiRoomView(nardiRooms.roomOf(userId)), reason: null });
  const nm = nardiClientMatch(userId);
  if (nm) sendNardiState(nm, userId);
  if (hokmRooms.roomOf(userId)) send(ws, { type: 'hokm_room', room: hokmRoomView(hokmRooms.roomOf(userId)), reason: null });
  { const hr = hokmRooms.roomOf(userId); if (hr && hr.members.length === 4 && !hokmClientMatch(userId)) startHokmRoom(hr); }
  const hm = hokmClientMatch(userId);
  if (hm) { hm.playerReconnected(userId); sendHokmState(hm, userId); }
  if (tradeRooms.roomOf(userId)) send(ws, { type: 'trade_room', room: tradeRoomView(tradeRooms.roomOf(userId)), reason: null });
  const tm = tradeClientMatch(userId);
  if (tm) {
    tm.playerReconnected(userId); // cancels the 2-minute disconnect timer
    sendTradeState(tm, userId);
    sendTradeSnapshot(userId);
  }
  const rm = raceClientMatch(userId);
  if (rm) {
    send(ws, { type: 'race_track', matchId: rm.id, track: trackData() });
    coinsOf(userId).then((coins) => send(ws, { type: 'race_state', match: rm.stateFor(userId), coins }));
  }
}

// userId -> { ws, userId, name, tableId }
const clients = new Map();

function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

// TEST ONLY server-authoritative crash (CASINO_LEDGER_TEST=1): rounds,
// commit/reveal crash point and ledger holds/settlement live in
// src/crash.js. Flag off: engine is never created and the client-only
// play-coin crash demo behaves exactly as before.
let crashEngine = null;
function broadcastCrash() {
  if (!crashEngine) return;
  for (const userId of crashEngine.watchers) {
    const c = clients.get(userId);
    if (c) send(c.ws, { type: 'crash_state', crash: crashEngine.stateFor(userId) });
  }
}
if (ledger.enabled) {
  crashEngine = new CrashEngine({
    hold: (userId, stake, betId) => ledger.holdBet(userId, stake, betId),
    settle: (betId, payout) => ledger.settleBet(betId, payout),
    refund: (betId) => ledger.refundBet(betId),
    onState: broadcastCrash,
    onSettled: (userId, stake, payout) => {
      if (payout > stake) {
        store.recordMatch(userId, 'win', payout - stake);
        const c = clients.get(userId);
        store.pushFeed({ game: 'کرش', name: String((c && c.name) || '').split(' ')[0], stake, payout, vsBot: false });
        broadcastFeed();
      } else if (payout < stake) store.recordMatch(userId, 'loss', payout - stake);
      else store.recordMatch(userId, 'draw', 0);
      const c = clients.get(userId);
      if (c) send(c.ws, { type: 'stats', stats: store.getStats(userId) });
      sendCoinsOf(userId);
    },
  }, {
    // Timing/seed overrides exist ONLY inside this test-flag branch so
    // integration tests can play deterministic rounds quickly.
    waitMs: Number(process.env.CRASH_TEST_WAIT_MS || 4000),
    crashedMs: Number(process.env.CRASH_TEST_CRASHED_MS || 2600),
    growth: Number(process.env.CRASH_TEST_GROWTH || 0.115),
    seedQueue: (process.env.CRASH_TEST_SEEDS || '').split(',').map((x) => x.trim()).filter(Boolean),
  });
  crashEngine.start();
}

async function broadcastTable(table) {
  for (const c of clients.values()) {
    if (c.tableId === table.id) {
      send(c.ws, { type: 'table_state', table: table.stateFor(c.userId), coins: await coinsOf(c.userId) });
    }
  }
}

function broadcastLobby() {
  const msg = { type: 'lobby', tables: tables.map((t) => t.lobbyInfo()) };
  for (const c of clients.values()) send(c.ws, msg);
}

tables.forEach((t) => {
  t.onState = () => { broadcastTable(t); broadcastLobby(); };
  // A finished Hold'em hand is a real result: record every human's
  // outcome to the player stats and the public results feed, the same
  // way settleMatch does for penalty/race. Without this, poker wins
  // never appeared in the History feed at all.
  t.onHandEnd = (table) => {
    const res = table.lastResult;
    if (!res || !res.winners || !res.winners.length) return;
    const winnerSeats = new Set(res.winners.map((w) => w.seat));
    const vsBot = (table.handPlayers || []).some((i) => table.seats[i] && table.seats[i].userId === BOT_USER_ID);
    const firstName = (n) => String(n || '').split(' ')[0];
    // Winners: stats win (net = won − contributed) + a feed line.
    for (const w of res.winners) {
      const seat = table.seats[w.seat];
      if (!seat || !seat.userId || seat.userId === BOT_USER_ID) continue;
      const contrib = (table.handContrib && table.handContrib[w.seat]) || 0;
      store.recordMatch(seat.userId, 'win', w.amount - contrib);
      store.pushFeed({ game: 'پوکر', name: firstName(seat.name), stake: contrib, payout: w.amount, vsBot });
    }
    // Everyone else who was dealt in and lost: stats loss.
    for (const i of (table.handPlayers || [])) {
      if (winnerSeats.has(i)) continue;
      const seat = table.seats[i];
      if (!seat || !seat.userId || seat.userId === BOT_USER_ID) continue;
      const contrib = (table.handContrib && table.handContrib[i]) || 0;
      store.recordMatch(seat.userId, 'loss', -contrib);
    }
    broadcastFeed();
    for (const i of (table.handPlayers || [])) {
      const seat = table.seats[i];
      if (!seat || !seat.userId || seat.userId === BOT_USER_ID) continue;
      const c = clients.get(seat.userId);
      if (c) send(c.ws, { type: 'stats', stats: store.getStats(seat.userId) });
    }
  };
  t._onStand = (userId, back) => {
    (async () => {
      if (ledger.enabled) await pokerSettle(t.id, userId, back || 0);
      else if (back > 0) store.addCoins(userId, back);
      await sendCoinsOf(userId);
    })().catch((e) => console.error('[ledger-test] poker stand settle failed:', e.message));
  };
});

// House bot on table 1 (temporary, owner's decision): one human can start
// a hand. It is labelled as a bot at the table.
const _houseBot = attachHouseBot(tables[0]);
if (_houseBot.ok) console.log('[casino] house bot seated at میز ۱ (temporary)');
else console.log('[casino] house bot NOT seated:', _houseBot.error);

function tableById(id) { return tables.find((t) => t.id === id); }

const userChains = new Map(); // userId -> promise chain serializing WS handlers
wss.on('connection', (ws, req) => {
  let me = null; // { userId, name }
  let guest = false;
  const ip = clientIp(req, TRUST_PROXY);
  ipConns.set(ip, (ipConns.get(ip) || 0) + 1);
  // Flood protection: 30 msgs/s sustained, bursts of 60 (a racing client
  // sends ~7/s). Persistent flooders are disconnected.
  const take = createBucket(30, 60);
  let strikes = 0;
  // Liveness: ping every 25 s, drop sockets that never pong; drop sockets
  // that do not authenticate within 10 s.
  let alive = true;
  ws.on('pong', () => { alive = true; });
  const pingTimer = setInterval(() => {
    if (!alive) return ws.terminate();
    alive = false;
    try { ws.ping(); } catch { /* closed */ }
  }, 25000);
  const authTimer = setTimeout(() => { if (!me) ws.close(4002, 'auth timeout'); }, 10000);

  ws.on('message', (raw) => {
    if (!take()) { if (++strikes > 30) ws.close(1008, 'rate limit'); return; }
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    // JSON.parse('null') / numbers / arrays used to crash the server here.
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.type !== 'string') return;
    // Serialize handlers per user: join handlers check state, await a
    // balance read, then mutate — two rapid joins must not both pass
    // (double queue entry / double match / double hold).
    if (me) {
      const uid = me.userId;
      const prev = userChains.get(uid) || Promise.resolve();
      const run = prev.then(() => handle(msg)).catch((e) => console.error('[ws] handler error:', e && e.stack || e));
      userChains.set(uid, run);
      run.finally(() => { if (userChains.get(uid) === run) userChains.delete(uid); });
    } else {
      handle(msg).catch((e) => console.error('[ws] handler error:', e && e.stack || e));
    }
  });

  async function handle(msg) {
    // ---- auth (first message) ----
    if (msg.type === 'auth') {
      if (me) return; // one identity per socket
      if (msg.initData) {
        const v = verifyInitData(msg.initData, BOT_TOKEN);
        if (!v.ok) return send(ws, { type: 'auth_error', error: 'احراز هویت تلگرام ناموفق بود: ' + v.error });
        me = {
          userId: 'tg:' + v.user.id,
          name: [v.user.first_name, v.user.last_name].filter(Boolean).join(' ') || v.user.username || ('بازیکن ' + v.user.id),
          isAdmin: isAdminId(v.user.id),
        };
      } else if (msg.guestName && ALLOW_GUEST) {
        guest = true;
        me = {
          userId: 'guest:' + Math.random().toString(36).slice(2, 10),
          name: String(msg.guestName).slice(0, 20) || 'مهمان',
          isAdmin: false,
        };
      } else {
        return send(ws, { type: 'auth_error', error: 'برای ورود باید از مینی‌اپ تلگرام باز کنی.' });
      }
      clearTimeout(authTimer);
      // One live session per user: the newest connection wins and the old
      // socket is closed (its close handler sees it was replaced and does
      // not forfeit anything). Cancels a pending disconnect grace.
      const prev = clients.get(me.userId);
      const prevTable = prev ? prev.tableId : null;
      clearGrace(me.userId);
      clients.set(me.userId, { ws, userId: me.userId, name: me.name, tableId: prevTable });
      if (prev && prev.ws !== ws) { try { prev.ws.close(4001, 'replaced by a newer session'); } catch { /* gone */ } }
      // Fetch the player's Telegram photo (cached); the next table
      // broadcast will include it as a circular avatar.
      fetchAvatar(BOT_TOKEN, me.userId).then((url) => {
        if (!url) return;
        send(ws, { type: 'avatar', url });
        for (const t of tables) if (t.seatOf(me.userId) >= 0) broadcastTable(t);
        broadcastLobby();
      });
      send(ws, {
        type: 'authed',
        userId: me.userId,
        name: me.name,
        guest,
        coins: ledger.enabled ? await coinsOf(me.userId, true) : store.getCoins(me.userId),
        ledgerTest: ledger.enabled,
        isAdmin: !!me.isAdmin,
        banned: store.isBanned(me.userId),
      });
      send(ws, { type: 'stats', stats: store.getStats(me.userId) });
      if (ledger.enabled && !guest) { try { send(ws, { type: 'wallet_status', wallet: await ledger.walletStatus(me.userId) }); } catch (e) {} }
      send(ws, { type: 'feed', feed: store.getFeed() });
      resendActive(me.userId, ws);
      return;
    }

    // Client heartbeat (before the auth gate on purpose): a pong proves the
    // link is alive even while auth is still in flight. The browser answers
    // the server's ws ping frames internally, so without this the client has
    // no way to notice a silent drop (VPN / tunnel cut).
    if (msg.type === 'ping') return send(ws, { type: 'pong' });

    if (!me) return send(ws, { type: 'auth_error', error: 'اول احراز هویت کن.' });
    const client = clients.get(me.userId);
    if (!client) return;
    // Banned users can watch the lobby but cannot join, sit, top up or act.
    if (store.isBanned(me.userId) && ['join', 'sit', 'topup', 'action', 'penalty_join', 'penalty_choose', 'nardi_join', 'nardi_create_room', 'nardi_join_room', 'nardi_double', 'nardi_double_reply', 'nardi_roll', 'nardi_move', 'hokm_join', 'hokm_create_room', 'hokm_join_room', 'hokm_start_room', 'hokm_play', 'hokm_trump', 'race_join', 'race_input', 'trade_join', 'trade_create_room', 'trade_join_room', 'trade_enter', 'trade_bot_join', 'trade_open', 'trade_close', 'trade_add', 'trade_order', 'trade_order_cancel', 'trade_tpsl', 'crash_bet', 'crash_cancel', 'crash_cashout'].includes(msg.type)) {
      return send(ws, { type: 'error', error: 'حساب شما مسدود شده است.' });
    }

    const table = msg.tableId ? tableById(msg.tableId) : (client.tableId ? tableById(client.tableId) : null);

    switch (msg.type) {
      case 'wallet_status': {
        if (!ledger.enabled || guest) return send(ws, { type: 'wallet_status', wallet: null });
        try { return send(ws, { type: 'wallet_status', wallet: await ledger.walletStatus(me.userId) }); }
        catch (e) { return send(ws, { type: 'wallet_error', error: e.message }); }
      }
      case 'wallet_set': case 'wallet_confirm': case 'wallet_cancel': {
        if (!ledger.enabled || guest) return send(ws, { type: 'wallet_error', error: 'اول از مینی‌اپ تلگرام وارد شو.' });
        try {
          const wallet = msg.type === 'wallet_set' ? await ledger.setWallet(me.userId, String(msg.wallet || '').trim())
            : msg.type === 'wallet_confirm' ? await ledger.confirmWallet(me.userId)
            : await ledger.cancelWallet(me.userId);
          return send(ws, { type: 'wallet_status', wallet });
        } catch (e) { return send(ws, { type: 'wallet_error', error: e.message }); }
      }
      case 'deposit_create': case 'withdrawal_request': {
        if (!ledger.enabled || guest) return send(ws, { type: 'wallet_error', error: 'اول از مینی‌اپ تلگرام وارد شو.' });
        const amountNano = Number(msg.amountNano);
        if (!Number.isSafeInteger(amountNano) || amountNano < 10000000 || amountNano > 100000000000)
          return send(ws, { type: 'wallet_error', error: 'مبلغ باید از 0.01 تا 100 GRAM باشد.' });
        const reqId = 'miniapp-' + me.userId + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
        try {
          if (msg.type === 'deposit_create') {
            const intent = await ledger.createDeposit(me.userId, amountNano, reqId);
            return send(ws, { type: 'deposit_created', intent });
          }
          const wd = await ledger.requestWithdrawal(me.userId, amountNano, reqId);
          send(ws, { type: 'withdrawal_created', withdrawal: wd });
          return send(ws, { type: 'coins', coins: await coinsOf(me.userId, true) });
        } catch (e) { return send(ws, { type: 'wallet_error', error: e.message }); }
      }
      case 'history_get': {
        // Read-only history. user_id comes from the authenticated socket
        // (initData-verified at auth), never from the client message.
        const reqId = Number.isSafeInteger(msg.reqId) ? msg.reqId : 0;
        if (!ledger.enabled || guest) return send(ws, { type: 'history_error', reqId, error: 'اول از مینی‌اپ تلگرام وارد شو.' });
        const filter = ['all', 'deposit', 'withdraw', 'game'].includes(msg.filter) ? msg.filter : 'all';
        const cursor = typeof msg.cursor === 'string' && msg.cursor.length <= 220 ? msg.cursor : null;
        const limit = Number.isSafeInteger(msg.limit) ? Math.max(1, Math.min(50, msg.limit)) : 10;
        try {
          const out = await ledger.history(me.userId, filter, cursor, limit);
          return send(ws, { type: 'history', reqId, items: out.items || [], next: out.next || null, price: out.price || { usd: null, stale: false } });
        } catch (e) { return send(ws, { type: 'history_error', reqId, error: e.message }); }
      }
      case 'price_get': {
        // Display-only GRAM/USD price from the ledger service (server-side
        // fetch, cached there); browser never calls a price API directly.
        if (!ledger.enabled) return send(ws, { type: 'gram_price', price: { usd: null, stale: false } });
        try { return send(ws, { type: 'gram_price', price: await ledger.price() }); }
        catch (e) { return send(ws, { type: 'gram_price', price: { usd: null, stale: true } }); }
      }
      case 'balance_refresh':
        // External credit (payment bot/watcher, same ledger DB + same
        // Telegram user id) must show in the Mini App without a game
        // action: always read fresh, never the 250ms cache.
        return send(ws, { type: 'coins', coins: ledger.enabled ? await coinsOf(me.userId, true) : store.getCoins(me.userId) });
      case 'list_tables':
        return send(ws, { type: 'lobby', tables: tables.map((t) => t.lobbyInfo()) });
      case 'join': {
        if (!table) return send(ws, { type: 'error', error: 'میز پیدا نشد' });
        client.tableId = table.id;
        table.join();
        table.playerReconnected(me.userId);
        return send(ws, { type: 'table_state', table: table.stateFor(me.userId), coins: await coinsOf(me.userId) });
      }
      case 'leave_lobby': {
        client.tableId = null;
        return send(ws, { type: 'lobby', tables: tables.map((t) => t.lobbyInfo()) });
      }
      case 'sit': {
        if (!table) return send(ws, { type: 'error', error: 'اول وارد یک میز شو' });
        const buyin = Number(msg.buyin);
        const seatNo = Number(msg.seat);
        if (!Number.isSafeInteger(buyin) || !Number.isInteger(seatNo)) return send(ws, { type: 'error', error: 'مقدار نامعتبر' });
        if (ledger.enabled) {
          if (!(await canAffordStake(me.userId, buyin))) return send(ws, { type: 'error', error: 'موجودی GRAM کافی نیست' });
          let betId;
          try { betId = await pokerHold(table.id, me.userId, buyin); }
          catch (e) { return send(ws, { type: 'error', error: e.message === 'games_stopped' ? 'بازی موقتاً متوقف است' : 'موجودی GRAM کافی نیست' }); }
          const r = table.sit(me.userId, me.name, seatNo, buyin, buyin);
          if (!r.ok) {
            // Roll back ONLY this buy-in hold (like top-up): settling the
            // whole session here would pay out the existing stack's holds
            // while the stack stays at the table.
            const key = table.id + ':' + me.userId;
            const bets = pokerOpenBets.get(key) || [];
            pokerOpenBets.set(key, bets.filter((x) => x !== betId));
            await ledger.refundBet(betId);
            return send(ws, { type: 'error', error: r.error });
          }
          return send(ws, { type: 'coins', coins: await coinsOf(me.userId), ledgerBetId: betId });
        }
        const coins = store.getCoins(me.userId);
        const r = table.sit(me.userId, me.name, seatNo, buyin, coins);
        if (!r.ok) return send(ws, { type: 'error', error: r.error });
        if (store.addCoins(me.userId, -buyin) === null) { table.leave(me.userId); return send(ws, { type: 'error', error: 'موجودی GRAM کافی نیست' }); }
        return send(ws, { type: 'coins', coins: store.getCoins(me.userId) });
      }
      case 'topup': {
        if (!table) return send(ws, { type: 'error', error: 'اول وارد یک میز شو' });
        const amount = Number(msg.amount);
        if (!Number.isSafeInteger(amount)) return send(ws, { type: 'error', error: 'مقدار نامعتبر' });
        if (ledger.enabled) {
          if (!(await canAffordStake(me.userId, amount))) return send(ws, { type: 'error', error: 'موجودی GRAM کافی نیست' });
          let betId;
          try { betId = await pokerHold(table.id, me.userId, amount); }
          catch (e) { return send(ws, { type: 'error', error: e.message === 'games_stopped' ? 'بازی موقتاً متوقف است' : 'موجودی GRAM کافی نیست' }); }
          const r = table.topup(me.userId, amount, amount);
          if (!r.ok) {
            // Roll back only this top-up hold, keep the session's other holds.
            const key = table.id + ':' + me.userId;
            const bets = pokerOpenBets.get(key) || [];
            pokerOpenBets.set(key, bets.filter((x) => x !== betId));
            await ledger.refundBet(betId);
            return send(ws, { type: 'error', error: r.error });
          }
          return send(ws, { type: 'coins', coins: await coinsOf(me.userId), ledgerBetId: betId });
        }
        const coins = store.getCoins(me.userId);
        const r = table.topup(me.userId, amount, coins);
        if (!r.ok) return send(ws, { type: 'error', error: r.error });
        if (store.addCoins(me.userId, -amount) === null) return send(ws, { type: 'error', error: 'موجودی GRAM کافی نیست' });
        return send(ws, { type: 'coins', coins: store.getCoins(me.userId) });
      }
      case 'leave': {
        if (!table) return send(ws, { type: 'error', error: 'سر میز نیستی' });
        const r = table.leave(me.userId);
        if (r.ok && ledger.enabled) await pokerSettle(table.id, me.userId, r.back || 0);
        else if (r.ok && r.back > 0) store.addCoins(me.userId, r.back);
        client.tableId = null;
        return send(ws, { type: 'coins', coins: await coinsOf(me.userId) });
      }
      case 'action': {
        if (!table) return send(ws, { type: 'error', error: 'سر میز نیستی' });
        const r = table.action(me.userId, msg.action, msg.amount);
        if (!r.ok) return send(ws, { type: 'error', error: r.error });
        return;
      }
      // ---- Penalty shootout ----
      case 'penalty_lobby':
        return send(ws, { type: 'penalty_lobby', lobbies: penaltyLobbyInfo() });
      case 'penalty_join': {
        const stake = Number(msg.stake);
        if (!PENALTY_STAKES.includes(stake)) return send(ws, { type: 'error', error: 'ورودی نامعتبر' });
        if (penaltyClientMatch(me.userId)) return send(ws, { type: 'error', error: 'الان تو یه بازی پنالتی هستی' });
        for (const q of penaltyQueues.values()) {
          if (q.some((e) => e.userId === me.userId)) return send(ws, { type: 'error', error: 'الان تو صف پنالتی هستی' });
        }
        if (!(await canAffordStake(me.userId, stake))) { send(ws, { type: 'error', error: 'موجودی GRAM کافی نیست' }); return send(ws, { type: 'penalty_dequeued' }); }
        penaltyQueues.get(stake).push({ userId: me.userId, name: me.name, joinedAt: Date.now() });
        broadcastPenaltyLobby();
        return send(ws, { type: 'penalty_queued', stake });
      }
      case 'penalty_leave_queue': {
        for (const q of penaltyQueues.values()) {
          const i = q.findIndex((e) => e.userId === me.userId);
          if (i >= 0) q.splice(i, 1);
        }
        broadcastPenaltyLobby();
        return send(ws, { type: 'penalty_lobby', lobbies: penaltyLobbyInfo() });
      }
      case 'penalty_choose': {
        const m = penaltyClientMatch(me.userId);
        if (!m) return send(ws, { type: 'error', error: 'تو بازی پنالتی نیستی' });
        const r = m.choose(me.userId, Number(msg.zone));
        if (!r.ok) return send(ws, { type: 'error', error: r.error });
        return;
      }
      case 'penalty_leave': {
        const m = penaltyClientMatch(me.userId);
        if (!m) return send(ws, { type: 'penalty_lobby', lobbies: penaltyLobbyInfo() });
        m.forfeit(me.userId);
        if (ledger.enabled && m._settlePromise) await m._settlePromise;
        return send(ws, { type: 'coins', coins: ledger.enabled ? await coinsOf(me.userId) : store.getCoins(me.userId) });
      }
      // ---- Hokm online ----
      case 'hokm_lobby':
        return send(ws, { type: 'hokm_lobby', lobbies: hokmLobbyInfo() });
      case 'hokm_join': {
        const stake = Number(msg.stake);
        if (!HOKM_STAKES.includes(stake)) return send(ws, { type: 'error', error: 'ورودی نامعتبر' });
        if (hokmClientMatch(me.userId)) return send(ws, { type: 'error', error: 'الان تو یه بازی حکم هستی' });
        if (hokmInQueue(me.userId)) return send(ws, { type: 'error', error: 'الان تو صف حکم هستی' });
        if (hokmRooms.roomOf(me.userId)) return send(ws, { type: 'error', error: 'اول از اتاق دوستانه بیرون بیا' });
        if (!(await canAffordStake(me.userId, stake))) return send(ws, { type: 'error', error: 'موجودی GRAM کافی نیست' });
        hokmQueues.get(stake).push({ userId: me.userId, name: me.name, joinedAt: Date.now() });
        broadcastHokmLobby();
        return send(ws, { type: 'hokm_queued', stake });
      }
      case 'hokm_leave_queue': {
        for (const q of hokmQueues.values()) {
          const i = q.findIndex((e) => e.userId === me.userId);
          if (i >= 0) q.splice(i, 1);
        }
        broadcastHokmLobby();
        send(ws, { type: 'hokm_dequeued' });
        return send(ws, { type: 'hokm_lobby', lobbies: hokmLobbyInfo() });
      }
      case 'hokm_create_room': {
        const stake = Number(msg.stake || 0);
        if (stake !== 0 && !HOKM_STAKES.includes(stake)) return send(ws, { type: 'error', error: 'ورودی نامعتبر' });
        if (hokmClientMatch(me.userId)) return send(ws, { type: 'error', error: 'الان تو یه بازی حکم هستی' });
        if (hokmInQueue(me.userId)) return send(ws, { type: 'error', error: 'اول از صف حکم بیا بیرون' });
        if (!(await canAffordStake(me.userId, stake))) return send(ws, { type: 'error', error: 'موجودی GRAM کافی نیست' });
        const r = hokmRooms.create(me.userId, me.name, stake, Date.now());
        if (!r.ok) return send(ws, { type: 'error', error: r.error });
        return sendHokmRoom(me.userId);
      }
      case 'hokm_join_room': {
        if (hokmClientMatch(me.userId)) return send(ws, { type: 'error', error: 'الان تو یه بازی حکم هستی' });
        if (hokmInQueue(me.userId)) return send(ws, { type: 'error', error: 'اول از صف حکم بیا بیرون' });
        const o = hokmRooms.open(msg.code, me.userId);
        if (!o.ok) return send(ws, { type: 'error', error: o.error });
        const room = o.room;
        if (!(await canAffordStake(me.userId, room.stake))) return send(ws, { type: 'error', error: 'موجودی GRAM کافی نیست (شرط این اتاق ' + (room.stake / 100).toFixed(2) + ' GRAM است)' });
        // Leaving our own open room (if any) so we can't be in two games.
        const old = hokmRooms.leave(me.userId);
        if (old && !old.removed) sendHokmRoomToAll(old.room);
        const j = hokmRooms.join(room, me.userId, me.name);
        if (!j.ok) return send(ws, { type: 'error', error: j.error });
        sendHokmRoomToAll(room);
        // The host's app may be closed (they went to Telegram to send the link):
        // tell them there. Never when they are watching the room.
        if (room.members.length === 4) await startHokmRoom(room);   // waits + pings by itself if someone is away
        else if (BOT_TOKEN && me.userId !== room.hostId && !clients.has(room.hostId)) {
          tradeTgNotify(room.hostId, 'friend-joined', { name: me.name, count: room.members.length, ttlMin: Math.max(1, Math.round((room.expiresAt - Date.now()) / 60000)) });
        }
        return;
      }
      case 'hokm_start_room': {
        const room = hokmRooms.roomOf(me.userId);
        if (!room || room.hostId !== me.userId) return send(ws, { type: 'error', error: 'فقط میزبان اتاق می‌تواند بازی را شروع کند' });
        if (room.stake > 0 && room.members.length < 4) return send(ws, { type: 'error', error: 'برای بازی شرط‌دار هر چهار نفر باید حاضر باشند' });
        return await startHokmRoom(room);
      }
      case 'hokm_leave_room': {
        const hr = hokmRooms.leave(me.userId);
        if (hr && !hr.removed) sendHokmRoomToAll(hr.room);
        return sendHokmRoom(me.userId, 'left');
      }
      case 'hokm_trump': {
        const m = hokmClientMatch(me.userId);
        if (!m) return;
        const r = m.chooseTrump(me.userId, String(msg.suit));
        if (!r.ok) { send(ws, { type: 'error', error: r.error }); sendHokmState(m, me.userId); }
        return;
      }
      case 'hokm_play': {
        const m = hokmClientMatch(me.userId);
        if (!m) return;
        const r = m.playCard(me.userId, Number(msg.id) | 0);
        if (!r.ok) { send(ws, { type: 'error', error: r.error }); sendHokmState(m, me.userId); }
        return;
      }
      case 'hokm_emote': {
        const m = hokmClientMatch(me.userId);
        if (m) m.emote(me.userId, String(msg.key));
        return;
      }
      case 'hokm_leave': {
        const m = hokmClientMatch(me.userId);
        if (m) m.leave(me.userId, 'leave');
        send(ws, { type: 'hokm_left' });
        return broadcastHokmLobby();
      }
      // ---- Backgammon online ----
      case 'nardi_lobby':
        return send(ws, { type: 'nardi_lobby', lobbies: nardiLobbyInfo() });
      case 'nardi_join': {
        const stake = Number(msg.stake);
        if (!NARDI_STAKES.includes(stake)) return send(ws, { type: 'error', error: 'ورودی نامعتبر' });
        if (nardiClientMatch(me.userId)) return send(ws, { type: 'error', error: 'الان تو یه بازی تخته نرد هستی' });
        if (nardiInQueue(me.userId)) return send(ws, { type: 'error', error: 'الان تو صف تخته نرد هستی' });
        if (nardiRooms.roomOf(me.userId)) return send(ws, { type: 'error', error: 'اول اتاق دوستانه‌ات را ببند' });
        if (!(await canAffordStake(me.userId, stake))) return send(ws, { type: 'error', error: 'موجودی GRAM کافی نیست' });
        nardiQueues.get(nqKey(stake, !!msg.cube)).push({ userId: me.userId, name: me.name, joinedAt: Date.now() });
        broadcastNardiLobby();
        return send(ws, { type: 'nardi_queued', stake, cube: !!msg.cube });
      }
      case 'nardi_create_room': {
        const stake = Number(msg.stake);
        if (!NARDI_STAKES.includes(stake)) return send(ws, { type: 'error', error: 'ورودی نامعتبر' });
        if (nardiClientMatch(me.userId)) return send(ws, { type: 'error', error: 'الان تو یه بازی تخته نرد هستی' });
        if (nardiInQueue(me.userId)) return send(ws, { type: 'error', error: 'اول از صف تخته نرد بیا بیرون' });
        if (!(await canAffordStake(me.userId, stake))) return send(ws, { type: 'error', error: 'موجودی GRAM کافی نیست' });
        const r = nardiRooms.create(me.userId, me.name, stake, Date.now(), !!msg.cube);
        if (!r.ok) return send(ws, { type: 'error', error: r.error });
        return sendNardiRoom(me.userId);
      }
      case 'nardi_cancel_room': {
        nardiRooms.cancel(me.userId);
        return sendNardiRoom(me.userId, 'cancelled');
      }
      case 'nardi_join_room': {
        if (nardiClientMatch(me.userId)) return send(ws, { type: 'error', error: 'الان تو یه بازی تخته نرد هستی' });
        if (nardiInQueue(me.userId)) return send(ws, { type: 'error', error: 'اول از صف تخته نرد بیا بیرون' });
        const o = nardiRooms.open(msg.code, me.userId);
        if (!o.ok) return send(ws, { type: 'error', error: o.error });
        const room = o.room;
        if (!clients.has(room.hostId)) {
          const pinged = BOT_TOKEN && tradeTgNotify(room.hostId, 'room-knock', { name: me.name, game: 'تخته‌نرد' });
          return send(ws, { type: 'error', error: pinged ? 'میزبان الان آنلاین نیست؛ برایش در تلگرام پیام فرستادم. چند دقیقه دیگر دوباره امتحان کن.' : 'میزبان الان آنلاین نیست؛ کمی بعد دوباره امتحان کن.' });
        }
        if (nardiClientMatch(room.hostId) || nardiInQueue(room.hostId)) return send(ws, { type: 'error', error: 'میزبان الان درگیر بازی دیگری است' });
        if (!(await canAffordStake(me.userId, room.stake))) return send(ws, { type: 'error', error: 'موجودی GRAM کافی نیست (شرط این اتاق ' + (room.stake / 100).toFixed(2) + ' GRAM است)' });
        // Leaving our own open room (if any) so we can't be in two games.
        if (nardiRooms.roomOf(me.userId)) { nardiRooms.cancel(me.userId); sendNardiRoom(me.userId, 'cancelled'); }
        const host = { userId: room.hostId, name: room.hostName };
        const res = await startNardiMatch(room.stake, host, { userId: me.userId, name: me.name }, true, !!room.cube);
        if (res && res.fail) {
          // The guest could not pay: the room (and its link) stays open.
          // The host could not pay: close the room.
          if (res.fail === room.hostId) { nardiRooms.remove(room.code); sendNardiRoom(room.hostId, 'host_broke'); }
          return;
        }
        nardiRooms.remove(room.code);
        sendNardiRoom(room.hostId, 'started');
        return;
      }
      case 'nardi_leave_queue': {
        for (const q of nardiQueues.values()) {
          const i = q.findIndex((e) => e.userId === me.userId);
          if (i >= 0) q.splice(i, 1);
        }
        broadcastNardiLobby();
        return send(ws, { type: 'nardi_lobby', lobbies: nardiLobbyInfo() });
      }
      case 'nardi_double': {
        const m = nardiClientMatch(me.userId);
        if (!m) return send(ws, { type: 'error', error: 'تو بازی تخته نرد نیستی' });
        const r = m.offerDouble(me.userId);
        if (!r.ok) { send(ws, { type: 'error', error: r.error }); sendNardiState(m, me.userId); }
        return;
      }
      case 'nardi_double_reply': {
        const m = nardiClientMatch(me.userId);
        if (!m) return send(ws, { type: 'error', error: 'تو بازی تخته نرد نیستی' });
        const r = await m.respondDouble(me.userId, !!msg.accept);
        if (!r.ok) { send(ws, { type: 'error', error: r.error }); sendNardiState(m, me.userId); }
        return;
      }
      case 'nardi_roll': {
        const m = nardiClientMatch(me.userId);
        if (!m) return send(ws, { type: 'error', error: 'تو بازی تخته نرد نیستی' });
        const r = m.roll(me.userId);
        if (!r.ok) { send(ws, { type: 'error', error: r.error }); sendNardiState(m, me.userId); }
        return;
      }
      case 'nardi_move': {
        const m = nardiClientMatch(me.userId);
        if (!m) return send(ws, { type: 'error', error: 'تو بازی تخته نرد نیستی' });
        const r = m.move(me.userId, msg.from, msg.to, msg.die);
        if (!r.ok) { send(ws, { type: 'error', error: r.error }); sendNardiState(m, me.userId); }
        return;
      }
      case 'nardi_resign': {
        const m = nardiClientMatch(me.userId);
        if (!m) return send(ws, { type: 'nardi_lobby', lobbies: nardiLobbyInfo() });
        m.resign(me.userId);
        if (ledger.enabled && m._settlePromise) await m._settlePromise;
        return send(ws, { type: 'coins', coins: await coinsOf(me.userId) });
      }
      // ---- Trading Race: binary options ----
      case 'trade_lobby':
        return send(ws, { type: 'trade_lobby', lobbies: tradeLobbyInfo(), price: btcFeed.getPrice(), fresh: btcFeed.isFresh() });
      case 'trade_watch':
        tradeWatchers.add(me.userId);
        sendTradeSnapshot(me.userId);
        return;
      case 'trade_unwatch':
        tradeWatchers.delete(me.userId);
        return;
      case 'trade_join': {
        const stake = Number(msg.stake);
        if (!tradeStakes(tradeKind(msg.mode)).includes(stake)) return send(ws, { type: 'error', error: 'ورودی نامعتبر' });
        if (tradeClientMatch(me.userId)) return send(ws, { type: 'error', error: 'الان تو یه مسابقه ترید هستی' });
        if (tradeInQueue(me.userId)) return send(ws, { type: 'error', error: 'الان تو صف مسابقه ترید هستی' });
        if (tradeRooms.roomOf(me.userId)) return send(ws, { type: 'error', error: 'اول اتاق دوستانه‌ات را ببند' });
        if (!(await canAffordStake(me.userId, stake))) return send(ws, { type: 'error', error: 'موجودی GRAM کافی نیست' });
        tradeQueues.get(tradeQKey(tradeKind(msg.mode), stake)).push({ userId: me.userId, name: me.name, joinedAt: Date.now() });
        broadcastTradeLobby();
        return send(ws, { type: 'trade_queued', stake, mode: tradeKind(msg.mode) });
      }
      case 'trade_leave_queue': {
        for (const q of tradeQueues.values()) {
          const i = q.findIndex((e) => e.userId === me.userId);
          if (i >= 0) q.splice(i, 1);
        }
        broadcastTradeLobby();
        return send(ws, { type: 'trade_lobby', lobbies: tradeLobbyInfo(), price: btcFeed.getPrice(), fresh: btcFeed.isFresh() });
      }
      case 'trade_create_room': {
        const stake = Number(msg.stake);
        if (!tradeStakes(tradeKind(msg.mode)).includes(stake)) return send(ws, { type: 'error', error: 'ورودی نامعتبر' });
        if (tradeClientMatch(me.userId)) return send(ws, { type: 'error', error: 'الان تو یه مسابقه ترید هستی' });
        if (tradeInQueue(me.userId)) return send(ws, { type: 'error', error: 'اول از صف مسابقه ترید بیا بیرون' });
        if (!(await canAffordStake(me.userId, stake))) return send(ws, { type: 'error', error: 'موجودی GRAM کافی نیست' });
        const r = tradeRooms.create(me.userId, me.name, stake, Date.now(), tradeKind(msg.mode));
        if (!r.ok) return send(ws, { type: 'error', error: r.error });
        return sendTradeRoom(me.userId);
      }
      case 'trade_cancel_room': {
        tradeRooms.cancel(me.userId);
        return sendTradeRoom(me.userId, 'cancelled');
      }
      case 'trade_join_room': {
        if (tradeClientMatch(me.userId)) return send(ws, { type: 'error', error: 'الان تو یه مسابقه ترید هستی' });
        if (tradeInQueue(me.userId)) return send(ws, { type: 'error', error: 'اول از صف مسابقه ترید بیا بیرون' });
        const o = tradeRooms.open(msg.code, me.userId);
        if (!o.ok) return send(ws, { type: 'error', error: o.error });
        const room = o.room;
        if (!clients.has(room.hostId)) return send(ws, { type: 'error', error: 'میزبان الان آنلاین نیست؛ کمی بعد دوباره امتحان کن' });
        if (tradeClientMatch(room.hostId) || tradeInQueue(room.hostId)) return send(ws, { type: 'error', error: 'میزبان الان درگیر بازی دیگری است' });
        if (!(await canAffordStake(me.userId, room.stake))) return send(ws, { type: 'error', error: 'موجودی GRAM کافی نیست (شرط این اتاق ' + (room.stake / 100).toFixed(2) + ' GRAM است)' });
        if (tradeRooms.roomOf(me.userId)) { tradeRooms.cancel(me.userId); sendTradeRoom(me.userId, 'cancelled'); }
        const host = { userId: room.hostId, name: room.hostName };
        const res = await startTradeMatch(room.stake, host, { userId: me.userId, name: me.name }, true, room.mode);
        if (res && res.fail) {
          if (res.fail === room.hostId) { tradeRooms.remove(room.code); sendTradeRoom(room.hostId, 'host_broke'); }
          return;
        }
        tradeRooms.remove(room.code);
        sendTradeRoom(room.hostId, 'started');
        return;
      }
      case 'trade_bot_join': {
        const stake = Number(msg.stake);
        if (stake !== 0 && !tradeStakes(tradeKind(msg.mode)).includes(stake)) return send(ws, { type: 'error', error: 'ورودی نامعتبر' });
        if (tradeClientMatch(me.userId)) return send(ws, { type: 'error', error: 'الان تو یه مسابقه ترید هستی' });
        if (tradeInQueue(me.userId)) return send(ws, { type: 'error', error: 'اول از صف مسابقه ترید بیا بیرون' });
        if (tradeRooms.roomOf(me.userId)) return send(ws, { type: 'error', error: 'اول اتاق دوستانه‌ات را ببند' });
        if (!(await canAffordStake(me.userId, stake))) return send(ws, { type: 'error', error: 'موجودی GRAM کافی نیست' });
        await startTradeBotMatch({ userId: me.userId, name: me.name }, stake, msg.difficulty, msg.mode);
        return;
      }
      case 'trade_enter': {
        const m = tradeClientMatch(me.userId);
        if (!m || typeof m.enter !== 'function') return send(ws, { type: 'error', error: 'تو مسابقه ترید نیستی' });
        const r = m.enter(me.userId, msg.dir);
        if (!r.ok) { send(ws, { type: 'error', error: r.error }); sendTradeState(m, me.userId); }
        return;
      }
      case 'trade_open': {
        const m = tradeClientMatch(me.userId);
        if (!m || typeof m.open !== 'function') return send(ws, { type: 'error', error: 'تو مسابقه ترید نرمال نیستی' });
        const r = m.open(me.userId, { dir: msg.dir, leverage: msg.leverage, margin: msg.margin, tp: msg.tp, sl: msg.sl });
        if (!r.ok) { send(ws, { type: 'error', error: r.error }); sendTradeState(m, me.userId); }
        return;
      }
      case 'trade_close': {
        const m = tradeClientMatch(me.userId);
        if (!m || typeof m.close !== 'function') return send(ws, { type: 'error', error: 'تو مسابقه ترید نرمال نیستی' });
        const pct = msg.percent == null ? undefined : Number(msg.percent);
        const r = m.close(me.userId, pct === undefined ? undefined : { percent: pct });
        if (!r.ok) { send(ws, { type: 'error', error: r.error }); sendTradeState(m, me.userId); }
        return;
      }
      case 'trade_order': {
        const m = tradeClientMatch(me.userId);
        if (!m || typeof m.placeOrder !== 'function') return send(ws, { type: 'error', error: 'تو مسابقه ترید نرمال نیستی' });
        const r = m.placeOrder(me.userId, { dir: msg.dir, leverage: msg.leverage, margin: msg.margin, price: msg.price, tp: msg.tp, sl: msg.sl });
        if (!r.ok) { send(ws, { type: 'error', error: r.error }); sendTradeState(m, me.userId); }
        return;
      }
      case 'trade_order_cancel': {
        const m = tradeClientMatch(me.userId);
        if (!m || typeof m.cancelOrder !== 'function') return send(ws, { type: 'error', error: 'تو مسابقه ترید نرمال نیستی' });
        const r = m.cancelOrder(me.userId);
        if (!r.ok) { send(ws, { type: 'error', error: r.error }); sendTradeState(m, me.userId); }
        return;
      }
      case 'trade_add': {
        const m = tradeClientMatch(me.userId);
        if (!m || typeof m.add !== 'function') return send(ws, { type: 'error', error: 'تو مسابقه ترید نرمال نیستی' });
        const r = m.add(me.userId, { margin: msg.margin });
        if (!r.ok) { send(ws, { type: 'error', error: r.error }); sendTradeState(m, me.userId); }
        return;
      }
      case 'trade_tpsl': {
        const m = tradeClientMatch(me.userId);
        if (!m || typeof m.updateTpsl !== 'function') return send(ws, { type: 'error', error: 'تو مسابقه ترید نرمال نیستی' });
        const r = m.updateTpsl(me.userId, { tp: msg.tp, sl: msg.sl });
        if (!r.ok) { send(ws, { type: 'error', error: r.error }); sendTradeState(m, me.userId); }
        return;
      }
      case 'trade_resign': {
        const m = tradeClientMatch(me.userId);
        if (!m) return send(ws, { type: 'trade_lobby', lobbies: tradeLobbyInfo(), price: btcFeed.getPrice(), fresh: btcFeed.isFresh() });
        m.resign(me.userId);
        if (ledger.enabled && m._settlePromise) await m._settlePromise;
        return send(ws, { type: 'coins', coins: await coinsOf(me.userId) });
      }
      case 'race_lobby':
        return send(ws, { type: 'race_lobby', lobbies: raceLobbyInfo() });
      case 'race_join': {
        const stake = Number(msg.stake);
        if (!RACE_STAKES.includes(stake)) return send(ws, { type: 'error', error: 'ورودی نامعتبر' });
        if (raceClientMatch(me.userId)) return send(ws, { type: 'error', error: 'الان تو یه مسابقه ماشین هستی' });
        for (const q of raceQueues.values()) {
          if (q.some((e) => e.userId === me.userId)) return send(ws, { type: 'error', error: 'الان تو صف مسابقه هستی' });
        }
        if (!(await canAffordStake(me.userId, stake))) return send(ws, { type: 'error', error: 'موجودی GRAM کافی نیست' });
        raceQueues.get(stake).push({ userId: me.userId, name: me.name, joinedAt: Date.now() });
        broadcastRaceLobby();
        return send(ws, { type: 'race_queued', stake });
      }
      case 'race_leave_queue': {
        for (const q of raceQueues.values()) {
          const i = q.findIndex((e) => e.userId === me.userId);
          if (i >= 0) q.splice(i, 1);
        }
        broadcastRaceLobby();
        return send(ws, { type: 'race_lobby', lobbies: raceLobbyInfo() });
      }
      case 'race_input': {
        const m = raceClientMatch(me.userId);
        if (!m) return;
        m.setInput(me.userId, msg.input || {});
        return;
      }
      case 'race_leave': {
        const m = raceClientMatch(me.userId);
        if (!m) return send(ws, { type: 'race_lobby', lobbies: raceLobbyInfo() });
        m.forfeit(me.userId);
        if (ledger.enabled && m._settlePromise) await m._settlePromise;
        return send(ws, { type: 'coins', coins: await coinsOf(me.userId) });
      }
      case 'crash_watch': {
        if (!crashEngine) return send(ws, { type: 'crash_state', crash: { enabled: false } });
        crashEngine.watchers.add(me.userId);
        return send(ws, { type: 'crash_state', crash: crashEngine.stateFor(me.userId), coins: await coinsOf(me.userId, true) });
      }
      case 'crash_unwatch':
        if (crashEngine) crashEngine.watchers.delete(me.userId);
        return;
      case 'crash_bet': {
        if (!crashEngine) return send(ws, { type: 'error', error: 'crash_test_disabled' });
        crashEngine.watchers.add(me.userId);
        try {
          const r = await crashEngine.placeBet(me.userId, me.name, Number(msg.stake), msg.autoCashAt);
          if (r.error) return send(ws, { type: 'error', error: r.error });
          send(ws, { type: 'crash_bet_ok', bet: r.bet, coins: await coinsOf(me.userId, true) });
          return broadcastCrash();
        } catch (e) {
          return send(ws, { type: 'error', error: e.message === 'games_stopped' ? 'بازی موقتاً متوقف است' : e.message });
        }
      }
      case 'crash_cancel': {
        if (!crashEngine) return send(ws, { type: 'error', error: 'crash_test_disabled' });
        try {
          const r = await crashEngine.cancelBet(me.userId);
          if (r.error) return send(ws, { type: 'error', error: r.error });
          send(ws, { type: 'crash_cancel_ok', refunded: r.refunded, coins: await coinsOf(me.userId, true) });
          return broadcastCrash();
        } catch (e) { return send(ws, { type: 'error', error: e.message }); }
      }
      case 'crash_cashout': {
        if (!crashEngine) return send(ws, { type: 'error', error: 'crash_test_disabled' });
        const r = await crashEngine.cashOut(me.userId);
        if (r.error) return send(ws, { type: 'error', error: r.error });
        send(ws, { type: 'crash_cashout_ok', payout: r.payout, cashMult: r.cashMult, replay: !!r.replay, coins: await coinsOf(me.userId, true) });
        return broadcastCrash();
      }
      case 'stats':
        return send(ws, { type: 'stats', stats: store.getStats(me.userId) });
      // Hokm is a local demo game (no balance effect), but leaving a match
      // mid-game records a negative point — and a negative point hits the
      // level directly (shell-lvl.js: -50 XP each). The client reports it
      // from hkConfirmExit; the fresh stats push re-renders the level at once.
      case 'hokm_forfeit':
        store.recordNegative(me.userId);
        return send(ws, { type: 'stats', stats: store.getStats(me.userId) });
      case 'feed':
        return send(ws, { type: 'feed', feed: store.getFeed() });
      default:
        return;
    }
  }

  ws.on('close', () => {
    clearInterval(pingTimer);
    clearTimeout(authTimer);
    const n = (ipConns.get(ip) || 1) - 1;
    if (n <= 0) ipConns.delete(ip); else ipConns.set(ip, n);
    if (!me) return;
    // Replaced by a newer session of the same user: nothing to clean up.
    const cur = clients.get(me.userId);
    if (!cur || cur.ws !== ws) return;
    clients.delete(me.userId);
    const client = { tableId: null };
    // Find the table the player was on and mark them disconnected.
    for (const t of tables) {
      if (t.seatOf(me.userId) >= 0) t.playerDisconnected(me.userId);
    }
    // Leave a penalty queue, or forfeit a live penalty match.
    for (const q of penaltyQueues.values()) {
      const i = q.findIndex((e) => e.userId === me.userId);
      if (i >= 0) q.splice(i, 1);
    }
    broadcastPenaltyLobby();
    for (const q of nardiQueues.values()) {
      const i = q.findIndex((e) => e.userId === me.userId);
      if (i >= 0) q.splice(i, 1);
    }
    broadcastNardiLobby();
    // Hokm: leave the queue and any open room; a live match keeps the seat
    // (the AI covers it) and has its own 2-minute forfeit timer.
    for (const q of hokmQueues.values()) {
      const i = q.findIndex((e) => e.userId === me.userId);
      if (i >= 0) q.splice(i, 1);
    }
    // A host who only switched apps (to send the invite) keeps the room until it
    // expires; every other member leaves as before.
    { const cur = hokmRooms.roomOf(me.userId);
      if (!(cur && cur.hostId === me.userId)) { const hr = hokmRooms.leave(me.userId); if (hr && !hr.removed) sendHokmRoomToAll(hr.room); } }
    { const hm = hokmClientMatch(me.userId); if (hm) hm.playerDisconnected(me.userId); }
    broadcastHokmLobby();
    // Leave a trade queue; a live trade match gets its own 2-minute
    // disconnect timer inside the match (not the short shared grace).
    for (const q of tradeQueues.values()) {
      const i = q.findIndex((e) => e.userId === me.userId);
      if (i >= 0) q.splice(i, 1);
    }
    tradeWatchers.delete(me.userId);
    broadcastTradeLobby();
    const tm = tradeClientMatch(me.userId);
    if (tm) tm.playerDisconnected(me.userId);
    // Leave a race queue, or forfeit a live race.
    for (const q of raceQueues.values()) {
      const i = q.findIndex((e) => e.userId === me.userId);
      if (i >= 0) q.splice(i, 1);
    }
    broadcastRaceLobby();
    void client;
    // Live penalty / race match: give the player a short window to come
    // back before the match is forfeited.
    if (penaltyClientMatch(me.userId) || raceClientMatch(me.userId) || nardiClientMatch(me.userId)) {
      const uid = me.userId;
      clearGrace(uid);
      graceTimers.set(uid, setTimeout(() => {
        graceTimers.delete(uid);
        if (clients.has(uid)) return; // came back
        const pm = penaltyClientMatch(uid); if (pm) pm.playerDisconnected(uid);
        const rm = raceClientMatch(uid); if (rm) rm.playerDisconnected(uid);
        const nm = nardiClientMatch(uid); if (nm) nm.playerDisconnected(uid);
      }, RECONNECT_GRACE_MS));
    }
  });
});

// TEST ONLY startup reconciliation: match state is in-memory, so any bet
// still held at boot belongs to a dead match — refund it rather than
// locking the stake forever.
if (ledger.enabled) {
  ledger.refundHeld()
    .then((r) => { if (r.refunded && r.refunded.length) console.log('[ledger-test] refunded held bets at boot:', r.refunded.join(',')); })
    .catch((e) => console.error('[ledger-test] boot refund-held failed:', e.message));
}
server.listen(PORT, '0.0.0.0', () => {
  console.log(`[casino] listening on http://0.0.0.0:${PORT} (guest mode: ${ALLOW_GUEST ? 'ON — test only' : 'off'})`);
  console.log(`[casino] tables: ${tables.map((t) => t.name).join(', ')} — Holdem 0.01/0.02 GRAM, 6-max`);
  if (!BOT_TOKEN) console.log('[casino] WARNING: TELEGRAM_BOT_TOKEN is not set — Telegram login will fail until it is set in .env');
  // Telegram bot: answers /start with the welcome + Mini App button.
  // Long polling, no webhook needed; can never crash the casino.
  startBot();
});

// ---- process safety ----
// A bug in one handler must not take the whole casino (and everybody's
// live matches) down; log it and keep serving.
process.on('uncaughtException', (e) => console.error('[casino] uncaughtException:', e && e.stack || e));
process.on('unhandledRejection', (e) => console.error('[casino] unhandledRejection:', e && e.stack || e));
// Write balances synchronously on shutdown so the last 200 ms of changes survive.
function shutdown(sig) {
  console.log(`[casino] ${sig} — saving balances and exiting`);
  try { store.flush(); } catch (e) { console.error(e); }
  try { wheel.flush && wheel.flush(); } catch { /* optional */ }
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('exit', () => { try { store.flush(); } catch { /* ignore */ } });
