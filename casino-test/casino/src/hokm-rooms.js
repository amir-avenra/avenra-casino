// Private Hokm rooms ("play with friends"): a host creates a room and gets a
// short code; up to 3 friends join by link or code. Seats: the host sits at
// 0, the first friend at 2 (the host's partner), then 1 and 3. Pure
// bookkeeping — no sockets, no money — so it is unit-tested. Coins are only
// taken when the match starts (never held by a room), so an abandoned room
// can never lock anyone's coins.
const crypto = require('crypto');

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
const CODE_LEN = 6;
const ROOM_TTL_MS = 10 * 60 * 1000;
const MAX_FAILS = 6;               // wrong codes per guest ...
const FAIL_WINDOW_MS = 60 * 1000;  // ... per minute
const SEAT_ORDER = [0, 2, 1, 3];

class HokmRooms {
  constructor(opts = {}) {
    this.ttl = opts.ttl || ROOM_TTL_MS;
    this.rand = opts.rand || ((n) => crypto.randomInt(0, n));
    this.rooms = new Map();    // code -> room
    this.byUser = new Map();   // userId -> code
    this.fails = new Map();    // guestId -> { n, resetAt }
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

  roomOf(userId) { const c = this.byUser.get(userId); return c ? this.rooms.get(c) || null : null; }

  // stake 0 = free (the host may start with bots); stake > 0 needs 4 humans.
  create(hostId, hostName, stake, now = Date.now()) {
    if (this.roomOf(hostId)) return { ok: false, error: 'قبلاً در یک اتاق هستی' };
    const code = this._newCode();
    if (!code) return { ok: false, error: 'الان ساخت اتاق ممکن نیست؛ کمی بعد دوباره امتحان کن' };
    const room = {
      code, stake, hostId, createdAt: now, expiresAt: now + this.ttl,
      members: [{ userId: hostId, name: hostName, seat: 0 }],
    };
    this.rooms.set(code, room); this.byUser.set(hostId, code);
    return { ok: true, room };
  }

  // Validate a guest's attempt to enter. Does NOT seat them.
  open(rawCode, guestId, now = Date.now()) {
    const f = this.fails.get(guestId);
    if (f && f.resetAt > now && f.n >= MAX_FAILS) return { ok: false, error: 'تلاش‌های ناموفق زیاد بود؛ یک دقیقه صبر کن' };
    const code = HokmRooms.normalize(rawCode);
    const room = code.length === CODE_LEN ? this.rooms.get(code) : null;
    if (!room || room.expiresAt <= now) {
      const cur = f && f.resetAt > now ? f : { n: 0, resetAt: now + FAIL_WINDOW_MS };
      cur.n += 1; this.fails.set(guestId, cur);
      return { ok: false, error: room ? 'این اتاق منقضی شده؛ از دوستت لینک تازه بگیر' : 'اتاقی با این کد پیدا نشد (یا بسته شده)' };
    }
    if (room.members.some((m) => m.userId === guestId)) return { ok: false, error: 'قبلاً در این اتاق هستی' };
    if (room.members.length >= 4) return { ok: false, error: 'این اتاق پر است' };
    return { ok: true, room };
  }

  // Seat a guest (call after open()). Joining refreshes the expiry.
  join(room, userId, name, now = Date.now()) {
    if (room.members.length >= 4) return { ok: false, error: 'این اتاق پر است' };
    const taken = new Set(room.members.map((m) => m.seat));
    const seat = SEAT_ORDER.find((s) => !taken.has(s));
    room.members.push({ userId, name, seat });
    room.expiresAt = now + this.ttl;
    this.byUser.set(userId, room.code);
    return { ok: true, seat };
  }

  // A member leaves. The host role passes to the longest-seated friend; the
  // room closes when the last person leaves. Returns { room, removed, newHost }.
  leave(userId) {
    const room = this.roomOf(userId);
    if (!room) return null;
    room.members = room.members.filter((m) => m.userId !== userId);
    this.byUser.delete(userId);
    if (!room.members.length) { this.rooms.delete(room.code); return { room, removed: true, newHost: null }; }
    let newHost = null;
    if (room.hostId === userId) { room.hostId = room.members[0].userId; newHost = room.hostId; }
    return { room, removed: false, newHost };
  }

  // Close a room (match started, expired, cancelled).
  remove(code) {
    const room = this.rooms.get(code);
    if (!room) return null;
    this.rooms.delete(code);
    for (const m of room.members) if (this.byUser.get(m.userId) === code) this.byUser.delete(m.userId);
    return room;
  }

  sweep(now = Date.now()) {
    const gone = [];
    for (const room of this.rooms.values()) if (room.expiresAt <= now) gone.push(room);
    const out = gone.map((r) => this.remove(r.code));
    for (const [k, v] of this.fails) if (v.resetAt <= now) this.fails.delete(k);
    return out;
  }
}

module.exports = { HokmRooms, ROOM_TTL_MS, CODE_LEN, SEAT_ORDER };
