// Car race — 1v1, server-authoritative, top-down 2D.
// Two players race simultaneously on a closed circuit; first to finish
// 3 laps (pass the start/finish line 3 times) wins the whole pot.
// Controls (per player): gas, brake, steer left/right — sent as input
// state; the server simulates physics at 20 Hz and broadcasts positions.
// Track: a closed Catmull-Rom loop (world 2000x1400) with a hairpin, an
// S-curve (chicane) and a narrow bridge. Progress is tracked along the
// centreline (nearest point, forward only), so cutting across the
// infield cannot skip a lap. Off-track (grass) is slow; the wall
// (beyond half-width + margin) bounces the car and cuts its speed.
// Stakes in cents: 10 / 25 / 50 ($0.10 / $0.25 / $0.50) — same as penalty.

const RACE_STAKES = [10, 25, 50];
const RACE_LAPS = 3;
const RACE_TICK_MS = 50; // 20 Hz physics
const RACE_TIME_LIMIT_MS = 150000; // 2:30 — most progress wins on timeout
const RACE_BOT_USER_ID = 'race-bot';
const RACE_BOT_NAME = 'ربات';

const MAX_SPEED = 420; // units / s on asphalt
const GRASS_MAX = 190; // units / s off-track (was 140 — easier: a mistake off the road costs less)
const ACCEL = 330; // units / s^2
const BRAKE = 520; // units / s^2
const REVERSE_MAX = 130; // units / s backwards
const DRAG = 0.55; // 1 / s, proportional drag
const TURN_RATE = 2.7; // rad / s at full steer
const CAR_RADIUS = 22;
const WALL_MARGIN = 25; // how far past the edge the wall is
// --- v2 mechanics: nitro, boost pads, slipstream -------------------------
const NITRO_MAX = 100;
const NITRO_START = 40;       // meter at the green light
const NITRO_MIN = 15;         // minimum meter needed to START a burn
const NITRO_BURN = 45;        // meter / s while burning (≈2.2 s from full)
const NITRO_CHARGE = 10;      // meter / s on asphalt above 150 u/s (was 7 — nitro refills faster)
const NITRO_CATCHUP = 1.5;    // charge multiplier for the player who is behind
const NITRO_DRAFT_CHARGE = 12; // extra meter / s while slipstreaming
const BOOST_ACCEL = 2.2, BOOST_SPEED = 1.28;
const PAD_BOOST_MS = 900;     // a boost pad = free nitro burn for 0.9 s
const PAD_COOLDOWN_MS = 6000;
const PAD_RADIUS = 40;
const DRAFT_RANGE = 230, DRAFT_WIDTH = 34;

function raceClamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function fmtUsd(cents) { return '$' + (Number(cents) / 100).toFixed(2); }

/* ---------- track ---------- */
// Control points (closed loop). Start/finish straight along the bottom,
// hairpin at the right end, S-curve (chicane) top-left, narrow bridge
// across the top middle (half-width 45 there instead of 70).
const CONTROL = [
  [300, 1150], [800, 1180], [1300, 1180], [1700, 1150],
  [1880, 1050], [1900, 880], [1800, 760], [1650, 700],
  [1600, 520], [1450, 380], [1250, 320], [1050, 300],
  [850, 300], [650, 330], [520, 450], [600, 580],
  [450, 700], [300, 850], [250, 1000], [280, 1100],
];
const SAMPLES_PER_SEGMENT = 12; // 20 points x 12 = 240 dense points

function catmullRom(points, samples) {
  const out = [];
  const n = points.length;
  for (let i = 0; i < n; i++) {
    const p0 = points[(i - 1 + n) % n];
    const p1 = points[i];
    const p2 = points[(i + 1) % n];
    const p3 = points[(i + 2) % n];
    for (let j = 0; j < samples; j++) {
      const t = j / samples, t2 = t * t, t3 = t2 * t;
      out.push({
        x: 0.5 * ((2 * p1[0]) + (-p0[0] + p2[0]) * t + (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 + (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3),
        y: 0.5 * ((2 * p1[1]) + (-p0[1] + p2[1]) * t + (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 + (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3),
      });
    }
  }
  return out;
}

const TRACK_POINTS = catmullRom(CONTROL, SAMPLES_PER_SEGMENT);
const TRACK_N = TRACK_POINTS.length;
// Half-width per point: the bridge (top middle, y < 350, x 750..1150)
// is narrow (55); everywhere else is 70. (Was 45 — easier: the tightest
// choke point is a bit wider.)
const TRACK_HALF = TRACK_POINTS.map((p) => (p.y < 350 && p.x > 750 && p.x < 1150 ? 55 : 70));
const TRACK_BOUNDS = { w: 2000, h: 1400 };
const CHECKPOINTS = 8; // gates per lap, evenly spaced along the loop

// Boost pads: placed on the racing line at fixed centreline indices,
// alternating sides so you have to steer onto them (risk / reward).
const PAD_SPEC = [[22, 24], [74, -26], [128, 24], [176, -26], [214, 24]];
const PADS = PAD_SPEC.map(([i, off]) => {
  const q = TRACK_POINTS[(i + 1) % TRACK_N], r = TRACK_POINTS[(i - 1 + TRACK_N) % TRACK_N];
  const tx = q.x - r.x, ty = q.y - r.y, tl = Math.hypot(tx, ty) || 1;
  const p = TRACK_POINTS[i];
  return { x: Math.round(p.x - (ty / tl) * off), y: Math.round(p.y + (tx / tl) * off), idx: i };
});

function trackData() {
  return {
    points: TRACK_POINTS.map((p) => [Math.round(p.x), Math.round(p.y)]),
    half: TRACK_HALF,
    bounds: TRACK_BOUNDS,
    laps: RACE_LAPS,
    checkpoints: CHECKPOINTS,
    pads: PADS.map((q) => [q.x, q.y]),
  };
}

// Nearest centreline index to (x, y), searching a window around `hint`
// first (the car moves < 1 point per tick) and falling back to a full
// scan when the hint is stale (e.g. right after a reset).
function nearestIndex(x, y, hint) {
  const n = TRACK_N;
  let best = hint >= 0 ? hint : 0;
  let bestD = Infinity;
  const consider = (i) => {
    const p = TRACK_POINTS[((i % n) + n) % n];
    const dx = p.x - x, dy = p.y - y, d = dx * dx + dy * dy;
    if (d < bestD) { bestD = d; best = ((i % n) + n) % n; }
  };
  if (hint >= 0) {
    for (let k = -16; k <= 16; k++) consider(hint + k);
    if (bestD < 100 * 100) return { idx: best, dist: Math.sqrt(bestD) };
  }
  for (let i = 0; i < n; i++) consider(i);
  return { idx: best, dist: Math.sqrt(bestD) };
}

let _nextId = 1;

class RaceMatch {
  constructor(stake, opts = {}) {
    this.id = 'race' + (_nextId++) + '_' + Date.now().toString(36);
    this.stake = stake;
    this.pot = stake * 2;
    this.tickMs = opts.tickMs || RACE_TICK_MS;
    this.timeLimitMs = opts.timeLimitMs || RACE_TIME_LIMIT_MS;
    this.botSkill = opts.botSkill != null ? opts.botSkill : 0.65; // bot top speed fraction (was 0.8 — easier)
    this.players = []; // { userId, name, isBot, car, input, finished, finishMs }
    this.phase = 'waiting'; // waiting | countdown | racing | finished
    this.winner = -1; // player index, -1 while undecided (draw = -2)
    this.startedAt = 0;
    this._countdownTimer = null;
    this._tickTimer = null;
    this._endTimer = null;
    this.onState = null; // set by server: () => broadcast()
    this.onEnd = null; // set by server: (match) => pay the pot
    this.onTrack = null; // set by server: (match) => send the track once
  }

  addPlayer(userId, name, isBot) {
    if (this.players.length >= 2) return { ok: false, error: 'بازی پر است' };
    if (this.players.some((p) => p.userId === userId)) return { ok: false, error: 'قبلاً وارد شدی' };
    this.players.push({
      userId, name, isBot: !!isBot,
      car: null, input: { gas: false, brake: false, steer: 0, nitro: false },
      finished: false, finishMs: 0, lapTimes: [], _lapMark: 0, _lapSeen: 0,
    });
    return { ok: true };
  }

  isFull() { return this.players.length === 2; }

  start() {
    if (!this.isFull()) return { ok: false, error: 'حریف پیدا نشد' };
    // Grid: side by side just behind the start line (index 0), facing
    // along the track. Player 0 on the inside, player 1 on the outside.
    const p0 = TRACK_POINTS[0];
    const p1 = TRACK_POINTS[1];
    const tx = p1.x - TRACK_POINTS[TRACK_N - 1].x;
    const ty = p1.y - TRACK_POINTS[TRACK_N - 1].y;
    const tl = Math.hypot(tx, ty) || 1;
    const nx = -ty / tl, ny = tx / tl; // track normal
    const angle = Math.atan2(ty, tx);
    this.players.forEach((p, i) => {
      const side = i === 0 ? 1 : -1;
      p.car = {
        x: p0.x + nx * side * 26 - (tx / tl) * 30,
        y: p0.y + ny * side * 26 - (ty / tl) * 30,
        angle, speed: 0,
        lastIdx: 0, progress: 0, lap: 0, checkpoint: 0,
        offTrack: false, crashed: false,
        nitro: NITRO_START, nitroOn: false, padMs: 0, padCd: PADS.map(() => 0),
        draft: false, wrongWay: false, behind: false,
      };
    });
    this.phase = 'countdown';
    this.startedAt = Date.now();
    this.emit();
    if (this.onTrack) this.onTrack(this);
    // 3-2-1-GO, then the physics loop starts.
    this._countdownTimer = setTimeout(() => {
      if (this.phase !== 'countdown') return;
      this.phase = 'racing';
      this.startedAt = Date.now();
      this._tickTimer = setInterval(() => this.tick(), this.tickMs);
      this.players.forEach((p) => { p._lapMark = 0; });
      this._endTimer = setTimeout(() => this.onTimeout(), this.timeLimitMs);
      this.emit();
    }, 3000);
    return { ok: true };
  }

  // Record a player's input state (gas/brake/steer). Sent whenever it
  // changes (and as a heartbeat); the server applies the latest state
  // every tick. Steer is -1 (left), 0, or 1 (right).
  setInput(userId, input) {
    if (this.phase !== 'racing') return { ok: false, error: 'مسابقه شروع نشده' };
    const p = this.players.find((pl) => pl.userId === userId);
    if (!p) return { ok: false, error: 'تو این بازی نیستی' };
    p.input = {
      gas: !!input.gas,
      brake: !!input.brake,
      steer: input.steer > 0 ? 1 : input.steer < 0 ? -1 : 0,
      nitro: !!input.nitro,
    };
    return { ok: true };
  }

  // One physics tick (20 Hz): bot inputs, car physics, collisions,
  // progress / laps, finish and timeout checks.
  tick() {
    if (this.phase !== 'racing') return;
    const dt = this.tickMs / 1000;
    this.updateContext();
    for (const p of this.players) {
      if (p.finished) continue;
      if (p.isBot) p.input = this.botInput(p);
      this.stepCar(p, dt);
    }
    this.collideCars();
    for (const p of this.players) {
      if (p.finished) continue;
      this.updateProgress(p);
      while (p._lapSeen < Math.min(RACE_LAPS, p.car.lap)) {
        const el = Date.now() - this.startedAt;
        p.lapTimes.push(el - p._lapMark);
        p._lapMark = el;
        p._lapSeen++;
      }
      if (p.car.lap >= RACE_LAPS) {
        p.finished = true;
        p.finishMs = Date.now() - this.startedAt;
      }
    }
    const fin = this.players.filter((p) => p.finished);
    if (fin.length === 2) {
      // Both crossed in the same tick: whoever is further past the line
      // (more progress) wins; exactly equal progress is a draw. Never
      // default to player 0.
      const a = this.players[0].car.progress, b = this.players[1].car.progress;
      if (a === b) return this.finish(-2);
      return this.finish(a > b ? 0 : 1);
    }
    if (fin.length === 1) {
      // First to finish wins the pot — immediately. (The old 15s grace
      // let the loser keep accumulating progress and the 2:30 timeout
      // could then declare the later finisher the winner.)
      return this.finish(this.players.findIndex((p) => p.finished));
    }
    this.emit();
  }

  // Who is behind (catch-up nitro) and who is slipstreaming the other.
  updateContext() {
    const [a, b] = this.players;
    if (!a.car || !b.car) return;
    const gap = a.car.progress - b.car.progress; // points
    a.car.behind = gap < -30;
    b.car.behind = gap > 30;
    const draft = (me, ot) => {
      const c = me.car, o = ot.car;
      if (c.speed < 200) return false;
      const dx = o.x - c.x, dy = o.y - c.y;
      const fx = Math.cos(c.angle), fy = Math.sin(c.angle);
      const along = dx * fx + dy * fy;
      const lat = Math.abs(-dx * fy + dy * fx);
      let da = Math.abs(o.angle - c.angle) % (2 * Math.PI);
      if (da > Math.PI) da = 2 * Math.PI - da;
      return along > 30 && along < DRAFT_RANGE && lat < DRAFT_WIDTH && da < 0.6;
    };
    a.car.draft = draft(a, b);
    b.car.draft = draft(b, a);
  }

  // Arcade car physics for one tick.
  stepCar(p, dt) {
    const c = p.car;
    const near = nearestIndex(c.x, c.y, c.lastIdx);
    c.lastIdx = near.idx;
    const half = TRACK_HALF[near.idx];
    c.offTrack = near.dist > half;
    // Nitro: a burn starts when the button is held with enough meter and
    // keeps going until the meter is empty or the button is released.
    if (p.input.nitro && (c.nitroOn || c.nitro >= NITRO_MIN) && c.nitro > 0) {
      c.nitroOn = true;
      c.nitro = Math.max(0, c.nitro - NITRO_BURN * dt);
    } else {
      c.nitroOn = false;
      if (!c.offTrack && c.speed > 150) {
        c.nitro = Math.min(NITRO_MAX, c.nitro + (NITRO_CHARGE * (c.behind ? NITRO_CATCHUP : 1) + (c.draft ? NITRO_DRAFT_CHARGE : 0)) * dt);
      }
    }
    // Boost pads.
    for (let i = 0; i < PADS.length; i++) {
      if (c.padCd[i] > 0) c.padCd[i] -= dt * 1000;
      else if (Math.hypot(PADS[i].x - c.x, PADS[i].y - c.y) < PAD_RADIUS) {
        c.padMs = PAD_BOOST_MS; c.padCd[i] = PAD_COOLDOWN_MS; c.padHit = i;
      }
    }
    if (c.padMs > 0) c.padMs -= dt * 1000;
    const boosting = !c.offTrack && (c.nitroOn || c.padMs > 0);
    c.boost = boosting;
    // Acceleration / braking / drag.
    let accel = ACCEL, maxSpeed = c.offTrack ? GRASS_MAX : MAX_SPEED;
    if (c.draft && !c.offTrack) { accel *= 1.2; maxSpeed *= 1.05; }
    if (boosting) { accel *= BOOST_ACCEL; maxSpeed *= BOOST_SPEED; }
    if (p.input.gas || boosting) c.speed += accel * dt * (c.offTrack ? 0.5 : 1);
    if (p.input.brake) c.speed -= BRAKE * dt;
    c.speed -= c.speed * DRAG * dt;
    // Over the cap (boost ended, hit the grass): bleed off smoothly.
    if (c.speed > maxSpeed) c.speed = c.offTrack ? maxSpeed : c.speed - (c.speed - maxSpeed) * Math.min(1, 3 * dt);
    if (c.speed < -REVERSE_MAX) c.speed = -REVERSE_MAX;
    // Steering is plain car-relative (the client camera follows the car's
    // heading, so LEFT always turns the car's nose to the left of the
    // screen). Reversing inverts it, like a real car. Needs motion; a bit
    // less at top speed (stability).
    const sf = Math.min(1, Math.abs(c.speed) / MAX_SPEED);
    let steer = p.input.steer;
    const turn = steer * TURN_RATE * Math.min(1, Math.abs(c.speed) / 60) * (1 - 0.35 * Math.min(1, sf)) * (c.speed >= 0 ? 1 : -1);
    c.angle += turn * dt;
    // Wrong way?
    {
      const a = TRACK_POINTS[(near.idx + 1) % TRACK_N], b = TRACK_POINTS[(near.idx - 1 + TRACK_N) % TRACK_N];
      const tl = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const dot = (Math.cos(c.angle) * (a.x - b.x) + Math.sin(c.angle) * (a.y - b.y)) / tl;
      c.wrongWay = dot < -0.3 && c.speed > 40;
    }
    // Move.
    c.x += Math.cos(c.angle) * c.speed * dt;
    c.y += Math.sin(c.angle) * c.speed * dt;
    // Wall: just past the edge + margin the car is clamped and loses
    // speed. Deep in the infield (far from any edge) there is no wall —
    // the grass alone is the punishment, and the car must drive back.
    // (Without this guard a car deep in the infield would teleport to
    // the far side's edge, because the nearest centreline point there
    // is on the opposite side of the track.)
    const near2 = nearestIndex(c.x, c.y, c.lastIdx);
    c.lastIdx = near2.idx;
    const limit = TRACK_HALF[near2.idx] + WALL_MARGIN;
    if (near2.dist > limit && near2.dist < limit + 150) {
      const tp = TRACK_POINTS[near2.idx];
      const dx = c.x - tp.x, dy = c.y - tp.y;
      const d = Math.hypot(dx, dy) || 1;
      c.x = tp.x + (dx / d) * limit;
      c.y = tp.y + (dy / d) * limit;
      if (Math.abs(c.speed) > 60) c.crashed = true;
      c.speed *= 0.6;
    } else {
      c.crashed = false;
    }
    // Keep the car inside the world.
    c.x = Math.max(0, Math.min(TRACK_BOUNDS.w, c.x));
    c.y = Math.max(0, Math.min(TRACK_BOUNDS.h, c.y));
  }

  // The two cars bump each other (circle collision): push apart, lose speed.
  collideCars() {
    const a = this.players[0].car, b = this.players[1].car;
    if (!a || !b) return;
    const dx = b.x - a.x, dy = b.y - a.y;
    const d = Math.hypot(dx, dy);
    const min = CAR_RADIUS * 2;
    if (d >= min || d === 0) return;
    const push = (min - d) / 2;
    const ux = dx / d, uy = dy / d;
    a.x -= ux * push; a.y -= uy * push;
    b.x += ux * push; b.y += uy * push;
    // Penalty only on a real IMPACT (cars closing on each other). Rubbing
    // side by side costs nothing — a per-tick penalty used to glue two
    // cars together at ~80 km/h for seconds. The car doing the ramming
    // (closing speed along the contact normal) loses the most speed.
    const closeA = Math.cos(a.angle) * a.speed * ux + Math.sin(a.angle) * a.speed * uy;   // a toward b
    const closeB = -(Math.cos(b.angle) * b.speed * ux + Math.sin(b.angle) * b.speed * uy); // b toward a
    if (closeA + closeB > 40) {
      a.speed *= closeA > 20 ? 0.86 : 0.97;
      b.speed *= closeB > 20 ? 0.86 : 0.97;
      a.crashed = true; b.crashed = true;
      // Nudge the noses apart so cars slide past instead of sticking.
      const side = (-ux * Math.sin(a.angle) + uy * Math.cos(a.angle)) >= 0 ? -1 : 1;
      a.angle += side * 0.03; b.angle -= side * 0.03;
    }
  }

  // Progress along the centreline (forward only). Lap = progress / N.
  updateProgress(p) {
    const c = p.car;
    let di = c.lastIdx - (c._prevIdx != null ? c._prevIdx : c.lastIdx);
    if (di > TRACK_N / 2) di -= TRACK_N;
    if (di < -TRACK_N / 2) di += TRACK_N;
    // Accept forward movement up to the nearest-index search window; a
    // larger jump is a cut/teleport and earns nothing. (di>=12 used to
    // be discarded, so a fast crossing could lose lap progress.)
    if (di > 0 && di <= 16) c.progress += di;
    c._prevIdx = c.lastIdx;
    c.lap = Math.floor(c.progress / TRACK_N);
    c.checkpoint = Math.floor(((c.progress % TRACK_N) / TRACK_N) * CHECKPOINTS);
  }

  // Bot: pure pursuit — steer toward a lookahead point on the centreline,
  // brake before sharp turns, gas otherwise. Top speed is capped by
  // botSkill so a decent human can beat it.
  botInput(p) {
    const c = p.car;
    // Look-ahead shrinks with speed in tight corners (a far target makes the
    // bot cut/overshoot the hairpin) and grows on straights.
    const lookN = Math.round(raceClamp(7 + Math.abs(c.speed) / 28, 9, 20));
    const look = TRACK_POINTS[(c.lastIdx + lookN) % TRACK_N];
    const dx = look.x - c.x, dy = look.y - c.y;
    const targetAngle = Math.atan2(dy, dx);
    let diff = targetAngle - c.angle;
    while (diff > Math.PI) diff -= 2 * Math.PI;
    while (diff < -Math.PI) diff += 2 * Math.PI;
    // Curvature ahead: how much the track turns over the next 24 points.
    const a1 = Math.atan2(TRACK_POINTS[(c.lastIdx + 8) % TRACK_N].y - c.y, TRACK_POINTS[(c.lastIdx + 8) % TRACK_N].x - c.x);
    const a2 = Math.atan2(TRACK_POINTS[(c.lastIdx + 24) % TRACK_N].y - c.y, TRACK_POINTS[(c.lastIdx + 24) % TRACK_N].x - c.x);
    let curve = Math.abs(a2 - a1);
    if (curve > Math.PI) curve = 2 * Math.PI - curve;
    // Far look-ahead (about 1200 units) so the bot brakes for the hairpin
    // BEFORE it arrives at nitro speed, and only burns nitro on straights.
    const ap = TRACK_POINTS[(c.lastIdx + 10) % TRACK_N], aq = TRACK_POINTS[(c.lastIdx + 48) % TRACK_N];
    let far = Math.abs(Math.atan2(aq.y - c.y, aq.x - c.x) - Math.atan2(ap.y - c.y, ap.x - c.x));
    if (far > Math.PI) far = 2 * Math.PI - far;
    const useNitro = c.nitro >= (c.nitroOn ? 1 : 55) && curve < 0.2 && far < 0.18 && Math.abs(diff) < 0.15;
    // Friendly rubber band: the bot eases off when it is well ahead of the
    // human and pushes a bit harder when it is behind, so races stay close.
    const other = this.players.find((q) => q !== p);
    const gap = other && other.car ? c.progress - other.car.progress : 0; // points; + = bot ahead
    const pace = raceClamp(1 - gap / 450, 0.86, 1.1);
    let wantSpeed = curve > 0.5 ? 170 : MAX_SPEED * this.botSkill * pace;
    if (far > 0.3) wantSpeed = Math.min(wantSpeed, 200);
    if (useNitro) wantSpeed = MAX_SPEED * this.botSkill * 1.2; // bot nitro now scales with skill too (was a flat 1.2x, i.e. 504 u/s even for a slow bot)
    return {
      gas: c.speed < wantSpeed,
      brake: c.speed > wantSpeed + 40,
      steer: diff > 0.05 ? 1 : diff < -0.05 ? -1 : 0,
      nitro: useNitro,
    };
  }

  // Time limit: most progress wins; an exact tie splits the pot (draw).
  onTimeout() {
    if (this.phase !== 'racing') return;
    // A finisher always beats a non-finisher, whatever the progress
    // counters say (the finisher's car stops; the other's keeps counting).
    const finIdx = this.players.findIndex((p) => p.finished);
    if (finIdx >= 0) return this.finish(finIdx);
    const a = this.players[0].car.progress;
    const b = this.players[1].car.progress;
    if (Math.abs(a - b) < 1) return this.finish(-2);
    return this.finish(a > b ? 0 : 1);
  }

  finish(winnerIdx) {
    if (this.phase === 'finished') return; // onEnd (payout) exactly once
    this.clearTimers();
    this.phase = 'finished';
    this.winner = winnerIdx; // -2 = draw (pot split)
    this.emit();
    if (this.onEnd) this.onEnd(this);
  }

  clearTimers() {
    if (this._countdownTimer) { clearTimeout(this._countdownTimer); this._countdownTimer = null; }
    if (this._tickTimer) { clearInterval(this._tickTimer); this._tickTimer = null; }
    if (this._endTimer) { clearTimeout(this._endTimer); this._endTimer = null; }
  }

  // A player leaves mid-race: the opponent wins the pot.
  forfeit(userId) {
    if (this.phase === 'finished') return { ok: false, error: 'بازی تمام شده' };
    const idx = this.players.findIndex((p) => p.userId === userId);
    if (idx < 0) return { ok: false, error: 'تو این بازی نیستی' };
    this.clearTimers();
    this.finish(1 - idx);
    return { ok: true };
  }

  playerDisconnected(userId) {
    if (this.phase === 'finished') return;
    const idx = this.players.findIndex((p) => p.userId === userId);
    if (idx < 0) return;
    this.forfeit(userId);
  }

  emit() { if (this.onState) this.onState(); }

  // Per-viewer state. Positions are sent every tick; the track itself is
  // sent once at match start (onTrack) so per-tick messages stay small.
  stateFor(viewerId) {
    const myIdx = this.players.findIndex((p) => p.userId === viewerId);
    return {
      game: 'race',
      matchId: this.id,
      stake: this.stake,
      pot: this.pot,
      phase: this.phase,
      laps: RACE_LAPS,
      myIdx,
      winner: this.winner,
      timeLeftMs: this.phase === 'racing' ? Math.max(0, this.timeLimitMs - (Date.now() - this.startedAt)) : this.timeLimitMs,
      graceLeftMs: this._finishGraceEndsAt && this.phase === 'racing' ? Math.max(0, this._finishGraceEndsAt - Date.now()) : 0,
      countdownMs: this.phase === 'countdown' ? Math.max(0, 3000 - (Date.now() - this.startedAt)) : 0,
      players: this.players.map((p, i) => ({
        userId: p.userId,
        name: p.name,
        isBot: !!p.isBot,
        finished: !!p.finished,
        finishMs: p.finishMs || 0,
        lapTimes: p.lapTimes.slice(),
        bestLap: p.lapTimes.length ? Math.min(...p.lapTimes) : 0,
        car: p.car ? {
          x: Math.round(p.car.x), y: Math.round(p.car.y),
          angle: +p.car.angle.toFixed(3),
          speed: Math.round(p.car.speed),
          lap: p.car.lap, checkpoint: p.car.checkpoint,
          progress: Math.round(p.car.progress),
          offTrack: !!p.car.offTrack, crashed: !!p.car.crashed,
          nitro: Math.round(p.car.nitro), nitroOn: !!p.car.nitroOn, boost: !!p.car.boost,
          draft: !!p.car.draft, wrongWay: !!p.car.wrongWay,
        } : null,
      })),
    };
  }
}

module.exports = {
  RaceMatch, RACE_STAKES, RACE_LAPS, RACE_TICK_MS, RACE_TIME_LIMIT_MS,
  RACE_BOT_USER_ID, RACE_BOT_NAME, TRACK_POINTS, TRACK_HALF, TRACK_BOUNDS,
  CHECKPOINTS, PADS, NITRO_MAX, trackData, TRACK_N, nearestIndex, fmtUsd,
};
