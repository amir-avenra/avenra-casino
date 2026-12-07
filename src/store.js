// Server-side coin balances. Every player starts with 200 cents ($2.00).
// The unit everywhere is CENTS (integers): $2.00 = 200, $0.10 = 10.
// Persisted as JSON files under data/. Balances are server-authoritative:
// the browser never decides its own coin total for server-run games.
//
// Durability (v6):
//  - every write is ATOMIC (temp file + rename), so a crash/power loss can
//    never leave a half-written balances.json;
//  - the previous good copy is kept as <file>.bak and used for recovery;
//  - a file that exists but cannot be parsed (and has no usable backup)
//    makes the server REFUSE TO START instead of silently resetting every
//    player to the starting balance (the old behaviour);
//  - flush() writes synchronously and is called on SIGINT/SIGTERM/exit.
const fs = require('fs');
const path = require('path');

const START_COINS = 200;
const FEED_MAX = 20;

function readJsonSafe(file, fallback, label) {
  const tryRead = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
  if (!fs.existsSync(file) && !fs.existsSync(file + '.bak')) return fallback; // first run
  try { return tryRead(file); } catch (e1) {
    try {
      const v = tryRead(file + '.bak');
      console.error(`[store] ${label}: main file unreadable (${e1.message}); recovered from backup`);
      return v;
    } catch {
      const quarantine = `${file}.corrupt-${Date.now()}`;
      try { fs.renameSync(file, quarantine); } catch { /* best effort */ }
      throw new Error(`[store] ${label} is corrupt and no valid backup exists (moved to ${quarantine}). Refusing to start so balances are not reset.`);
    }
  }
}

function writeAtomic(file, data) {
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak'); } catch { /* backup is best effort */ }
  fs.renameSync(tmp, file);
}

function createStore(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const files = {
    balances: path.join(dataDir, 'balances.json'),
    banned: path.join(dataDir, 'banned.json'),
    log: path.join(dataDir, 'admin-log.json'),
    stats: path.join(dataDir, 'stats.json'),
  };
  let balances = readJsonSafe(files.balances, {}, 'balances.json');
  let banned = readJsonSafe(files.banned, {}, 'banned.json');
  let adminLog = readJsonSafe(files.log, [], 'admin-log.json');
  const statsFile = readJsonSafe(files.stats, { users: {}, feed: [] }, 'stats.json');
  const userStats = statsFile.users || {};
  let feed = Array.isArray(statsFile.feed) ? statsFile.feed : [];

  let dirty = false;
  let saveTimer = null;
  function flush() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    if (!dirty) return;
    try {
      writeAtomic(files.balances, JSON.stringify(balances));
      writeAtomic(files.banned, JSON.stringify(banned));
      writeAtomic(files.log, JSON.stringify(adminLog));
      writeAtomic(files.stats, JSON.stringify({ users: userStats, feed }));
      dirty = false;
    } catch (e) {
      console.error('[store] save failed:', e.message);
    }
  }
  function save() {
    dirty = true;
    if (saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null; flush(); }, 200);
    if (saveTimer.unref) saveTimer.unref();
  }

  function statsOf(userId) {
    if (!userStats[userId]) userStats[userId] = { played: 0, wins: 0, losses: 0, draws: 0, best: 0, net: 0, negatives: 0 };
    if (userStats[userId].negatives == null) userStats[userId].negatives = 0;
    return userStats[userId];
  }

  return {
    flush,
    getCoins(userId) {
      if (balances[userId] == null) {
        balances[userId] = START_COINS;
        save();
      }
      return balances[userId];
    },
    // delta must be a safe integer (cents); returns the new balance, or
    // null when the change is invalid or would make the balance negative.
    addCoins(userId, delta) {
      if (!Number.isSafeInteger(delta)) return null;
      const now = this.getCoins(userId) + delta;
      if (now < 0 || !Number.isSafeInteger(now)) return null;
      balances[userId] = now;
      save();
      return now;
    },
    isBanned(userId) { return !!banned[userId]; },
    banInfo(userId) { return banned[userId] || null; },
    ban(userId, reason) {
      banned[userId] = { reason: String(reason || '').slice(0, 200), at: new Date().toISOString() };
      save();
    },
    unban(userId) { delete banned[userId]; save(); },
    totalUsers() { return Object.keys(balances).length; },
    totalCoins() { return Object.values(balances).reduce((a, b) => a + b, 0); },
    bannedCount() { return Object.keys(banned).length; },
    logAdmin(entry) {
      adminLog.unshift({ at: new Date().toISOString(), ...entry });
      if (adminLog.length > 200) adminLog.length = 200;
      save();
    },
    getAdminLog() { return adminLog; },

    // ---- player stats + public results feed (real data only) ----
    // result: 'win' | 'loss' | 'draw'; net = coins gained (+) or lost (-).
    recordMatch(userId, result, net) {
      const s = statsOf(userId);
      s.played++;
      if (result === 'win') s.wins++; else if (result === 'loss') s.losses++; else s.draws++;
      if (Number.isFinite(net)) { s.net += net; if (result === 'win' && net > s.best) s.best = net; }
      save();
    },
    getStats(userId) { return { ...statsOf(userId) }; },
    // A negative point (e.g. leaving a Hokm match mid-game): it does NOT
    // count as a played game — it only subtracts from the level (see
    // shell-lvl.js: -50 XP each). It only ever hurts the player's own level,
    // so there is nothing to gain by spamming it.
    recordNegative(userId) {
      const s = statsOf(userId);
      s.negatives = (s.negatives || 0) + 1;
      save();
    },
    // A public line in the "recent wins" feed. Only the first name is shown.
    // vsBot is stored too — the client appends "(ربات)" when the win was
    // against the house bot (settleMatch and the poker hook pass it, but
    // it used to be dropped here, so the label never showed).
    pushFeed(entry) {
      feed.unshift({ at: Date.now(), game: String(entry.game).slice(0, 20), name: String(entry.name || '').slice(0, 24), stake: entry.stake | 0, payout: entry.payout | 0, vsBot: !!entry.vsBot });
      if (feed.length > FEED_MAX) feed.length = FEED_MAX;
      save();
    },
    getFeed() { return feed.slice(0, 10); },
  };
}

module.exports = { createStore, START_COINS, readJsonSafe, writeAtomic };
