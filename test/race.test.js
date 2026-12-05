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
  m.addPlayer('u2', 'Sara'); // an idle human: keeps physics tests free of bot contact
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
  assert.ok(TRACK_HALF.some((h) => h === 55), 'narrow bridge should exist');
  assert.ok(TRACK_HALF.every((h) => h === 55 || h === 70), 'half-widths are 55 or 70');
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

  // 3b. Steering is car-relative (the client camera follows the heading):
  // RIGHT turns clockwise (angle grows), LEFT counter-clockwise, whichever
  // way the car faces; reversing inverts it.
  {
    const m = racingMatch(25);
    const me = m.players[0];
    for (const ang of [Math.PI / 2, -Math.PI / 2, 0]) {
      me.car.angle = ang; me.car.speed = 200;
      me.input = { gas: true, brake: false, steer: -1 };
      const a0 = me.car.angle;
      m.stepCar(me, 0.05);
      assert.ok(me.car.angle < a0, 'LEFT must decrease the angle at heading ' + ang);
      me.car.angle = ang; me.car.speed = 200;
      me.input = { gas: true, brake: false, steer: 1 };
      m.stepCar(me, 0.05);
      assert.ok(me.car.angle > ang, 'RIGHT must increase the angle at heading ' + ang);
    }
    m.clearTimers();
  }

  // 3c. Nitro: needs the minimum meter, burns it, and is faster than gas alone.
  {
    const run = (nitro) => {
      const m = racingMatch(25);
      const me = m.players[0];
      me.car.nitro = 100; me.car.speed = 300;
      me.input = { gas: true, brake: false, steer: 0, nitro };
      for (let t = 0; t < 30; t++) m.tick();
      m.clearTimers();
      return me.car;
    };
    const plain = run(false), boost = run(true);
    assert.ok(boost.nitro < plain.nitro, 'nitro should burn the meter');
    assert.ok(boost.speed > plain.speed || boost.progress > plain.progress, 'nitro should be faster');
    const m = racingMatch(25), me = m.players[0];
    me.car.nitro = 5; me.car.speed = 300;
    me.input = { gas: true, brake: false, steer: 0, nitro: true };
    m.stepCar(me, 0.05);
    assert.ok(!me.car.nitroOn, 'nitro must not start below the minimum meter');
    m.clearTimers();
  }

  // 3d. The meter recharges on asphalt, faster for the player who is behind.
  {
    const m = racingMatch(25);
    const [a, b] = m.players;
    a.car.nitro = 0; b.car.nitro = 0; a.car.speed = 300; b.car.speed = 300;
    a.car.progress = 100; b.car.progress = 10; // b is far behind
    m.updateContext();
    assert.ok(b.car.behind && !a.car.behind);
    a.input = b.input = { gas: true, brake: false, steer: 0, nitro: false };
    m.stepCar(a, 0.5); m.stepCar(b, 0.5);
    assert.ok(a.car.nitro > 0 && b.car.nitro > a.car.nitro, 'trailing player charges faster');
    m.clearTimers();
  }

  // 3e. Boost pad: driving over it gives a timed boost, then a cooldown.
  {
    const { PADS } = require('../src/race');
    const m = racingMatch(25), me = m.players[0];
    me.car.x = PADS[0].x; me.car.y = PADS[0].y; me.car.speed = 250;
    me.input = { gas: true, brake: false, steer: 0, nitro: false };
    m.stepCar(me, 0.05);
    assert.ok(me.car.padMs > 0 && me.car.boost, 'pad should boost');
    assert.ok(me.car.padCd[0] > 0, 'pad should go on cooldown');
    m.clearTimers();
  }

  // 3f. Slipstream: right behind the other car, aligned, at speed.
  {
    const m = racingMatch(25);
    const [a, b] = m.players;
    a.car.x = 500; a.car.y = 500; a.car.angle = 0; a.car.speed = 300;
    b.car.x = 600; b.car.y = 500; b.car.angle = 0; b.car.speed = 300;
    m.updateContext();
    assert.ok(a.car.draft && !b.car.draft, 'follower drafts, leader does not');
    b.car.y = 560; m.updateContext();
    assert.ok(!a.car.draft, 'no draft when not in line');
    m.clearTimers();
  }

  // 3g. Wrong-way flag and lap times.
  {
    const m = racingMatch(25), me = m.players[0];
    me.car.angle += Math.PI; me.car.speed = 200;
    me.input = { gas: true, brake: false, steer: 0, nitro: false };
    m.stepCar(me, 0.01);
    assert.ok(me.car.wrongWay, 'driving backwards on the track is wrong-way');
    m.clearTimers();
  }

  // 3h. Two cars rubbing side by side must NOT glue together: no per-tick
  // speed penalty without a real impact (this used to pin both at ~80 km/h).
  {
    const m = racingMatch(25);
    const [a, b] = m.players;
    a.car.x = 500; a.car.y = 500; a.car.angle = 0; a.car.speed = 300;
    b.car.x = 500; b.car.y = 540; b.car.angle = 0; b.car.speed = 300; // 40 apart: overlapping
    m.collideCars();
    assert.ok(a.car.speed > 295 && b.car.speed > 295, 'parallel contact costs no speed');
    const d = Math.hypot(a.car.x - b.car.x, a.car.y - b.car.y);
    assert.ok(d >= 43.9, 'cars are pushed apart, got ' + d);
    // A rear-end hit costs the rammer speed.
    a.car.x = 500; a.car.y = 500; b.car.x = 540; b.car.y = 500; a.car.speed = 400; b.car.speed = 100;
    m.collideCars();
    assert.ok(a.car.speed < 400 && a.car.crashed, 'ramming slows the rammer');
    m.clearTimers();
  }

  // 3i. A bot-vs-bot race stays on the road (no hairpin crash at nitro speed).
  {
    const m = new RaceMatch(25); m.onState = () => {}; m.onTrack = () => {};
    m.addPlayer('x1', 'B1', true); m.addPlayer('x2', 'B2', true);
    m.start(); clearTimeout(m._countdownTimer); m.phase = 'racing'; m.startedAt = Date.now();
    let grass = 0, n = 0;
    for (; n < 20 * 100 && m.phase !== 'finished'; n++) { m.tick(); if (m.players[0].car.offTrack) grass++; }
    assert.ok(grass < n * 0.15, 'bot should mostly stay on asphalt, grass ticks ' + grass + '/' + n);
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
    assert.ok(maxGrassSpeed <= 195, 'grass max should be ~190, got ' + maxGrassSpeed);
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
    assert.strictEqual(m.players[winner].lapTimes.length, 3, 'three lap times recorded');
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
