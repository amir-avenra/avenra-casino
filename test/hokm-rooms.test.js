const assert = require('assert');
const { HokmRooms, CODE_LEN } = require('../src/hokm-rooms');

const R = new HokmRooms();
const c = R.create(1, 'Host', 25, 1000);
assert.ok(c.ok && c.room.code.length === CODE_LEN && c.room.stake === 25);
assert.ok(!R.create(1, 'Host', 25).ok, 'one room per user');
assert.strictEqual(R.roomOf(1).code, c.room.code);
assert.ok(/^[A-HJ-NP-Z2-9]{6}$/.test(c.room.code), 'no confusing characters');

// guests: lowercase / spaced codes work, seats go 0, 2, 1, 3
const code = c.room.code.toLowerCase().replace(/(..)(..)(..)/, '$1 $2-$3');
for (const [uid, seat] of [[2, 2], [3, 1], [4, 3]]) {
  const o = R.open(code, uid, 2000);
  assert.ok(o.ok, 'open ' + uid);
  const j = R.join(o.room, uid, 'G' + uid, 2000);
  assert.strictEqual(j.seat, seat);
}
assert.ok(!R.open(c.room.code, 5, 2000).ok, 'full room');
assert.ok(!R.open(c.room.code, 2, 2000).ok, 'already inside');
assert.strictEqual(R.roomOf(4).members.length, 4);

// leaving: the host role moves on, the seat frees up and is reused
let l = R.leave(1);
assert.ok(!l.removed && l.newHost === 2 && R.roomOf(1) === null);
const o5 = R.open(c.room.code, 5, 2000); assert.ok(o5.ok);
assert.strictEqual(R.join(o5.room, 5, 'G5', 2000).seat, 0, 'freed seat is reused');
// last one out closes the room
R.leave(2); R.leave(3); R.leave(4);
l = R.leave(5);
assert.ok(l.removed);
assert.strictEqual(R.rooms.size, 0);
assert.ok(!R.open(c.room.code, 9).ok);

// expiry, refresh on join
const R2 = new HokmRooms({ ttl: 1000 });
const r = R2.create(10, 'H', 0, 0).room;
R2.join(r, 11, 'G', 800);                       // refreshes to 1800
assert.strictEqual(R2.sweep(1500).length, 0);
const gone = R2.sweep(2000);
assert.strictEqual(gone.length, 1);
assert.strictEqual(R2.roomOf(10), null);
assert.strictEqual(R2.roomOf(11), null);

// wrong-code rate limit: 6 per minute per guest
const R3 = new HokmRooms();
for (let i = 0; i < 6; i++) assert.ok(!R3.open('ZZZZZZ', 7, 100).ok);
assert.match(R3.open('ZZZZZZ', 7, 200).error, /ناموفق/);
assert.ok(R3.open('ZZZZZZ', 7, 100 + 61000).error.includes('پیدا نشد'), 'window resets');
console.log('hokm-rooms.test.js: all tests passed');
