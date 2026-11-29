// Server-side coin balances. Every player starts with 200 cents ($2.00).
// The unit everywhere is CENTS (integers): $2.00 = 200, $0.10 = 10.
// Persisted to data/balances.json (Postgres, like the exchange, is the
// later step — see README-fa.md). Balances are server-authoritative:
// the browser never decides its own coin total for poker.
const fs = require('fs');
const path = require('path');

const START_COINS = 200;

function createStore(dataDir) {
  const file = path.join(dataDir, 'balances.json');
  const banFile = path.join(dataDir, 'banned.json');
  let balances = {};
  try {
    balances = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    balances = {};
  }
  let banned = {};
  try {
    banned = JSON.parse(fs.readFileSync(banFile, 'utf8'));
  } catch {
    banned = {};
  }
  const logFile = path.join(dataDir, 'admin-log.json');
  let adminLog = [];
  try {
    adminLog = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  } catch {
    adminLog = [];
  }
  let saveTimer = null;
  function save() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try {
        fs.mkdirSync(dataDir, { recursive: true });
        fs.writeFileSync(file, JSON.stringify(balances, null, 2));
        fs.writeFileSync(banFile, JSON.stringify(banned, null, 2));
        fs.writeFileSync(logFile, JSON.stringify(adminLog, null, 2));
      } catch (e) {
        console.error('[store] save failed:', e.message);
      }
    }, 200);
  }
  return {
    getCoins(userId) {
      if (balances[userId] == null) {
        balances[userId] = START_COINS;
        save();
      }
      return balances[userId];
    },
    addCoins(userId, delta) {
      const now = this.getCoins(userId) + delta;
      if (now < 0) return null;
      balances[userId] = now;
      save();
      return now;
    },
    isBanned(userId) {
      return !!banned[userId];
    },
    banInfo(userId) {
      return banned[userId] || null;
    },
    ban(userId, reason) {
      banned[userId] = { reason: reason || '', at: new Date().toISOString() };
      save();
    },
    unban(userId) {
      delete banned[userId];
      save();
    },
    totalUsers() {
      return Object.keys(balances).length;
    },
    totalCoins() {
      return Object.values(balances).reduce((a, b) => a + b, 0);
    },
    bannedCount() {
      return Object.keys(banned).length;
    },
    logAdmin(entry) {
      adminLog.unshift({ at: new Date().toISOString(), ...entry });
      if (adminLog.length > 200) adminLog.length = 200;
      save();
    },
    getAdminLog() {
      return adminLog;
    },
  };
}

module.exports = { createStore, START_COINS };
