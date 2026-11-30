// Broke player: when a stack falls below the big blind the player is
// flagged (seat.broke) and gets a short grace to top up; a top-up
// clears the flag and restarts the game, and a player who never tops
// up is stood up from the table (chips returned).
const assert = require('node:assert');
const { Table, BB } = require('../src/table');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

(async () => {
  // (1) A broke player is flagged and gets a top-up timer.
  const t = new Table('tb', 'میز تست', { startDelayMs: 30, turnSeconds: 30, brokeTimeoutMs: 80 });
  t.onState = () => {};
  t.sit('u1', 'یک', 0, 200, 200);
  t.sit('u2', 'دو', 1, 200, 200);
  t.seats[0].stack = 0; // u1 lost everything
  t.checkBroke();
  assert.equal(t.seats[0].broke, true, 'broke player is flagged');
  assert.ok(t._brokeTimers['u1'], 'broke timer started');
  assert.equal(t.seats[1].broke, false, 'player with chips is not broke');
  assert.equal(t.stateFor('u1').seats[0].broke, true, 'stateFor exposes broke');

  // (2) A top-up clears the flag and restarts the game.
  const r = t.topup('u1', 10, 200);
  assert.equal(r.ok, true, 'top-up accepted, got ' + JSON.stringify(r));
  assert.equal(t.seats[0].stack, 10, 'stack is now 10');
  assert.equal(t.seats[0].broke, false, 'broke flag cleared by top-up');
  assert.equal(t._brokeTimers['u1'], undefined, 'broke timer cleared by top-up');
  await sleep(150);
  assert.notEqual(t.stage, 'idle', 'game restarted after the top-up, stage is ' + t.stage);

  // (3) A broke player who never tops up is stood up (chips returned).
  const t2 = new Table('tb2', 'میز تست', { startDelayMs: 30, turnSeconds: 30, brokeTimeoutMs: 80 });
  let stoodUp = null;
  t2.onState = () => {};
  t2._onStand = (userId, back) => { stoodUp = { userId, back }; };
  t2.sit('u1', 'یک', 0, 200, 200);
  t2.sit('u2', 'دو', 1, 200, 200);
  t2.seats[0].stack = 1; // below the big blind (2)
  t2.checkBroke();
  assert.equal(t2.seats[0].broke, true, 'u1 broke on t2');
  await sleep(200);
  assert.equal(t2.seats[0], null, 'broke player stood up after the grace period');
  assert.deepEqual(stoodUp, { userId: 'u1', back: 1 }, 'their 1 cent is returned, got ' + JSON.stringify(stoodUp));

  // (4) The house bot is never flagged broke (it rebuys itself).
  const t3 = new Table('tb3', 'میز تست', { startDelayMs: 30, turnSeconds: 30, brokeTimeoutMs: 80 });
  t3.onState = () => {};
  t3.sit('house-bot', 'ربات', 0, 200, 200);
  t3.sit('u2', 'دو', 1, 200, 200);
  t3.seats[0].stack = 0;
  t3.checkBroke();
  assert.equal(t3.seats[0].broke, undefined, 'house bot is not flagged broke');
  assert.equal(t3._brokeTimers['house-bot'], undefined, 'no broke timer for the bot');

  console.log('ok broke: flag + top-up restart + stand-up after grace + bot exempt');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
