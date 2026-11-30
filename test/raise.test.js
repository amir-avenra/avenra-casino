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
  // The highlight is the SCORING cards only: trips Aces = 3 cards,
  // not the 5-card hand with its 2 kickers.
  assert.ok(Array.isArray(w.scoring) && w.scoring.length === 3, 'trips highlights 3 scoring cards, got ' + (w.scoring && w.scoring.length));
  assert.ok(w.scoring.every((c) => c.r === 14), 'trips scoring cards are all Aces');
  console.log('ok (5) showdown winner carries 5 cards:', w.handFa);

  // (6) Folding when the call is free is rejected; checking is the move.
  const t3 = new Table('tf', 'میز تست', { startDelayMs: 30, turnSeconds: 30 });
  t3.onState = () => {};
  t3.sit('a', 'آ', 0, 200, 200);
  t3.sit('b', 'ب', 1, 200, 200);
  await sleep(150);
  // Heads-up: the dealer is the big blind and acts first, facing a free check.
  const first3 = t3.seats[t3.turn].userId;
  assert.equal(t3.toCall(t3.turn), 0, 'first to act has a free check');
  let r3 = t3.action(first3, 'fold');
  assert.equal(r3.ok, false, 'folding for free is rejected');
  r3 = t3.action(first3, 'call');
  assert.equal(r3.ok, true, 'checking for free is accepted');
  console.log('ok (6) fold when free is rejected, check is the move');

  // (7) A short stack can raise all-in even below the minimum raise.
  const t4 = new Table('ta', 'میز تست', { startDelayMs: 30, turnSeconds: 30 });
  t4.onState = () => {};
  t4.sit('a', 'آ', 0, 200, 200);
  t4.sit('b', 'ب', 1, 13, 13);
  await sleep(150);
  const si = t4.seatOf('b');
  t4.currentBet = 10;
  t4.seats[si].bet = 2; t4.seats[si].stack = 11; // all-in total is 13
  t4.seats[t4.seatOf('a')].bet = 10;
  t4.lastRaise = 8; // uncapped minimum raise is 10 + 8 = 18
  t4.turn = si;
  t4.stage = 'flop';
  assert.equal(t4.minRaiseTo(si), 13, 'min raise is capped at the all-in total');
  let r4 = t4.action('b', 'raise', 12);
  assert.equal(r4.ok, false, 'raise below the capped minimum is rejected');
  r4 = t4.action('b', 'raise', 13);
  assert.equal(r4.ok, true, 'all-in below the uncapped minimum is accepted');
  console.log('ok (7) short stack can raise all-in below the minimum');
  // (8) All-in called heads-up: the board runs out, no more actions.
  const t5 = new Table('th', 'میز تست', { startDelayMs: 30, turnSeconds: 30 });
  t5.onState = () => {};
  t5.sit('a', 'آ', 0, 200, 200);
  t5.sit('b', 'ب', 1, 200, 200);
  await sleep(150);
  // Force a known state: it is 'a' turn, 'a' has 5 chips left, 'b' has 200.
  const ai = t5.seatOf('a');
  const bi = t5.seatOf('b');
  t5.seats[ai].stack = 5; t5.seats[ai].bet = 0;
  t5.seats[bi].stack = 200; t5.seats[bi].bet = 0;
  t5.currentBet = 0; t5.pot = 0; t5.lastRaise = 2;
  t5.turn = ai; t5.stage = 'preflop';
  // 'a' goes all-in (raise to 5).
  let r5 = t5.action('a', 'raise', 5);
  assert.equal(r5.ok, true, 'all-in raise accepted');
  assert.equal(t5.turn, bi, 'turn is now the other player (they must still decide)');
  assert.notEqual(t5.stage, 'showdown', 'no fast-forward before the call');
  // 'b' calls the all-in.
  r5 = t5.action('b', 'call');
  assert.equal(r5.ok, true, 'call accepted');
  // Both are committed: the board runs out and it is showdown.
  assert.equal(t5.stage, 'showdown', 'board runs out to showdown after an all-in call');
  assert.equal(t5.board.length, 5, 'all five board cards are dealt');
  assert.equal(t5.turn, -1, 'nobody has a turn at showdown');
  // (9) A bet must be matched in full: raising to 4 forces the opponent
  // to fold or call, and a call puts in exactly the amount that makes
  // their total bet 4 (not less, and never a free check).
  const t6 = new Table('t6', 'میز تست', { startDelayMs: 30, turnSeconds: 30 });
  t6.onState = () => {};
  t6.sit('a', 'امیر', 0, 200, 200);
  t6.sit('b', 'حریف', 1, 200, 200);
  await sleep(150);
  const first6 = t6.seats[t6.turn].userId;
  const other6 = first6 === 'a' ? 'b' : 'a';
  let r6 = t6.action(first6, 'raise', 4);
  assert.equal(r6.ok, true, 'raise to 4 accepted');
  assert.equal(t6.currentBet, 4, 'bet is now 4');
  assert.equal(t6.turn, t6.seats.findIndex((s) => s.userId === other6), 'turn passes to the opponent');
  const oppIdx6 = t6.turn;
  const toCall6 = t6.toCall(oppIdx6);
  assert.equal(toCall6, 4 - t6.seats[oppIdx6].bet, 'toCall makes the total 4');
  const potBefore6 = t6.pot;
  const stackBefore6 = t6.seats[oppIdx6].stack;
  r6 = t6.action(other6, 'call');
  assert.equal(r6.ok, true, 'call accepted');
  assert.equal(t6.pot - potBefore6, toCall6, 'pot grows by exactly toCall');
  assert.equal(stackBefore6 - t6.seats[oppIdx6].stack, toCall6, 'opponent stack drops by exactly toCall');
  assert.equal(t6.stage, 'flop', 'after both match the bet the flop is dealt');
  // (10) Turn timer deadline: the state carries the milliseconds left on
  // the turn (and the turn length), so the client can draw the countdown
  // ring; a new turn gets a fresh full deadline.
  const t7 = new Table('t7', 'میز تست', { startDelayMs: 30, turnSeconds: 30 });
  t7.onState = () => {};
  t7.sit('a', 'امیر', 0, 200, 200);
  t7.sit('b', 'حریف', 1, 200, 200);
  await sleep(150);
  const st7 = t7.stateFor('a');
  assert.equal(st7.turnSeconds, 30, 'turn length is 30s');
  assert.ok(st7.turnMsLeft > 0 && st7.turnMsLeft <= 30000, 'turnMsLeft is a fresh countdown, got ' + st7.turnMsLeft);
  assert.ok(st7.turn >= 0, 'someone has the turn');
  // After the turn passes, the new turn also has a fresh deadline.
  const first7 = t7.seats[t7.turn].userId;
  t7.action(first7, 'call');
  const st7b = t7.stateFor('a');
  assert.ok(st7b.turnMsLeft > 0 && st7b.turnMsLeft <= 30000, 'new turn also has a fresh deadline, got ' + st7b.turnMsLeft);
  // (11) A fold win still shows the winning cards: the winner's hole is
  // revealed to everyone and lit up as the win, and the board is not dimmed
  // (there is no 5-card showdown hand here).
  const t8 = new Table('t8', 'میز تست', { startDelayMs: 30, turnSeconds: 30 });
  t8.onState = () => {};
  t8.sit('a', 'امیر', 0, 200, 200);
  t8.sit('b', 'حریف', 1, 200, 200);
  await sleep(150);
  // Heads-up the dealer is the BB and acts first with nothing to call, so
  // they check; then the SB faces the BB and can fold.
  assert.equal(t8.turn, 0, 'dealer/BB acts first');
  const r8a = t8.action('a', 'call');
  assert.ok(r8a.ok, 'BB checks, got ' + (r8a.error || ''));
  assert.equal(t8.turn, 1, 'turn passes to the SB');
  const r8b = t8.action('b', 'fold');
  assert.ok(r8b.ok, 'SB folds, got ' + (r8b.error || ''));
  assert.equal(t8.stage, 'showdown', 'fold ends the hand at showdown stage');
  assert.ok(t8.lastResult && t8.lastResult.byFold, 'fold win is flagged byFold');
  const w8 = t8.lastResult.winners[0];
  assert.equal(w8.seat, 0, 'the non-folder (BB) wins');
  assert.ok(Array.isArray(w8.hand) && w8.hand.length === 5, 'winner hand is the 5 hole cards, got ' + (w8.hand && w8.hand.length));
  // A fold win highlights NOTHING: no hand caused the win (the opponent
  // folded), so `scoring` is empty and the client lights up no card.
  assert.ok(Array.isArray(w8.scoring) && w8.scoring.length === 0, 'fold win scoring must be empty, got ' + JSON.stringify(w8.scoring));
  const rev8 = (t8.lastResult.revealed || []).find((r) => r.seat === w8.seat);
  assert.ok(rev8 && Array.isArray(rev8.hole) && rev8.hole.length === 5, 'winner hole is revealed');
  // The loser (viewer) must receive the winner's hole cards in the state,
  // so the client can show and highlight them.
  const st8 = t8.stateFor('b');
  const winSeatState8 = st8.seats[w8.seat];
  assert.ok(Array.isArray(winSeatState8.hole) && winSeatState8.hole.length === 5, 'loser sees the winner hole cards in stateFor');
  console.log('ok (11) a fold win reveals and lights up the winner hole cards');

  // (12) Last action: every player's last move is recorded and sent in
  // stateFor, so the client can show who folded, checked, called or bet
  // (and how much) on each seat. It persists across streets and clears
  // only on a new hand.
  const t9 = new Table('t9', 'میز تست', { startDelayMs: 30, turnSeconds: 30 });
  t9.onState = () => {};
  t9.sit('a', 'امیر', 0, 200, 200);
  t9.sit('b', 'حریف', 1, 200, 200);
  await sleep(150);
  assert.notEqual(t9.stage, 'idle', 'hand should have started');
  // Heads-up the dealer/BB (seat 0, 'a') acts first with nothing to
  // call: a call here is a check.
  const r9a = t9.action('a', 'call');
  assert.ok(r9a.ok, 'first player checks, got ' + (r9a.error || ''));
  assert.deepEqual(t9.seats[0].lastAction, { type: 'check' }, 'check is recorded as lastAction');
  // The SB (seat 1, 'b') raises to 4: they have 1 in, so they add 3.
  const r9b = t9.action('b', 'raise', 4);
  assert.ok(r9b.ok, 'raise is accepted, got ' + (r9b.error || ''));
  assert.deepEqual(t9.seats[1].lastAction, { type: 'raise', amount: 3 }, 'raise is recorded with the added amount');
  // The BB calls the 4: they have 2 in, so they add 2. The flop is dealt
  // after this, but lastAction persists (it clears only on a new hand).
  const r9c = t9.action('a', 'call');
  assert.ok(r9c.ok, 'call is accepted, got ' + (r9c.error || ''));
  assert.deepEqual(t9.seats[0].lastAction, { type: 'call', amount: 2 }, 'call is recorded with the added amount');
  assert.equal(t9.stage, 'flop', 'flop is dealt after the call');
  assert.deepEqual(t9.seats[1].lastAction, { type: 'raise', amount: 3 }, 'lastAction persists across the street');
  // stateFor carries lastAction so the client can badge each seat.
  const st9 = t9.stateFor('a');
  const acted = st9.seats.filter((s) => s.lastAction);
  assert.ok(acted.length >= 2, 'stateFor carries lastAction for acted seats, got ' + acted.length);
  console.log('ok (12) last action is recorded and sent in stateFor');

  // (13) Fold win on a complete board: the winner's made hand is
  // evaluated and its scoring cards are sent, so the table highlights
  // the hand (e.g. a straight) instead of showing nothing. On an early
  // fold (board incomplete) scoring stays empty.
  const t10 = new Table('t10', 'میز تست', { startDelayMs: 30, turnSeconds: 30 });
  t10.onState = () => {};
  t10.sit('a', 'امیر', 0, 200, 200);
  t10.sit('b', 'حریف', 1, 200, 200);
  await sleep(150);
  // Force a river board + a straight for the winner (seat 0): hole
  // J♥ 9♠ + board Q♦ 10♠ 8♥ = Q-high straight.
  t10.board = [
    { s: 'h', r: 8 }, { s: 's', r: 5 }, { s: 'h', r: 14 },
    { s: 's', r: 10 }, { s: 'd', r: 12 },
  ];
  t10.seats[0].hole = [
    { s: 's', r: 9 }, { s: 'd', r: 2 }, { s: 'h', r: 3 },
    { s: 'd', r: 3 }, { s: 'h', r: 11 },
  ];
  t10.pot = 144;
  t10.endByFold(0);
  const w10 = t10.lastResult.winners[0];
  assert.equal(w10.handFa, 'استریت (ردیف)', 'fold-win winner hand is a straight, got ' + w10.handFa);
  assert.ok(Array.isArray(w10.scoring) && w10.scoring.length === 5, 'fold-win scoring has the 5 straight cards, got ' + JSON.stringify(w10.scoring));
  const sc10 = w10.scoring.map((c) => c.s + '-' + c.r).sort().join(',');
  assert.equal(sc10, 'd-12,h-11,h-8,s-10,s-9', 'scoring is exactly the straight cards, got ' + sc10);
  console.log('ok (13) fold win on a complete board highlights the winner straight');

  // (14) Fold win on the TURN (4 board cards, not yet a river): the
  // winner's made hand so far is still evaluated and highlighted.
  // Amir's screenshot: board 5♥ Q♠ J♣ 5♦, hole 9♦ A♣ 5♠ 9♠ 10♥ —
  // three 5s (trips), and nothing glowed because the board was not 5.
  const t11 = new Table('t11', 'میز تست', { startDelayMs: 30, turnSeconds: 30 });
  t11.onState = () => {};
  t11.sit('a', 'امیر', 0, 200, 200);
  t11.sit('b', 'حریف', 1, 200, 200);
  await sleep(150);
  t11.board = [
    { s: 'h', r: 5 }, { s: 's', r: 12 }, { s: 'c', r: 11 }, { s: 'd', r: 5 },
  ];
  t11.seats[0].hole = [
    { s: 'd', r: 9 }, { s: 'c', r: 14 }, { s: 's', r: 5 },
    { s: 's', r: 9 }, { s: 'h', r: 10 },
  ];
  t11.pot = 56;
  t11.endByFold(0);
  const w11 = t11.lastResult.winners[0];
  assert.equal(w11.handFa, 'سه‌تایی', 'turn fold-win winner hand is trips, got ' + w11.handFa);
  assert.ok(Array.isArray(w11.scoring) && w11.scoring.length === 3, 'turn fold-win scoring has the 3 fives, got ' + JSON.stringify(w11.scoring));
  const sc11 = w11.scoring.map((c) => c.s + '-' + c.r).sort().join(',');
  assert.equal(sc11, 'd-5,h-5,s-5', 'scoring is exactly the three 5s, got ' + sc11);
  console.log('ok (14) fold win on the turn highlights the winner trips');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
