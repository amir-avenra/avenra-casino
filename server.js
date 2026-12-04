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
const express = require('express');
const { WebSocketServer } = require('ws');
const { verifyInitData } = require('./src/telegram');
const { createStore } = require('./src/store');
const { Table } = require('./src/table');
const { attachHouseBot } = require('./src/bot-player');
const { PenaltyMatch, PENALTY_STAKES, PENALTY_BOT_USER_ID, PENALTY_BOT_NAME } = require('./src/penalty');
const { RaceMatch, RACE_STAKES, RACE_BOT_USER_ID, RACE_BOT_NAME, trackData } = require('./src/race');
const { fetchAvatar, avatarRouter } = require('./src/avatars');
const { startBot, isAdminId } = require('./src/bot');
const { createAdminRouter } = require('./src/admin');
const { createWheel } = require('./src/wheel');

const PORT = Number(process.env.PORT || 3000);
const ALLOW_GUEST = process.env.ALLOW_GUEST === 'true';
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TURN_SECONDS = Number(process.env.TURN_SECONDS || 30);

const store = createStore(path.join(__dirname, 'data'));
const wheel = createWheel(store, path.join(__dirname, 'data'));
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
app.use(express.json({ limit: '256kb' }));
const PUBLIC_DIR = path.join(__dirname, 'public');

app.get(['/', '/index.html'], (req, res, next) => {
  fs.readFile(path.join(PUBLIC_DIR, 'casino-mini-app.html'), 'utf8', (err, html) => {
    if (err) return next(err);
    res.setHeader('Cache-Control', 'no-cache');
    res.type('html').send(html.split('__APP_VERSION__').join(APP_VERSION));
  });
});
app.use(express.static(PUBLIC_DIR));

// Player profile photos (cached from Telegram, token stays server-side).
app.use('/avatars', avatarRouter());

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    // Build stamp: the git commit the server was started from (or a start
    // timestamp when git is unavailable), so a redeploy can be verified
    // from curl alone instead of guessing from uptime.
    version: APP_VERSION,
    startedAt: STARTED_AT,
    game: 'Holdem online',
    tables: tables.map((t) => t.lobbyInfo()),
    penalty: penaltyLobbyInfo(),
    race: raceLobbyInfo(),
    guestMode: ALLOW_GUEST,
    // Does the server have any admin Telegram IDs configured? (boolean only — never the IDs.)
    adminConfigured: (process.env.TELEGRAM_ADMIN_IDS || '').split(',').map((s) => s.trim()).filter(Boolean).length > 0,
    uptime_seconds: Math.floor(process.uptime()),
    time: new Date().toISOString(),
  });
});

// Admin API: initData + TELEGRAM_ADMIN_IDS verified on every request.
app.use('/api/admin', createAdminRouter(store, tables, (userId) => {
  // A banned user is forced off every table immediately; chips return.
  for (const t of tables) {
    if (t.seatOf(userId) >= 0) {
      const r = t.leave(userId);
      if (r.ok && r.back > 0) store.addCoins(userId, r.back);
    }
  }
}, () => clients.size));

// ---- Penalty shootout (1v1, server-authoritative) ----
// One waiting queue per stake. A human who waits 5s without a real
// opponent gets the temporary test bot (owner's call) so a game can
// start solo; two humans in the same queue always play each other.
// The bot is the house: it plays with house chips (no store balance).
const penaltyQueues = new Map(PENALTY_STAKES.map((s) => [s, []])); // stake -> [{ userId, name, joinedAt }]
const penaltyMatches = new Map(); // matchId -> PenaltyMatch
let penaltyBotBusy = false;

function penaltyLobbyInfo() {
  return PENALTY_STAKES.map((s) => ({
    stake: s,
    waiting: (penaltyQueues.get(s) || []).length,
    playing: [...penaltyMatches.values()].filter((m) => m.stake === s && m.phase !== 'finished').length,
  }));
}

function penaltyClientMatch(userId) {
  for (const m of penaltyMatches.values()) {
    if (m.players.some((p) => p.userId === userId)) return m;
  }
  return null;
}

function broadcastPenalty(match) {
  for (const p of match.players) {
    if (p.isBot) continue;
    const c = clients.get(p.userId);
    if (c) send(c.ws, { type: 'penalty_state', match: match.stateFor(p.userId), coins: store.getCoins(p.userId) });
  }
  broadcastPenaltyLobby();
}

function broadcastPenaltyLobby() {
  const msg = { type: 'penalty_lobby', lobbies: penaltyLobbyInfo() };
  for (const c of clients.values()) send(c.ws, msg);
}

// Start a match: collect the entry from each human (the bot is the house
// and pays nothing), then open the first choosing window.
function startPenaltyMatch(stake, a, b) {
  const m = new PenaltyMatch(stake);
  m.onState = () => broadcastPenalty(m);
  m.onEnd = (mm) => {
    const w = mm.players[mm.winner];
    if (w && !w.isBot) {
      store.addCoins(w.userId, mm.pot);
      const c = clients.get(w.userId);
      if (c) send(c.ws, { type: 'coins', coins: store.getCoins(w.userId) });
    }
    if (mm.players.some((p) => p.isBot)) penaltyBotBusy = false;
    setTimeout(() => penaltyMatches.delete(mm.id), 30000);
    broadcastPenalty(mm);
    broadcastPenaltyLobby();
  };
  m.addPlayer(a.userId, a.name, !!a.isBot);
  m.addPlayer(b.userId, b.name, !!b.isBot);
  if (a.isBot || b.isBot) penaltyBotBusy = true;
  penaltyMatches.set(m.id, m);
  // Collect the entry from each human player.
  for (const p of [a, b]) {
    if (!p.isBot) store.addCoins(p.userId, -stake);
  }
  m.start();
  return m;
}

// Matchmaker: runs every second. Two humans in a queue play each other;
// a lone human who waited 5s gets the temporary bot.
setInterval(() => {
  for (const stake of PENALTY_STAKES) {
    const q = penaltyQueues.get(stake);
    if (!q || q.length === 0) continue;
    if (q.length >= 2) {
      const a = q.shift();
      const b = q.shift();
      startPenaltyMatch(stake, a, b);
      continue;
    }
    const only = q[0];
    if (!penaltyBotBusy && Date.now() - only.joinedAt >= 5000) {
      q.shift();
      startPenaltyMatch(stake, only, { userId: PENALTY_BOT_USER_ID, name: PENALTY_BOT_NAME, isBot: true });
    }
  }
}, 1000);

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

function broadcastRace(match) {
  for (const p of match.players) {
    if (p.isBot) continue;
    const c = clients.get(p.userId);
    if (c) send(c.ws, { type: 'race_state', match: match.stateFor(p.userId), coins: store.getCoins(p.userId) });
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
function startRaceMatch(stake, a, b) {
  const m = new RaceMatch(stake);
  m.onState = () => broadcastRace(m);
  m.onTrack = () => sendRaceTrack(m);
  m.onEnd = (mm) => {
    if (mm.winner === -2) {
      // Draw (exact tie on timeout): each human gets their stake back.
      for (const p of mm.players) {
        if (!p.isBot) {
          store.addCoins(p.userId, mm.stake);
          const c = clients.get(p.userId);
          if (c) send(c.ws, { type: 'coins', coins: store.getCoins(p.userId) });
        }
      }
    } else {
      const w = mm.players[mm.winner];
      if (w && !w.isBot) {
        store.addCoins(w.userId, mm.pot);
        const c = clients.get(w.userId);
        if (c) send(c.ws, { type: 'coins', coins: store.getCoins(w.userId) });
      }
    }
    setTimeout(() => raceMatches.delete(mm.id), 30000);
    broadcastRace(mm);
    broadcastRaceLobby();
  };
  m.addPlayer(a.userId, a.name, !!a.isBot);
  m.addPlayer(b.userId, b.name, !!b.isBot);
  raceMatches.set(m.id, m);
  // Collect the entry from each human player.
  for (const p of [a, b]) {
    if (!p.isBot) store.addCoins(p.userId, -stake);
  }
  m.start();
  return m;
}

// Matchmaker: runs every second. Two humans in a queue race each other;
// a lone human who waited 5s gets the temporary bot.
setInterval(() => {
  for (const stake of RACE_STAKES) {
    const q = raceQueues.get(stake);
    if (!q || q.length === 0) continue;
    // Drop anyone who can no longer pay the entry (spent it elsewhere).
    for (let i = q.length - 1; i >= 0; i--) {
      if (store.getCoins(q[i].userId) < stake) {
        const c = clients.get(q[i].userId);
        if (c) { send(c.ws, { type: 'error', error: 'دلار کافی نداری' }); send(c.ws, { type: 'race_dequeued' }); }
        q.splice(i, 1);
      }
    }
    if (q.length === 0) continue;
    if (q.length >= 2) {
      const a = q.shift();
      const b = q.shift();
      startRaceMatch(stake, a, b);
      continue;
    }
    const only = q[0];
    if (Date.now() - only.joinedAt >= 5000) {
      q.shift();
      startRaceMatch(stake, only, { userId: RACE_BOT_USER_ID, name: RACE_BOT_NAME, isBot: true });
    }
  }
}, 1000);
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

app.get('/api/wheel/status', (req, res) => {
  const u = resolveUser(req);
  if (u.error) return res.status(401).json({ error: u.error });
  res.json({ ...wheel.status(u.userId), coins: store.getCoins(u.userId) });
});

app.post('/api/wheel/spin', (req, res) => {
  const u = resolveUser(req);
  if (u.error) return res.status(401).json({ error: u.error });
  if (store.isBanned(u.userId)) return res.status(403).json({ error: 'حساب شما مسدود شده است.' });
  res.json(wheel.spin(u.userId));
});

app.use((err, req, res, next) => {
  console.error('[http error]', err);
  res.status(500).json({ error: 'internal error' });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

// userId -> { ws, userId, name, tableId }
const clients = new Map();

function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function broadcastTable(table) {
  for (const c of clients.values()) {
    if (c.tableId === table.id) {
      send(c.ws, { type: 'table_state', table: table.stateFor(c.userId), coins: store.getCoins(c.userId) });
    }
  }
}

function broadcastLobby() {
  const msg = { type: 'lobby', tables: tables.map((t) => t.lobbyInfo()) };
  for (const c of clients.values()) send(c.ws, msg);
}

tables.forEach((t) => {
  t.onState = () => { broadcastTable(t); broadcastLobby(); };
  t._onStand = (userId, back) => {
    if (back > 0) store.addCoins(userId, back);
    const c = clients.get(userId);
    if (c) send(c.ws, { type: 'coins', coins: store.getCoins(userId) });
  };
});

// House bot on table 1 (temporary, owner's decision): one human can start
// a hand. It is labelled as a bot at the table.
const _houseBot = attachHouseBot(tables[0]);
if (_houseBot.ok) console.log('[casino] house bot seated at میز ۱ (temporary)');
else console.log('[casino] house bot NOT seated:', _houseBot.error);

function tableById(id) { return tables.find((t) => t.id === id); }

wss.on('connection', (ws) => {
  let me = null; // { userId, name }
  let guest = false;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    // ---- auth (first message) ----
    if (msg.type === 'auth') {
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
      clients.set(me.userId, { ws, userId: me.userId, name: me.name, tableId: null });
      // Fetch the player's Telegram photo (cached); the next table
      // broadcast will include it as a circular avatar.
      fetchAvatar(BOT_TOKEN, me.userId).then((url) => {
        if (!url) return;
        for (const t of tables) if (t.seatOf(me.userId) >= 0) broadcastTable(t);
        broadcastLobby();
      });
      return send(ws, {
        type: 'authed',
        userId: me.userId,
        name: me.name,
        guest,
        coins: store.getCoins(me.userId),
        isAdmin: !!me.isAdmin,
        banned: store.isBanned(me.userId),
      });
    }

    if (!me) return send(ws, { type: 'auth_error', error: 'اول احراز هویت کن.' });
    const client = clients.get(me.userId);
    if (!client) return;
    // Banned users can watch the lobby but cannot join, sit, top up or act.
    if (store.isBanned(me.userId) && ['join', 'sit', 'topup', 'action', 'penalty_join', 'penalty_choose', 'race_join', 'race_input'].includes(msg.type)) {
      return send(ws, { type: 'error', error: 'حساب شما مسدود شده است.' });
    }

    const table = msg.tableId ? tableById(msg.tableId) : (client.tableId ? tableById(client.tableId) : null);

    switch (msg.type) {
      case 'list_tables':
        return send(ws, { type: 'lobby', tables: tables.map((t) => t.lobbyInfo()) });
      case 'join': {
        if (!table) return send(ws, { type: 'error', error: 'میز پیدا نشد' });
        client.tableId = table.id;
        table.join();
        table.playerReconnected(me.userId);
        return send(ws, { type: 'table_state', table: table.stateFor(me.userId), coins: store.getCoins(me.userId) });
      }
      case 'leave_lobby': {
        client.tableId = null;
        return send(ws, { type: 'lobby', tables: tables.map((t) => t.lobbyInfo()) });
      }
      case 'sit': {
        if (!table) return send(ws, { type: 'error', error: 'اول وارد یک میز شو' });
        const buyin = Number(msg.buyin);
        const coins = store.getCoins(me.userId);
        const r = table.sit(me.userId, me.name, Number(msg.seat), buyin, coins);
        if (!r.ok) return send(ws, { type: 'error', error: r.error });
        store.addCoins(me.userId, -buyin);
        return send(ws, { type: 'coins', coins: store.getCoins(me.userId) });
      }
      case 'topup': {
        if (!table) return send(ws, { type: 'error', error: 'اول وارد یک میز شو' });
        const amount = Number(msg.amount);
        const coins = store.getCoins(me.userId);
        const r = table.topup(me.userId, amount, coins);
        if (!r.ok) return send(ws, { type: 'error', error: r.error });
        store.addCoins(me.userId, -amount);
        return send(ws, { type: 'coins', coins: store.getCoins(me.userId) });
      }
      case 'leave': {
        if (!table) return send(ws, { type: 'error', error: 'سر میز نیستی' });
        const r = table.leave(me.userId);
        if (r.ok && r.back > 0) store.addCoins(me.userId, r.back);
        client.tableId = null;
        return send(ws, { type: 'coins', coins: store.getCoins(me.userId) });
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
        if (store.getCoins(me.userId) < stake) return send(ws, { type: 'error', error: 'دلار کافی نداری' });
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
        return send(ws, { type: 'coins', coins: store.getCoins(me.userId) });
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
        if (store.getCoins(me.userId) < stake) return send(ws, { type: 'error', error: 'دلار کافی نداری' });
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
        return send(ws, { type: 'coins', coins: store.getCoins(me.userId) });
      }
      default:
        return;
    }
  });

  ws.on('close', () => {
    if (!me) return;
    clients.delete(me.userId);
    const client = { tableId: null };
    // Find the table the player was on and mark them disconnected.
    for (const t of tables) {
      if (t.seatOf(me.userId) >= 0) {
        t.playerDisconnected(me.userId);
        // If they were only spectating, nothing to return.
        break;
      }
    }
    // Leave a penalty queue, or forfeit a live penalty match.
    for (const q of penaltyQueues.values()) {
      const i = q.findIndex((e) => e.userId === me.userId);
      if (i >= 0) q.splice(i, 1);
    }
    const pm = penaltyClientMatch(me.userId);
    if (pm) pm.playerDisconnected(me.userId);
    broadcastPenaltyLobby();
    // Leave a race queue, or forfeit a live race.
    for (const q of raceQueues.values()) {
      const i = q.findIndex((e) => e.userId === me.userId);
      if (i >= 0) q.splice(i, 1);
    }
    const rm = raceClientMatch(me.userId);
    if (rm) rm.playerDisconnected(me.userId);
    broadcastRaceLobby();
    void client;
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[casino] listening on http://0.0.0.0:${PORT} (guest mode: ${ALLOW_GUEST ? 'ON — test only' : 'off'})`);
  console.log(`[casino] tables: ${tables.map((t) => t.name).join(', ')} — Holdem $0.01/$0.02, 6-max`);
  if (!BOT_TOKEN) console.log('[casino] WARNING: TELEGRAM_BOT_TOKEN is not set — Telegram login will fail until it is set in .env');
  // Telegram bot: answers /start with the welcome + Mini App button.
  // Long polling, no webhook needed; can never crash the casino.
  startBot();
});
