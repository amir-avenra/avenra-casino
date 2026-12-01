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
const RACE_BOT_NAME = '🤖 ربات';

const MAX_SPEED = 420; // units / s on asphalt
const GRASS_MAX = 140; // units / s off-track
const ACCEL = 330; // units / s^2
const BRAKE = 520; // units / s^2
const REVERSE_MAX = 130; // units / s backwards
const DRAG = 0.55; // 1 / s, proportional drag
const TURN_RATE = 2.7; // rad / s at full steer
const CAR_RADIUS = 22;
const WALL_MARGIN = 25; // how far past the edge the wall is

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
// is narrow (45); everywhere else is 70.
const TRACK_HALF = TRACK_POINTS.map((p) => (p.y < 350 && p.x > 750 && p.x < 1150 ? 45 : 70));
const TRACK_BOUNDS = { w: 2000, h: 1400 };
const CHECKPOINTS = 8; // gates per lap, evenly spaced along the loop

function trackData() {
  return {
    points: TRACK_POINTS.map((p) => [Math.round(p.x), Math.round(p.y)]),
    half: TRACK_HALF,
    bounds: TRACK_BOUNDS,
    laps: RACE_LAPS,
    checkpoints: CHECKPOINTS,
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
    this.botSkill = opts.botSkill != null ? opts.botSkill : 0.88; // bot top speed fraction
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
      car: null, input: { gas: false, brake: false, steer: 0 },
      finished: false, finishMs: 0,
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
    };
    return { ok: true };
  }

  // One physics tick (20 Hz): bot inputs, car physics, collisions,
  // progress / laps, finish and timeout checks.
  tick() {
    if (this.phase !== 'racing') return;
    const dt = this.tickMs / 1000;
    for (const p of this.players) {
      if (p.finished) continue;
      if (p.isBot) p.input = this.botInput(p);
      this.stepCar(p, dt);
    }
    this.collideCars();
    for (const p of this.players) {
      if (p.finished) continue;
      this.updateProgress(p);
      if (p.car.lap >= RACE_LAPS) {
        p.finished = true;
        p.finishMs = Date.now() - this.startedAt;
      }
    }
    const fin = this.players.filter((p) => p.finished);
    if (fin.length === 2) {
      // Both finished: the faster finisher wins.
      const w = this.players[0].finishMs <= this.players[1].finishMs ? 0 : 1;
      return this.finish(w);
    }
    if (fin.length === 1) {
      // One finished: the other gets 15s to finish, then the finisher wins.
      if (!this._finishGraceEndsAt) this._finishGraceEndsAt = Date.now() + 15000;
      if (Date.now() >= this._finishGraceEndsAt) return this.finish(this.players.findIndex((p) => p.finished));
    }
    this.emit();
  }

  // Arcade car physics for one tick.
  stepCar(p, dt) {
    const c = p.car;
    const near = nearestIndex(c.x, c.y, c.lastIdx);
    c.lastIdx = near.idx;
    const half = TRACK_HALF[near.idx];
    c.offTrack = near.dist > half;
    // Acceleration / braking / drag.
    if (p.input.gas) c.speed += ACCEL * dt * (c.offTrack ? 0.5 : 1);
    if (p.input.brake) c.speed -= BRAKE * dt;
    c.speed -= c.speed * DRAG * dt;
    const maxSpeed = c.offTrack ? GRASS_MAX : MAX_SPEED;
    if (c.speed > maxSpeed) c.speed = maxSpeed;
    if (c.speed < -REVERSE_MAX) c.speed = -REVERSE_MAX;
    // Steering: SCREEN-RELATIVE for human players — LEFT always moves
    // the car toward the left side of the screen (RIGHT toward the
    // right side). With plain car-relative steering, pressing LEFT
    // while the car faces down-screen sends it to the screen-RIGHT,
    // which is why the buttons felt backwards and confusing. The flip
    // applies only when the car heads mostly DOWN-screen
    // (sin(angle) > |cos(angle)|, i.e. between 45° and 135°): near
    // east/west the car's left is up/down, not left/right, so plain
    // car-relative steering is unambiguous there and stays. The bot
    // steers by pure pursuit in world terms, so it is exempt;
    // reversing still inverts steering for everyone (a real car does).
    // Needs motion; a bit less at top speed (stability).
    const sf = Math.min(1, Math.abs(c.speed) / MAX_SPEED);
    let steer = p.input.steer;
    if (!p.isBot && Math.sin(c.angle) > Math.abs(Math.cos(c.angle))) steer = -steer;
    if (c.speed < 0) steer = -steer;
    const turn = steer * TURN_RATE * Math.min(1, Math.abs(c.speed) / 60) * (1 - 0.35 * sf) * (c.speed >= 0 ? 1 : -1);
    c.angle += turn * dt;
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
    a.speed *= 0.85; b.speed *= 0.85;
    a.crashed = true; b.crashed = true;
  }

  // Progress along the centreline (forward only). Lap = progress / N.
  updateProgress(p) {
    const c = p.car;
    let di = c.lastIdx - (c._prevIdx != null ? c._prevIdx : c.lastIdx);
    if (di > TRACK_N / 2) di -= TRACK_N;
    if (di < -TRACK_N / 2) di += TRACK_N;
    if (di > 0 && di < 12) c.progress += di;
    c._prevIdx = c.lastIdx;
    c.lap = Math.floor(c.progress / TRACK_N);
    c.checkpoint = Math.floor(((c.progress % TRACK_N) / TRACK_N) * CHECKPOINTS);
  }

  // Bot: pure pursuit — steer toward a lookahead point on the centreline,
  // brake before sharp turns, gas otherwise. Top speed is capped by
  // botSkill so a decent human can beat it.
  botInput(p) {
    const c = p.car;
    const look = TRACK_POINTS[(c.lastIdx + 18) % TRACK_N];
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
    const wantSpeed = curve > 0.5 ? 170 : MAX_SPEED * this.botSkill;
    return {
      gas: c.speed < wantSpeed,
      brake: c.speed > wantSpeed + 40,
      steer: diff > 0.12 ? 1 : diff < -0.12 ? -1 : 0,
    };
  }

  // Time limit: most progress wins; an exact tie splits the pot (draw).
  onTimeout() {
    if (this.phase !== 'racing') return;
    const a = this.players[0].car.progress;
    const b = this.players[1].car.progress;
    if (Math.abs(a - b) < 1) return this.finish(-2);
    return this.finish(a > b ? 0 : 1);
  }

  finish(winnerIdx) {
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
      countdownMs: this.phase === 'countdown' ? Math.max(0, 3000 - (Date.now() - this.startedAt)) : 0,
      players: this.players.map((p, i) => ({
        userId: p.userId,
        name: p.name,
        isBot: !!p.isBot,
        finished: !!p.finished,
        finishMs: p.finishMs || 0,
        car: p.car ? {
          x: Math.round(p.car.x), y: Math.round(p.car.y),
          angle: +p.car.angle.toFixed(3),
          speed: Math.round(p.car.speed),
          lap: p.car.lap, checkpoint: p.car.checkpoint,
          progress: Math.round(p.car.progress),
          offTrack: !!p.car.offTrack, crashed: !!p.car.crashed,
        } : null,
      })),
    };
  }
}

module.exports = {
  RaceMatch, RACE_STAKES, RACE_LAPS, RACE_TICK_MS, RACE_TIME_LIMIT_MS,
  RACE_BOT_USER_ID, RACE_BOT_NAME, TRACK_POINTS, TRACK_HALF, TRACK_BOUNDS,
  CHECKPOINTS, trackData, nearestIndex, fmtUsd,
};
