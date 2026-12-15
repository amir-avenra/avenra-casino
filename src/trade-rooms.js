// Private Trading Race rooms ("play with a friend"): a host creates a room
// for a stake and gets a short code; the friend opens the invite link (or
// types the code). Pure bookkeeping — no sockets, no money — so it is
// unit-tested. Money is only taken when the friend joins (the match start),
// never held by a room, so an abandoned room can never lock anyone's coins.
// Mirrors src/nardi-rooms.js, minus the doubling cube (trade has none).
const crypto = require('crypto');

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
const CODE_LEN = 6;
const ROOM_TTL_MS = 10 * 60 * 1000;
const MAX_FAILS = 6;            // wrong codes per guest ...
const FAIL_WINDOW_MS = 60 * 1000; // ... per minute

class TradeRooms {
  constructor(opts = {}) {
    this.ttl = opts.ttl || ROOM_TTL_MS;
    this.rand = opts.rand || ((n) => crypto.randomInt(0, n));
    this.rooms = new Map();   // code -> room
    this.byHost = new Map();  // hostId -> code
    this.fails = new Map();   // guestId -> { n, resetAt }
  }

  static normalize(code) {
    return String(code == null ? '' : code).toUpperCase().replace(/[^A-Z0-9]/g, '');
  }

  _newCode() {
    for (let tries = 0; tries < 50; tries++) {
      let c = '';
      for (let i = 0; i < CODE_LEN; i++) c += ALPHABET[this.rand(ALPHABET.length)];
      if (!this.rooms.has(c)) return c;
    }
    return null;
  }

  roomOf(hostId) { const c = this.byHost.get(hostId); return c ? this.rooms.get(c) || null : null; }

  create(hostId, hostName, stake, now = Date.now(), mode = 'binary') {
    if (this.roomOf(hostId)) return { ok: false, error: 'قبلاً یک اتاق باز داری' };
    const code = this._newCode();
    if (!code) return { ok: false, error: 'الان ساخت اتاق ممکن نیست؛ کمی بعد دوباره امتحان کن' };
    const room = { code, stake, mode: mode === 'normal' ? 'normal' : 'binary', hostId, hostName, createdAt: now, expiresAt: now + this.ttl };
    this.rooms.set(code, room); this.byHost.set(hostId, code);
    return { ok: true, room };
  }

  cancel(hostId) {
    const room = this.roomOf(hostId);
    if (!room) return null;
    this.remove(room.code);
    return room;
  }

  remove(code) {
    const room = this.rooms.get(code);
    if (!room) return;
    this.rooms.delete(code);
    if (this.byHost.get(room.hostId) === code) this.byHost.delete(room.hostId);
  }

  // Validate a guest's attempt to enter. Does NOT consume the room.
  open(rawCode, guestId, now = Date.now()) {
    const f = this.fails.get(guestId);
    if (f && f.resetAt > now && f.n >= MAX_FAILS) return { ok: false, error: 'تلاش‌های ناموفق زیاد بود؛ یک دقیقه صبر کن' };
    const code = TradeRooms.normalize(rawCode);
    const room = code.length === CODE_LEN ? this.rooms.get(code) : null;
    if (!room || room.expiresAt <= now) {
      const cur = f && f.resetAt > now ? f : { n: 0, resetAt: now + FAIL_WINDOW_MS };
      cur.n += 1; this.fails.set(guestId, cur);
      return { ok: false, error: room ? 'این اتاق منقضی شده؛ از دوستت لینک تازه بگیر' : 'اتاقی با این کد پیدا نشد (یا بسته شده)' };
    }
    if (room.hostId === guestId) return { ok: false, error: 'این اتاق خودته؛ لینکش را برای دوستت بفرست' };
    return { ok: true, room };
  }

  sweep(now = Date.now()) {
    const gone = [];
    for (const room of this.rooms.values()) if (room.expiresAt <= now) gone.push(room);
    for (const r of gone) this.remove(r.code);
    for (const [k, v] of this.fails) if (v.resetAt <= now) this.fails.delete(k);
    return gone;
  }
}

module.exports = { TradeRooms, ROOM_TTL_MS, CODE_LEN };
