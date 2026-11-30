// Penalty shootout rules: simultaneous choice, same zone = save,
// 5 rounds, sudden death on a tie, early finish when the trailing
// player cannot catch up, winner takes the pot.
const assert = require('assert');
const { PenaltyMatch, PENALTY_STAKES, PENALTY_BOT_USER_ID } = require('../src/penalty');

function fastMatch(stake) {
  const m = new PenaltyMatch(stake || 25, { chooseMs: 50, botChooseMs: 0, resolveMs: 0 });
  m.onState = () => {};
  return m;
}

function playKick(m, shotZone, diveZone) {
  // Force both choices, then resolve immediately (bypasses the timer).
  m.choices[m.kicker] = shotZone;
  m.choices[m.keeperIdx()] = diveZone;
  m.resolveKick();
  // afterKick runs on the resolve timer (0ms here); wait a tick.
  return new Promise((r) => setTimeout(r, 5));
}

async function run() {
  // 1. Stakes are the agreed entries.
  assert.deepStrictEqual(PENALTY_STAKES, [10, 25, 50]);

  // 2. A full match completes and the winner takes the pot.
  {
    const m = fastMatch(25);
    let winner = -1;
    m.onEnd = (mm) => { winner = mm.winner; };
    m.addPlayer('u1', 'Amir');
    m.addPlayer(PENALTY_BOT_USER_ID, '🤖 ربات', true);
    m.start();
    // Human shoots zone 0, bot dives randomly; human keeps zone 0.
    // Play until the match finishes (max 30 kicks incl. sudden death).
    for (let i = 0; i < 30 && m.phase !== 'finished'; i++) {
      if (m.phase === 'choosing') m.choose('u1', 0);
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.strictEqual(m.phase, 'finished', 'match should finish');
    assert.ok(winner === 0 || winner === 1, 'a winner is decided');
    assert.strictEqual(m.pot, 50, 'pot is 2 x stake');
  }

  // 3. Same zone = save, different zone = goal.
  {
    const m = fastMatch(10);
    m.addPlayer('a', 'A');
    m.addPlayer('b', 'B');
    m.start();
    // A shoots, B keeps. A picks 0, B dives 0 -> save.
    await playKick(m, 0, 0);
    assert.strictEqual(m.players[0].goals, 0, 'same zone: no goal');
    assert.strictEqual(m.players[1].saves, 1, 'same zone: keeper saves');
    // B shoots, A keeps. B picks 2, A dives 5 -> goal.
    await playKick(m, 2, 5);
    assert.strictEqual(m.players[1].goals, 1, 'different zone: goal');
    assert.strictEqual(m.players[0].saves, 0, 'different zone: no save');
  }

  // 4. Early finish: 3-0 after 3 rounds each cannot be caught.
  {
    const m = fastMatch(10);
    m.addPlayer('a', 'A');
    m.addPlayer('b', 'B');
    m.start();
    // A scores all 3, B scores none. After round 3 (6 kicks) A leads
    // 3-0 with B having 2 kicks left: decided.
    for (let r = 0; r < 3; r++) {
      await playKick(m, 0, 1); // A shoots 0, B dives 1 -> A goal
      await playKick(m, 0, 0); // B shoots 0, A dives 0 -> B saved
    }
    assert.strictEqual(m.phase, 'finished', 'early finish at 3-0');
    assert.strictEqual(m.winner, 0, 'A wins early');
  }

  // 5. A tie after 5 rounds goes to sudden death, not a draw.
  {
    const m = fastMatch(10);
    m.addPlayer('a', 'A');
    m.addPlayer('b', 'B');
    m.start();
    // Both score exactly 2 in 5 rounds (alternate goals/saves).
    const seq = [
      [0, 1], [0, 1], // round 1: A goal, B goal
      [0, 0], [0, 0], // round 2: both saved
      [0, 1], [0, 1], // round 3: A goal, B goal
      [0, 0], [0, 0], // round 4: both saved
      [0, 0], [0, 0], // round 5: both saved
    ];
    for (const [s, d] of seq) await playKick(m, s, d);
    assert.strictEqual(m.suddenDeath, true, 'tie -> sudden death');
    assert.strictEqual(m.phase, 'choosing', 'sudden death keeps playing');
    // Sudden death round: A scores, B is saved -> A wins.
    await playKick(m, 0, 1);
    await playKick(m, 0, 0);
    assert.strictEqual(m.phase, 'finished', 'sudden death decides');
    assert.strictEqual(m.winner, 0, 'A wins sudden death');
  }

  // 6. A timeout picks a random zone for the player who did not choose.
  {
    const m = fastMatch(10);
    m.addPlayer('a', 'A');
    m.addPlayer('b', 'B');
    m.start();
    // Nobody chooses: the 50ms timer fires and resolves with random zones.
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(m.lastKick, 'timeout resolves the kick');
    assert.ok(m.lastKick.shotZone >= 0 && m.lastKick.shotZone <= 5, 'shot zone is a valid zone');
    assert.ok(m.lastKick.diveZone >= 0 && m.lastKick.diveZone <= 5, 'dive zone is a valid zone');
  }

  // 7. Choices are hidden from the opponent until the kick resolves.
  {
    const m = fastMatch(10);
    m.addPlayer('a', 'A');
    m.addPlayer('b', 'B');
    m.start();
    m.choose('a', 2);
    const forB = m.stateFor('b');
    assert.strictEqual(forB.myChoice, null, 'B has not chosen');
    assert.deepStrictEqual(forB.chosen, [true, false], 'B only sees that A chose, not the zone');
    assert.strictEqual(forB.lastKick, null, 'no result before resolution');
  }

  // 8. Leaving mid-match forfeits the pot to the opponent.
  {
    const m = fastMatch(10);
    let winner = -1;
    m.onEnd = (mm) => { winner = mm.winner; };
    m.addPlayer('a', 'A');
    m.addPlayer('b', 'B');
    m.start();
    const r = m.forfeit('a');
    assert.strictEqual(r.ok, true);
    assert.strictEqual(m.phase, 'finished');
    assert.strictEqual(winner, 1, 'opponent wins by forfeit');
  }

  console.log('ok penalty: stakes, full match, save/goal, early finish, sudden death, timeout random, hidden choices, forfeit');
}

run().catch((e) => { console.error(e); process.exit(1); });
