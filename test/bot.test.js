// House bot: sits at table 1, acts on its own turn, rebuys when low.
const assert = require('node:assert');
process.env.BOT_ACT_DELAY_MS = '50'; // fast bot for tests
const { Table } = require('../src/table');
const { attachHouseBot, rebuyHouseBot, decideBotAction, BOT_USER_ID } = require('../src/bot-player');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

(async () => {
  // (1) attach: bot sits at seat 0 with 200 cents ($2).
  const t = new Table('t1', 'میز ۱', { startDelayMs: 30, turnSeconds: 30 });
  t.onState = () => {};
  const r = attachHouseBot(t);
  assert.equal(r.ok, true);
  assert.equal(t.seats[0].userId, BOT_USER_ID);
  assert.equal(t.seats[0].isBot, true);
  assert.equal(t.seats[0].stack, 200);
  console.log('ok (1) house bot attached at seat 0, stack 200');

  // (2) decideBotAction never returns an invalid action and never folds
  // a monster when facing a bet — on every street (flop 3 / turn 4 /
  // river 5 board cards). Regression: evalBestPLO assumes a full 5-card
  // board and crashed the server mid-hand on the flop.
  const t2 = new Table('tx', 'میز تست', { startDelayMs: 30, turnSeconds: 30 });
  t2.onState = () => {};
  attachHouseBot(t2);
  t2.sit('u1', 'انسان', 1, 100, 200);
  await sleep(150);
  assert.notEqual(t2.stage, 'idle', 'hand should have started');
  const bi = t2.seatOf(BOT_USER_ID);
  t2.seats[bi].hole = [
    { s: 's', r: 14 }, { s: 'h', r: 14 }, { s: 'd', r: 14 }, { s: 'c', r: 14 }, { s: 's', r: 2 },
  ];
  t2.currentBet = 100;
  t2.seats[bi].bet = 20;
  // Flop, weak board: only validity (a pair of aces may fold sometimes).
  t2.stage = 'flop';
  t2.board = [{ s: 's', r: 5 }, { s: 'h', r: 7 }, { s: 'd', r: 9 }];
  for (let k = 0; k < 20; k++) {
    const a = decideBotAction(t2, bi);
    assert.ok(['fold', 'call', 'pot'].includes(a), 'valid action: ' + a);
  }
  // Flop / turn / river, monster board (four aces): never folds.
  const monsterBoards = [
    ['flop', [{ s: 'h', r: 14 }, { s: 'd', r: 14 }, { s: 's', r: 9 }]],
    ['turn', [{ s: 'h', r: 14 }, { s: 'd', r: 14 }, { s: 's', r: 9 }, { s: 'c', r: 5 }]],
    ['river', [{ s: 'h', r: 14 }, { s: 'd', r: 14 }, { s: 's', r: 9 }, { s: 'c', r: 5 }, { s: 'd', r: 2 }]],
  ];
  for (const [stage, board] of monsterBoards) {
    t2.stage = stage;
    t2.board = board;
    const strong = [];
    for (let k = 0; k < 30; k++) strong.push(decideBotAction(t2, bi));
    assert.ok(strong.every((a) => ['call', 'pot'].includes(a)),
      `monster never folds on ${stage}, got: ` + strong.join(','));
  }
  console.log('ok (2) decideBotAction: valid actions, monster never folds (flop/turn/river)');

  // (3) rebuy: a broke bot is topped back up to 200.
  t2.seats[bi].stack = 30; // below the 40-cent rebuy threshold
  rebuyHouseBot(t2);
  assert.equal(t2.seats[bi].stack, 200);
  console.log('ok (3) broke bot rebuys to 200');

  // (4) integration: one human + bot plays a hand; the bot acts on its own.
  const t3 = new Table('t3', 'میز ۱', { startDelayMs: 30, turnSeconds: 30 });
  t3.onState = () => {};
  attachHouseBot(t3);
  t3.sit('u1', 'انسان', 1, 100, 200);
  let botActed = false;
  let ended = false;
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    const b = t3.seats[t3.seatOf(BOT_USER_ID)];
    if (b && (b.acted || b.folded || b.bet > 0)) botActed = true;
    if (t3.stage === 'showdown' || (t3.stage === 'idle' && t3.handNo >= 1)) { ended = true; break; }
    if (t3.turn >= 0 && t3.seats[t3.turn] && t3.seats[t3.turn].userId === 'u1'
        && t3.stage !== 'idle' && t3.stage !== 'showdown') {
      t3.action('u1', 'call');
    }
    await sleep(150);
  }
  assert.ok(botActed, 'bot should have acted on its turn');
  assert.ok(ended, 'hand should have finished');
  console.log('ok (4) one human + bot finished a hand, bot acted');
  // (5) playerReconnected: a disconnected mid-hand player comes back
  // online on rejoin, and every other player sees it in the table state.
  const t4 = new Table('t4', 'میز تست', { startDelayMs: 30, turnSeconds: 30 });
  t4.onState = () => {};
  t4.sit('u1', 'انسان', 0, 100, 200);
  t4.sit('u2', 'انسان۲', 1, 100, 200);
  await sleep(150); // hand starts
  assert.notEqual(t4.stage, 'idle', 'hand should have started');
  t4.playerDisconnected('u1');
  assert.equal(t4.stateFor('u2').seats[0].disconnected, true);
  t4.playerReconnected('u1');
  assert.equal(t4.stateFor('u2').seats[0].disconnected, false);
  console.log('ok (5) disconnected player comes back online on rejoin');
  console.log('bot.test.js: all 5 tests passed');
  process.exit(0);
})().catch((err) => { console.error('bot.test.js FAILED:', err); process.exit(1); });
