// Car race rules: 1v1, server-authoritative physics, 3 laps to win,
// progress along the centreline (forward only), off-track is slow,
// the wall clamps and cuts speed, winner takes the pot, timeout goes
// to the most progress, a forfeit gives the win to the opponent.
const assert = require('assert');
const {
  RaceMatch, RACE_STAKES, RACE_LAPS, RACE_BOT_USER_ID,
  TRACK_POINTS, TRACK_HALF, trackData, nearestIndex,
} = require('../src/race');

// A match in the racing phase with manual ticks (no real timers).
function racingMatch(stake, opts) {
  const m = new RaceMatch(stake || 25, opts || {});
  m.onState = () => {};
  m.onTrack = () => {};
  m.addPlayer('u1', 'Amir');
  m.addPlayer(RACE_BOT_USER_ID, '🤖 ربات', true);
  m.start();
  clearTimeout(m._countdownTimer);
  m.phase = 'racing';
  m.startedAt = Date.now();
  return m;
}

async function run() {
  // 1. Stakes are the agreed entries; 3 laps to win.
  assert.deepStrictEqual(RACE_STAKES, [10, 25, 50]);
  assert.strictEqual(RACE_LAPS, 3);

  // 2. Track: a closed loop of 240 points with a narrow bridge.
  assert.strictEqual(TRACK_POINTS.length, 240);
  const p0 = TRACK_POINTS[0], pN = TRACK_POINTS[TRACK_POINTS.length - 1];
  assert.ok(Math.hypot(p0.x - pN.x, p0.y - pN.y) < 60, 'loop should close');
  assert.ok(TRACK_HALF.some((h) => h === 45), 'narrow bridge should exist');
  assert.ok(TRACK_HALF.every((h) => h === 45 || h === 70), 'half-widths are 45 or 70');
  const td = trackData();
  assert.strictEqual(td.points.length, 240);
  assert.strictEqual(td.laps, 3);
  assert.strictEqual(td.bounds.w, 2000);

  // 3. Physics: gas accelerates, brake decelerates, steer turns the car.
  {
    const m = racingMatch(25);
    const me = m.players[0];
    me.input = { gas: true, brake: false, steer: 0 };
    const a0 = me.car.angle;
    for (let t = 0; t < 40; t++) m.tick();
    assert.ok(me.car.speed > 100, 'gas should accelerate, got ' + me.car.speed);
    assert.ok(Math.abs(me.car.angle - a0) < 0.01, 'no steer should not turn');
    me.input = { gas: true, brake: false, steer: 1 };
    const a1 = me.car.angle;
    for (let t = 0; t < 40; t++) m.tick();
    assert.ok(me.car.angle - a1 > 0.5, 'steer right should turn, got ' + (me.car.angle - a1));
    const s1 = me.car.speed;
    me.input = { gas: false, brake: true, steer: 0 };
    for (let t = 0; t < 20; t++) m.tick();
    assert.ok(me.car.speed < s1, 'brake should slow the car');
    m.clearTimers();
  }

  // 3b. Steering is SCREEN-RELATIVE for humans: LEFT always moves the
  // car toward the left side of the screen, whichever way it faces.
  // (Plain car-relative steering sent a southbound car to the
  // screen-right on LEFT, which felt backwards.)
  {
    const m = racingMatch(25);
    const me = m.players[0];
    // Heading south (down-screen), LEFT must turn toward west.
    me.car.angle = Math.PI / 2; me.car.speed = 200;
    me.input = { gas: true, brake: false, steer: -1 };
    const a0 = me.car.angle;
    for (let t = 0; t < 20; t++) m.tick();
    assert.ok(me.car.angle - a0 > 0.5, 'south + LEFT should turn toward west, got ' + (me.car.angle - a0));
    // Heading north (up-screen), LEFT must also turn toward west.
    me.car.angle = -Math.PI / 2; me.car.speed = 200;
    me.input = { gas: true, brake: false, steer: -1 };
    const a1 = me.car.angle;
    for (let t = 0; t < 20; t++) m.tick();
    assert.ok(me.car.angle - a1 < -0.5, 'north + LEFT should turn toward west, got ' + (me.car.angle - a1));
    // Heading south, RIGHT must turn toward east.
    me.car.angle = Math.PI / 2; me.car.speed = 200;
    me.input = { gas: true, brake: false, steer: 1 };
    const a2 = me.car.angle;
    for (let t = 0; t < 20; t++) m.tick();
    assert.ok(me.car.angle - a2 < -0.5, 'south + RIGHT should turn toward east, got ' + (me.car.angle - a2));
    m.clearTimers();
  }

  // 4. Off-track (grass) caps the speed well below the asphalt max.
  // (The car drives back onto the track if left alone, so sample the
  // speed only while it is actually off-track.)
  {
    const m = racingMatch(25);
    const me = m.players[0];
    me.car.x = 1000; me.car.y = 700; // infield, far from the track
    me.car.speed = 0;
    me.input = { gas: true, brake: false, steer: 0 };
    let maxGrassSpeed = 0;
    for (let t = 0; t < 100; t++) {
      m.tick();
      if (me.car.offTrack) maxGrassSpeed = Math.max(maxGrassSpeed, Math.abs(me.car.speed));
    }
    assert.ok(maxGrassSpeed > 50, 'the car should still move on grass, got ' + maxGrassSpeed);
    assert.ok(maxGrassSpeed <= 145, 'grass max should be ~140, got ' + maxGrassSpeed);
    assert.strictEqual(Math.round(me.car.progress), 0, 'no progress off-track');
    m.clearTimers();
  }

  // 5. Wall: just past the edge the car is clamped and loses speed.
  {
    const m = racingMatch(25);
    const me = m.players[0];
    const tp = TRACK_POINTS[60];
    me.car.x = tp.x; me.car.y = tp.y - 110;
    me.car.speed = 300; me.car.angle = 0;
    me.input = { gas: true, brake: false, steer: 0 };
    for (let t = 0; t < 10; t++) m.tick();
    const near = nearestIndex(me.car.x, me.car.y, me.car.lastIdx);
    assert.ok(near.dist <= 96, 'wall should clamp to edge + margin, got ' + near.dist);
    assert.ok(me.car.speed < 100, 'wall should cut speed, got ' + me.car.speed);
    m.clearTimers();
  }

  // 6. A full race: two bots drive 3 laps and the match finishes.
  {
    const m = new RaceMatch(25);
    m.onState = () => {};
    m.onTrack = () => {};
    let winner = -1;
    m.onEnd = (mm) => { winner = mm.winner; };
    m.addPlayer('b1', 'Bot1', true);
    m.addPlayer('b2', 'Bot2', true);
    m.start();
    clearTimeout(m._countdownTimer);
    m.phase = 'racing';
    m.startedAt = Date.now();
    for (let t = 0; t < 20 * 160 && m.phase !== 'finished'; t++) m.tick();
    assert.strictEqual(m.phase, 'finished', 'race should finish');
    assert.ok(winner === 0 || winner === 1, 'a winner should be decided, got ' + winner);
    assert.ok(m.players[winner].car.lap >= 3, 'winner should have 3 laps');
    m.clearTimers();
  }

  // 7. Forfeit: leaving mid-race gives the win to the opponent.
  {
    const m = racingMatch(25);
    let winner = -1;
    m.onEnd = (mm) => { winner = mm.winner; };
    const r = m.forfeit('u1');
    assert.ok(r.ok, 'forfeit should succeed');
    assert.strictEqual(m.phase, 'finished');
    assert.strictEqual(winner, 1, 'opponent should win on forfeit');
    m.clearTimers();
  }

  // 8. Timeout: the most progress wins; an exact tie is a draw (-2).
  {
    const m = racingMatch(25);
    let winner = -99;
    m.onEnd = (mm) => { winner = mm.winner; };
    m.players[0].car.progress = 500;
    m.players[1].car.progress = 300;
    m.onTimeout();
    assert.strictEqual(winner, 0, 'more progress should win on timeout');
    m.clearTimers();
  }
  {
    const m = racingMatch(25);
    let winner = -99;
    m.onEnd = (mm) => { winner = mm.winner; };
    m.players[0].car.progress = 400;
    m.players[1].car.progress = 400;
    m.onTimeout();
    assert.strictEqual(winner, -2, 'an exact tie should be a draw');
    m.clearTimers();
  }

  // 9. Input is only accepted during the race, and only from players.
  {
    const m = new RaceMatch(25);
    m.onState = () => {};
    m.addPlayer('u1', 'Amir');
    m.addPlayer('u2', 'Sara');
    const r1 = m.setInput('u1', { gas: true });
    assert.ok(!r1.ok, 'input before the race should be rejected');
    const r2 = m.setInput('nobody', { gas: true });
    assert.ok(!r2.ok, 'input from a non-player should be rejected');
    m.clearTimers();
  }

  // 10. stateFor hides nothing sensitive and reports the race.
  {
    const m = racingMatch(25);
    const s = m.stateFor('u1');
    assert.strictEqual(s.game, 'race');
    assert.strictEqual(s.stake, 25);
    assert.strictEqual(s.pot, 50);
    assert.strictEqual(s.myIdx, 0);
    assert.strictEqual(s.players.length, 2);
    assert.ok(s.players[0].car && typeof s.players[0].car.x === 'number');
    m.clearTimers();
  }

  console.log('race: all checks passed');
}

run().catch((err) => { console.error(err); process.exit(1); });
