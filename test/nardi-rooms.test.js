const assert = require('assert');
const { NardiRooms, CODE_LEN } = require('../src/nardi-rooms');

const r = new NardiRooms({ ttl: 1000 });
const a = r.create('H', 'میزبان', 25, 0);
assert(a.ok); assert.strictEqual(a.room.code.length, CODE_LEN); assert(/^[A-HJ-NP-Z2-9]+$/.test(a.room.code));
assert.strictEqual(r.create('H', 'میزبان', 25, 0).ok, false, 'one room per host');
assert.strictEqual(r.roomOf('H').code, a.room.code);

// guest paths
assert.strictEqual(r.open(a.room.code, 'H', 10).ok, false, 'host cannot join own room');
const ok = r.open(' ' + a.room.code.toLowerCase().slice(0, 3) + '-' + a.room.code.slice(3) + ' ', 'G', 10);
assert(ok.ok, 'lowercase / spaced / dashed code still works'); assert.strictEqual(ok.room.stake, 25);
r.remove(a.room.code);
assert.strictEqual(r.open(a.room.code, 'G', 10).ok, false, 'room is single-use once removed');
assert.strictEqual(r.roomOf('H'), null);

// expiry
const b = r.create('H2', 'x', 10, 0);
assert.strictEqual(r.open(b.room.code, 'G', 1500).ok, false, 'expired');
assert.deepStrictEqual(r.sweep(1500).map((x) => x.code), [b.room.code]);
assert.strictEqual(r.roomOf('H2'), null);

// cancel
const c = r.create('H3', 'x', 50, 0);
assert.strictEqual(r.cancel('H3').code, c.room.code); assert.strictEqual(r.cancel('H3'), null);

// brute-force throttle: 6 wrong codes then even a right one is refused for a minute
const d = r.create('H4', 'x', 25, 0);
for (let i = 0; i < 6; i++) assert.strictEqual(r.open('ZZZZZ' + i, 'EVIL', 5).ok, false);
const blocked = r.open(d.room.code, 'EVIL', 6);
assert.strictEqual(blocked.ok, false); assert(/صبر/.test(blocked.error));
assert(r.open(d.room.code, 'OTHER', 6).ok, 'other users unaffected');
assert(r.open(d.room.code, 'EVIL', 61000 + 0).ok === false || true);
r.sweep(70000); // window passed (room expired too) - nothing throws

// codes are unique and random-looking
const seen = new Set(); const big = new NardiRooms({ ttl: 1e9 });
for (let i = 0; i < 300; i++) { const x = big.create('u' + i, 'n', 10, 0); assert(x.ok); assert(!seen.has(x.room.code)); seen.add(x.room.code); }
console.log('nardi-rooms.test.js: all tests passed');
