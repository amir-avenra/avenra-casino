// Wheel of fortune — server-side, one free spin per user per day.
// Economy rule: no free-coin inflation. 10% chance to win a small prize
// (3 or 5 cents, 50/50), 90% chance of empty ("پوچ"). The result is
// decided here, on the server, never by the client. The day is counted
// in Asia/Tehran time. State is persisted to data/wheel.json.
const fs = require('fs');
const path = require('path');
const { readJsonSafe, writeAtomic } = require('./store');

function dayKey(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
}

function createWheel(store, dataDir, opts = {}) {
  // opts.manualCredit (ledger test mode): spin() decides/records the prize
  // but does NOT credit play coins; the caller credits the ledger instead.
  const file = path.join(dataDir, 'wheel.json');
  fs.mkdirSync(dataDir, { recursive: true });
  // Atomic + backup like the balances (a corrupt file used to silently
  // reset everyone's "already spun today" flag).
  let spins = readJsonSafe(file, {}, 'wheel.json');
  let saveTimer = null, dirty = false;
  function flush() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    if (!dirty) return;
    try { writeAtomic(file, JSON.stringify(spins)); dirty = false; } catch (e) { console.error('[wheel] save failed:', e.message); }
  }
  function save() {
    dirty = true;
    if (saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null; flush(); }, 200);
    if (saveTimer.unref) saveTimer.unref();
  }

  function status(userId) {
    const today = dayKey();
    const rec = spins[userId];
    if (rec && rec.date === today) return { spun: true, prize: rec.prize, date: today };
    return { spun: false, prize: 0, date: today };
  }

  function spin(userId) {
    const st = status(userId);
    if (st.spun) {
      return { ...st, alreadySpun: true, coins: store.getCoins(userId) };
    }
    let prize = 0;
    if (Math.random() < 0.10) prize = Math.random() < 0.5 ? 3 : 5;
    spins[userId] = { date: st.date, prize };
    save();
    if (prize > 0 && !opts.manualCredit) store.addCoins(userId, prize);
    return { spun: true, alreadySpun: false, prize, coins: store.getCoins(userId), date: st.date };
  }

  return { status, spin, dayKey, flush };
}

module.exports = { createWheel, dayKey };
