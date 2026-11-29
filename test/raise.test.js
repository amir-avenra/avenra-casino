// Custom raises (cents): minimum raise, no-limit up to the stack,
// re-opening action, showdown cards.
const assert = require('node:assert');
const { Table } = require('../src/table');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

(async () => {
  const t = new Table('tr', 'میز تست', { startDelayMs: 30, turnSeconds: 30 });
  t.onState = () => {};
  t.sit('u1', 'یک', 0, 200, 200);
  t.sit('u2', 'دو', 1, 200, 200);
  await sleep(150);
  assert.notEqual(t.stage, 'idle', 'hand should have started');
  assert.equal(t.currentBet, 2, 'blinds set the bet to 2 cents');
  const first = t.seats[t.turn].userId;
  const other = first === 'u1' ? 'u2' : 'u1';

  // (1) Minimum raise preflop is to 4 cents (2 + big blind).
  assert.equal(t.minRaiseTo(t.turn), 4, 'min raise preflop is 4');
  let r = t.action(first, 'raise', 3);
  assert.equal(r.ok, false, 'raise below the minimum is rejected');
  r = t.action(first, 'raise', 4);
  assert.equal(r.ok, true, 'raise to the minimum is accepted');
  assert.equal(t.currentBet, 4, 'bet is now 4');
  assert.equal(t.lastRaise, 2, 'last raise size is 2');

  // (2) Minimum re-raise is now 6; a bigger raise updates the size.
  assert.equal(t.minRaiseTo(t.turn), 6, 'min re-raise is 6');
  r = t.action(other, 'raise', 5);
  assert.equal(r.ok, false, 're-raise below the minimum is rejected');
  r = t.action(other, 'raise', 10);
  assert.equal(r.ok, true, 'raise to 10 accepted');
  assert.equal(t.currentBet, 10, 'bet is now 10');
  assert.equal(t.lastRaise, 6, 'last raise size is 6 (10-4)');
  assert.equal(t.minRaiseTo(t.turn), 16, 'min re-raise is now 16');

  // (3) No-limit: a raise above the pot is allowed up to the stack.
  const pr = t.potRaiseTo(t.turn);
  assert.ok(pr < 50, 'pot max is below 50, got ' + pr);
  r = t.action(first, 'raise', 50);
  assert.equal(r.ok, true, 'raise above the pot is accepted (no-limit)');
  assert.equal(t.currentBet, 50, 'bet is now 50');
  assert.equal(t.lastRaise, 40, 'last raise size is 40 (50-10)');
  assert.equal(t.minRaiseTo(t.turn), 90, 'min re-raise is now 90');

  // (4) Above the stack is rejected; all-in is accepted and reopens action.
  r = t.action(other, 'raise', 201);
  assert.equal(r.ok, false, 'raise above the stack is rejected');
  r = t.action(other, 'raise', 200);
  assert.equal(r.ok, true, 'raise to the whole stack (all-in) is accepted');
  assert.equal(t.turn, t.seatOf(first), 'turn returns to the first player after a raise');
  console.log('ok (1-4) custom raises: min raise, re-raise size, no-limit up to the stack, all-in');

  // (5) Showdown winners carry their winning 5 cards.
  const t2 = new Table('ts', 'میز تست', { startDelayMs: 30, turnSeconds: 30 });
  t2.onState = () => {};
  t2.sit('a', 'آ', 0, 200, 200);
  t2.sit('b', 'ب', 1, 200, 200);
  await sleep(150);
  t2.seats[0].hole = [{ s: 's', r: 14 }, { s: 'h', r: 14 }, { s: 'd', r: 14 }, { s: 'c', r: 14 }, { s: 's', r: 2 }];
  t2.seats[1].hole = [{ s: 's', r: 13 }, { s: 'h', r: 13 }, { s: 'd', r: 12 }, { s: 'c', r: 12 }, { s: 'h', r: 2 }];
  t2.board = [{ s: 'd', r: 14 }, { s: 'd', r: 13 }, { s: 'c', r: 5 }, { s: 'h', r: 7 }, { s: 's', r: 9 }];
  t2.handContrib = [2, 2]; // equal contributions: one pot, one winner
  t2.showdown();
  assert.ok(t2.lastResult, 'lastResult exists');
  assert.equal(t2.lastResult.winners.length, 1, 'one winner');
  const w = t2.lastResult.winners[0];
  assert.equal(w.name, 'آ', 'aces win');
  assert.ok(w.handFa, 'hand name is set');
  assert.equal(w.hand.length, 5, 'winning hand has 5 cards');
  console.log('ok (5) showdown winner carries 5 cards:', w.handFa);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
