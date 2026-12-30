// Race winner determination regressions (Amir: finished before the bot
// but the bot was declared winner). First finisher must win the pot.
'use strict';
const { RaceMatch, TRACK_POINTS, TRACK_N } = require('../casino/src/race');

let checks = 0;
function assert(cond, label) {
  checks++;
  if (!cond) { console.error('FAIL', label); process.exit(1); }
  console.log('ok -', label);
}

function setup(progressA, progressB) {
  const m = new RaceMatch(10);
  m.addPlayer('human', 'Amir', false);
  m.addPlayer('race-bot', 'ربات', true);
  m.start();
  clearTimeout(m._countdownTimer);
  m.phase = 'racing';
  m.startedAt = Date.now() - 60000;
  m.players.forEach((p, i) => {
    const prog = i === 0 ? progressA : progressB;
    const idx = ((prog % TRACK_N) + TRACK_N) % TRACK_N;
    p.car.x = TRACK_POINTS[idx].x;
    p.car.y = TRACK_POINTS[idx].y;
    p.car.speed = 0;
    p.car.progress = prog;
    p.car.lap = Math.floor(prog / TRACK_N);
    p.car.lastIdx = idx;
    p.car._prevIdx = idx;
    p.input = { gas: false, brake: false, steer: 0, nitro: false };
  });
  // Keep cars apart so collision push cannot move them.
  m.players[1].car.x += 200;
  return m;
}
const FINISH = TRACK_N * 3;

// 1) Human crosses first (progress reaches finish), bot behind: human wins now.
{
  const m = setup(FINISH - 1, FINISH - 40);
  // Simulate human moving one point forward across the line.
  m.players[0].car._prevIdx = m.players[0].car.lastIdx - 1;
  m.tick();
  assert(m.phase === 'finished', 'human first cross: match finishes immediately');
  assert(m.winner === 0, 'human first cross: human (idx0) wins, not bot');
  assert(m.pot === 20, 'pot is 2x stake = 20');
}

// 2) Bot crosses first: bot wins.
{
  const m = setup(FINISH - 40, FINISH - 1);
  m.players[1].car._prevIdx = m.players[1].car.lastIdx - 1;
  m.tick();
  assert(m.phase === 'finished' && m.winner === 1, 'bot first cross: bot wins');
}

// 3) Timeout must never override a finisher (old defect: finisher stops,
//    loser keeps accumulating progress past them, timeout picks loser).
{
  const m = setup(FINISH, FINISH + 50);
  m.players[0].finished = true;
  m.players[0].finishMs = 90000;
  m.onTimeout();
  assert(m.winner === 0, 'timeout: earlier finisher beats higher progress');
}

// 4) Same-tick double cross: further past the line wins, tie is a draw.
{
  const m = setup(FINISH + 2, FINISH + 5);
  m.players.forEach((p) => { p.finished = true; p.finishMs = 90000; });
  // Drive the both-finished branch through tick with cars stationary.
  m.players.forEach((p) => { p.car._prevIdx = p.car.lastIdx; });
  m.tick();
  assert(m.winner === 1, 'same tick: more progress past line wins (no player-0 default)');
}
{
  const m = setup(FINISH + 3, FINISH + 3);
  m.players.forEach((p) => { p.finished = true; p.finishMs = 90000; p.car._prevIdx = p.car.lastIdx; });
  m.tick();
  assert(m.winner === -2, 'same tick exact tie: draw, pot refunded');
}

console.log(`RACE FINISH: ${checks} checks passed`);
