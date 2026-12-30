// Admin API (/api/admin/*). Every request re-verifies the caller's
// Telegram initData (X-Telegram-Init-Data header, same recipe as the
// exchange) AND checks the numeric Telegram id against
// TELEGRAM_ADMIN_IDS. The client is never trusted to claim admin.
//
// Actions (all by numeric Telegram id):
//   GET  /api/admin/user?tgId=704758220   — balance / ban status / seat
//   POST /api/admin/coins {tgId, amount}  — add (positive) or subtract
//   POST /api/admin/ban   {tgId, reason}  — ban; forces the user off tables
//   POST /api/admin/unban {tgId}          — unban
const express = require('express');
const { verifyInitData } = require('./telegram');
const { isAdminId } = require('./bot');

const MAX_ADMIN_DELTA = 1000000; // $10,000 per action — a typo guard

function tgIdToUserId(tgId) {
  return 'tg:' + String(tgId).replace(/^tg:/, '');
}

function validTgId(x) {
  return /^\d{5,20}$/.test(String(x || ''));
}

function createAdminRouter(store, tables, onUserBanned, onlineCount) {
  const router = express.Router();

  router.use((req, res, next) => {
    const initData = req.get('X-Telegram-Init-Data');
    const v = verifyInitData(initData, process.env.TELEGRAM_BOT_TOKEN);
    if (!v.ok) return res.status(401).json({ error: 'auth failed: ' + v.error });
    if (!isAdminId(v.user.id)) return res.status(403).json({ error: 'not admin' });
    req.admin = v.user;
    next();
  });

  // Dashboard stats for the admin panel.
  router.get('/stats', (req, res) => {
    res.json({
      totalUsers: store.totalUsers(),
      onlineNow: typeof onlineCount === 'function' ? onlineCount() : 0,
      coinsInCirculation: store.totalCoins(),
      bannedCount: store.bannedCount(),
    });
  });

  // Recent admin actions (newest first, max 50).
  router.get('/log', (req, res) => {
    res.json({ entries: store.getAdminLog().slice(0, 50) });
  });

  router.get('/user', (req, res) => {
    const tgId = req.query.tgId;
    if (!validTgId(tgId)) return res.status(400).json({ error: 'tgId باید آیدی عددی تلگرام باشد' });
    const userId = tgIdToUserId(tgId);
    const seated = [];
    tables.forEach((t) => {
      const s = t.seatOf(userId);
      if (s >= 0) seated.push({ tableId: t.id, table: t.name, seat: s, stack: t.seats[s].stack });
    });
    res.json({
      tgId: String(tgId),
      userId,
      coins: store.getCoins(userId),
      banned: store.isBanned(userId),
      ban: store.banInfo(userId),
      seated,
    });
  });

  router.post('/coins', (req, res) => {
    const { tgId, amount } = req.body || {};
    if (!validTgId(tgId)) return res.status(400).json({ error: 'tgId باید آیدی عددی تلگرام باشد' });
    const amt = Number(amount);
    if (!Number.isInteger(amt) || amt === 0 || Math.abs(amt) > MAX_ADMIN_DELTA) {
      return res.status(400).json({ error: 'مبلغ باید عدد صحیح غیر صفر و حداکثر ' + (MAX_ADMIN_DELTA / 100) + ' دلار باشد' });
    }
    const userId = tgIdToUserId(tgId);
    const now = store.addCoins(userId, amt);
    if (now === null) return res.status(400).json({ error: 'موجودی کاربر نمی‌تواند منفی شود' });
    store.logAdmin({ admin: String(req.admin.id), action: amt > 0 ? 'add_coins' : 'subtract_coins', tgId: String(tgId), amount: amt, resultCoins: now });
    res.json({ tgId: String(tgId), userId, coins: now });
  });

  router.post('/ban', (req, res) => {
    const { tgId, reason } = req.body || {};
    if (!validTgId(tgId)) return res.status(400).json({ error: 'tgId باید آیدی عددی تلگرام باشد' });
    const userId = tgIdToUserId(tgId);
    store.ban(userId, String(reason || '').slice(0, 200));
    if (onUserBanned) onUserBanned(userId);
    store.logAdmin({ admin: String(req.admin.id), action: 'ban', tgId: String(tgId), reason: String(reason || '').slice(0, 200) });
    res.json({ tgId: String(tgId), userId, banned: true });
  });

  router.post('/unban', (req, res) => {
    const { tgId } = req.body || {};
    if (!validTgId(tgId)) return res.status(400).json({ error: 'tgId باید آیدی عددی تلگرام باشد' });
    const userId = tgIdToUserId(tgId);
    store.unban(userId);
    store.logAdmin({ admin: String(req.admin.id), action: 'unban', tgId: String(tgId) });
    res.json({ tgId: String(tgId), userId, banned: false });
  });

  return router;
}

module.exports = { createAdminRouter, tgIdToUserId, validTgId };
