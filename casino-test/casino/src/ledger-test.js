// Casino -> unified-ledger TEST client (MOCK ONLY, wired copy only).
//
// Enabled ONLY with CASINO_LEDGER_TEST=1. Default off: server.js keeps the
// exact current play-coin path (src/store.js) and this module never calls
// the test service. When enabled, penalty stake holds, settlement/refund
// and the displayed balance go through the unified-ledger test service
// (casino_test/service.py, 127.0.0.1 only, no auth — never expose it).
//
// Ledger user ids are integers. Telegram ids map naturally (tg:123 -> 123);
// guest/test ids map deterministically by hash (test-only mapping).
'use strict';
const crypto = require('crypto');

const enabled = process.env.CASINO_LEDGER_TEST === '1';
const BASE = process.env.CASINO_LEDGER_TEST_URL || 'http://127.0.0.1:8791';
const cache = new Map(); // casino userId -> { coins, at } last known balance
let cacheGen = 0; // bumped on every money move; stale fetches never re-cache
const CACHE_MS = 250; // state broadcasts are frequent; money moves clear it

function ledgerUserId(userId) {
  const m = /^tg:(\d+)$/.exec(String(userId));
  if (m) return Number(m[1]);
  const h = crypto.createHash('sha256').update(String(userId)).digest('hex');
  return parseInt(h.slice(0, 11), 16) + 1; // 44-bit positive int, test only
}

async function call(method, path, body) {
  if (!enabled) throw new Error('ledger_test_disabled');
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `http_${res.status}`);
  return data;
}

module.exports = {
  enabled,
  ledgerUserId,
  betId: (matchId, userId) => `penalty:${matchId}:${userId}`,
  betIdFor: (game, matchId, userId, suffix) =>
    `${game}:${matchId}:${userId}` + (suffix ? `:${suffix}` : ''),
  cachedCoins: (userId) => (cache.get(userId) || {}).coins || 0,
  async balanceCents(userId, fresh) {
    const hit = cache.get(userId);
    if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return hit.coins;
    const gen = cacheGen;
    const r = await call('GET', `/balance?user_id=${ledgerUserId(userId)}`);
    if (gen === cacheGen) cache.set(userId, { coins: r.balance_cents, at: Date.now() });
    return r.balance_cents;
  },
  holdBet: async (userId, stakeCents, betId) => {
    const r = await call('POST', '/bet/hold', { user_id: ledgerUserId(userId), stake_cents: stakeCents, bet_id: betId });
    cacheGen++; cache.delete(userId);
    return r;
  },
  settleBet: async (betId, payoutCents) => {
    const r = await call('POST', '/bet/settle', { bet_id: betId, payout_cents: payoutCents });
    cacheGen++; cache.clear();
    return r;
  },
  refundBet: async (betId) => {
    const r = await call('POST', '/bet/refund', { bet_id: betId });
    cacheGen++; cache.clear();
    return r;
  },
  creditPrize: async (userId, amountCents, prizeId) => {
    const r = await call('POST', '/prize/credit', { user_id: ledgerUserId(userId), amount_cents: amountCents, prize_id: prizeId });
    cacheGen++; cache.delete(userId);
    return r;
  },
  refundHeld: async () => call('POST', '/bet/refund-held', {}),
  stops: async () => (await call('GET', '/stops')).stops,
  walletStatus: async (userId) => call('POST', '/wallet/status', { user_id: ledgerUserId(userId) }),
  setWallet: async (userId, wallet) => call('POST', '/wallet/set', { user_id: ledgerUserId(userId), wallet_address: wallet }),
  confirmWallet: async (userId) => call('POST', '/wallet/confirm', { user_id: ledgerUserId(userId) }),
  cancelWallet: async (userId) => call('POST', '/wallet/cancel', { user_id: ledgerUserId(userId) }),
  createDeposit: async (userId, amountNano, reqId) => call('POST', '/deposit/create', { user_id: ledgerUserId(userId), amount_nano: amountNano, client_request_id: reqId }),
  price: async () => call('GET', '/price'),
  history: async (userId, filter, cursor, limit) => call('POST', '/history', { user_id: ledgerUserId(userId), filter, cursor, limit }),
  requestWithdrawal: async (userId, amountNano, reqId) => { const r = await call('POST', '/withdrawal/request-nano', { user_id: ledgerUserId(userId), amount_nano: amountNano, client_request_id: reqId }); cacheGen++; cache.delete(userId); return r; },
};
