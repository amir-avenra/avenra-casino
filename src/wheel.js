// Wheel of fortune — server-side, one free spin per user per day.
// Economy rule: no free-coin inflation. 10% chance to win a small prize
// (25 or 50 coins, 50/50), 90% chance of empty ("پوچ"). The result is
// decided here, on the server, never by the client. The day is counted
// in Asia/Tehran time. State is persisted to data/wheel.json.
const fs = require('fs');
const path = require('path');

function dayKey(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
}

function createWheel(store, dataDir) {
  const file = path.join(dataDir, 'wheel.json');
  let spins = {};
  try {
    spins = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    spins = {};
  }
  let saveTimer = null;
  function save() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try {
        fs.mkdirSync(dataDir, { recursive: true });
        fs.writeFileSync(file, JSON.stringify(spins, null, 2));
      } catch (e) {
        console.error('[wheel] save failed:', e.message);
      }
    }, 200);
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
    if (Math.random() < 0.10) prize = Math.random() < 0.5 ? 25 : 50;
    spins[userId] = { date: st.date, prize };
    save();
    if (prize > 0) store.addCoins(userId, prize);
    return { spun: true, alreadySpun: false, prize, coins: store.getCoins(userId), date: st.date };
  }

  return { status, spin, dayKey };
}

module.exports = { createWheel, dayKey };
