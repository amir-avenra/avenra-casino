// Custom raises: minimum raise, pot cap, re-opening action, showdown cards.
const assert = require('node:assert');
const { Table } = require('../src/table');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

(async () => {
  const t = new Table('tr', 'میز تست', { startDelayMs: 30, turnSeconds: 30 });
  t.onState = () => {};
  t.sit('u1', 'یک', 0, 1000, 1000);
  t.sit('u2', 'دو', 1, 1000, 1000);
  await sleep(150);
  assert.notEqual(t.stage, 'idle', 'hand should have started');
  assert.equal(t.currentBet, 20, 'blinds set the bet to 20');
  const first = t.seats[t.turn].userId;
  const other = first === 'u1' ? 'u2' : 'u1';

  // (1) Minimum raise preflop is to 40 (20 + big blind).
  assert.equal(t.minRaiseTo(t.turn), 40, 'min raise preflop is 40');
  let r = t.action(first, 'raise', 30);
  assert.equal(r.ok, false, 'raise below the minimum is rejected');
  r = t.action(first, 'raise', 40);
  assert.equal(r.ok, true, 'raise to the minimum is accepted');
  assert.equal(t.currentBet, 40, 'bet is now 40');
  assert.equal(t.lastRaise, 20, 'last raise size is 20');

  // (2) Minimum re-raise is now 60; a bigger raise updates the size.
  assert.equal(t.minRaiseTo(t.turn), 60, 'min re-raise is 60');
  r = t.action(other, 'raise', 50);
  assert.equal(r.ok, false, 're-raise below the minimum is rejected');
  r = t.action(other, 'raise', 100);
  assert.equal(r.ok, true, 'raise to 100 accepted');
  assert.equal(t.currentBet, 100, 'bet is now 100');
  assert.equal(t.lastRaise, 60, 'last raise size is 60 (100-40)');
  assert.equal(t.minRaiseTo(t.turn), 160, 'min re-raise is now 160');

  // (3) Above the pot is rejected; exactly the pot is accepted.
  const maxTo = t.potRaiseTo(t.turn);
  r = t.action(first, 'raise', maxTo + 10);
  assert.equal(r.ok, false, 'raise above the pot is rejected');
  r = t.action(first, 'raise', maxTo);
  assert.equal(r.ok, true, 'raise to the pot is accepted');
  console.log('ok (1-3) custom raises: min raise, re-raise size, pot cap');

  // (4) A raise reopens action: the other player must act again.
  assert.equal(t.turn, t.seatOf(other), 'turn returns to the other player after a raise');

  // (5) Showdown winners carry their winning 5 cards.
  const t2 = new Table('ts', 'میز تست', { startDelayMs: 30, turnSeconds: 30 });
  t2.onState = () => {};
  t2.sit('a', 'آ', 0, 1000, 1000);
  t2.sit('b', 'ب', 1, 1000, 1000);
  await sleep(150);
  t2.seats[0].hole = [{ s: 's', r: 14 }, { s: 'h', r: 14 }, { s: 'd', r: 14 }, { s: 'c', r: 14 }, { s: 's', r: 2 }];
  t2.seats[1].hole = [{ s: 's', r: 13 }, { s: 'h', r: 13 }, { s: 'd', r: 12 }, { s: 'c', r: 12 }, { s: 'h', r: 2 }];
  t2.board = [{ s: 'd', r: 14 }, { s: 'd', r: 13 }, { s: 'c', r: 5 }, { s: 'h', r: 7 }, { s: 's', r: 9 }];
  t2.handContrib = [20, 20]; // equal contributions: one pot, one winner
  t2.showdown();
  assert.ok(t2.lastResult, 'lastResult exists');
  assert.equal(t2.lastResult.winners.length, 1, 'one winner');
  const w = t2.lastResult.winners[0];
  assert.equal(w.name, 'آ', 'aces win');
  assert.ok(w.handFa, 'hand name is set');
  assert.equal(w.hand.length, 5, 'winning hand has 5 cards');
  console.log('ok (4-5) raise reopens action; showdown winner carries 5 cards:', w.handFa);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
