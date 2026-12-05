"use strict";
/* ================= CAR RACE v2 (online 1v1, server-authoritative) =================
   The server simulates everything (20 Hz). This client only renders:
   - a heading-up FOLLOW camera (car always points up, so LEFT/RIGHT are
     obvious), dynamic zoom, minimap and an off-screen opponent arrow;
   - 60 fps interpolation between server snapshots;
   - skid marks, smoke, dust, sparks and nitro flames;
   - HUD: lap, position + gap, timer, speed, nitro meter, wrong-way warning;
   - result card with times and a one-tap rematch.
   Controls: ◀ ▶ steer, ⚡ nitro, brake; gas is automatic (toggle).
   Keyboard: A/D or arrows steer, W/Up gas, S/Down brake, Space/Shift nitro. */
var RACE = {
  match: null, lobby: null, queued: false, track: null, _queuedStake: 0,
  _wsHooked: null, _poly: null, _bg: null, _miniBg: null, _active: false,
  held: { gas: false, brake: false, left: false, right: false, nitro: false },
  auto: true, _lastSent: '', _inputTimer: null,
  _raf: null, _lastFrame: 0, _skids: [], _parts: [],
  vis: [null, null], tgt: [null, null], _camA: null, _zoom: 1,
  _prev: null, _matchId: '', _resultTimer: null, _toastT: null, _endPlayed: false,
  _countdownShown: -1, _goShown: false, _engT: 0, _lastSkidT: [0, 0], _prevAng: [0, 0],
};
var RACE_COLORS = ['#e33d3d', '#2f8bff'];
try { var _ra = localStorage.getItem('raceAuto'); if (_ra === '0') RACE.auto = false; } catch (e) {}

function raceEl(id) { return document.getElementById(id); }
// Player names come from Telegram: never put them into innerHTML raw.
function raceEsc(t) { return String(t == null ? '' : t).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
function raceClamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
function raceAngDiff(a, b) { var d = (a - b) % (Math.PI * 2); if (d > Math.PI) d -= Math.PI * 2; if (d < -Math.PI) d += Math.PI * 2; return d; }
function raceFmtMs(ms) {
  if (!ms) return '—';
  var s = ms / 1000, m = Math.floor(s / 60);
  var r = (s - m * 60).toFixed(1);
  return m + ':' + (r.length < 4 ? '0' : '') + r;
}

/* ---------- WebSocket ---------- */
function raceHookWs() {
  var ws = (typeof PKO !== 'undefined') ? PKO.ws : null;
  if (!ws || RACE._wsHooked === ws) return;
  RACE._wsHooked = ws;
  ws.addEventListener('message', function (ev) {
    var m;
    try { m = JSON.parse(ev.data); } catch (e) { return; }
    if (m.type === 'race_state') {
      RACE.queued = false;
      RACE.match = m.match;
      if (typeof m.coins === 'number') raceCoins(m.coins);
      raceOnState(m.match);
    } else if (m.type === 'race_track') {
      RACE.track = m.track; RACE._poly = null; RACE._bg = null; RACE._miniBg = null;
    } else if (m.type === 'race_lobby') {
      RACE.lobby = m.lobbies || [];
      if (!RACE.match) raceRenderLobbyInfo();
    } else if (m.type === 'race_queued') {
      RACE.queued = true;
      if (m.stake) RACE._queuedStake = m.stake;
      if (!RACE.match) raceRenderLobby();
    } else if (m.type === 'race_dequeued') {
      RACE.queued = false;
      if (!RACE.match) raceRenderLobby();
    } else if (m.type === 'error' && RACE.queued && RACE._active) {
      RACE.queued = false;
      if (!RACE.match) raceRenderLobby();
    }
  });
}
function raceCoins(n) {
  var c = raceEl('raceCoins');
  if (c) c.textContent = fmtUsd(n);
  if (typeof pkCoins === 'function') pkCoins(n);
}
function raceSend(obj) { return (typeof pkSend === 'function') ? pkSend(obj) : false; }
function raceJoin(stake) {
  raceHookWs();
  if (!raceSend({ type: 'race_join', stake: stake })) { toast('اتصال به سرور قطع است؛ صبر کن وصل شود…'); return; }
  RACE._queuedStake = stake;
  RACE.queued = true;
  raceRenderLobby();
}
function raceLeave() {
  if (RACE.match && RACE.match.phase !== 'finished') raceSend({ type: 'race_leave' });
  raceReset();
  raceShowLobby();
}
function raceReset() {
  RACE_SND.engineStop();
  raceStopInputHeartbeat();
  if (RACE._resultTimer) { clearTimeout(RACE._resultTimer); RACE._resultTimer = null; }
  RACE.match = null; RACE.queued = false; RACE._prev = null; RACE._matchId = '';
  RACE.vis = [null, null]; RACE.tgt = [null, null]; RACE._camA = null;
  RACE._skids = []; RACE._parts = []; RACE._endPlayed = false;
  RACE._countdownShown = -1; RACE._goShown = false;
  for (var k in RACE.held) RACE.held[k] = false;
  RACE._lastSent = '';
  Array.prototype.forEach.call(document.querySelectorAll('.race-controls button'), function (b) { b.classList.remove('on'); });
  var rs = raceEl('raceResult'); if (rs) rs.classList.add('hidden');
}
function raceCancelQueue() {
  raceSend({ type: 'race_leave_queue' });
  RACE.queued = false;
  raceRenderLobby();
}

/* ---------- input ---------- */
function raceEffInput() {
  var h = RACE.held;
  return {
    gas: RACE.auto ? !h.brake : h.gas,
    brake: h.brake,
    steer: h.left && !h.right ? -1 : h.right && !h.left ? 1 : 0,
    nitro: h.nitro,
  };
}
function raceSetHeld(patch) {
  var ch = false;
  for (var k in patch) if (RACE.held[k] !== patch[k]) { RACE.held[k] = patch[k]; ch = true; }
  if (ch) raceSendInput(false);
}
function raceSendInput(force) {
  if (!RACE.match || RACE.match.phase !== 'racing') return;
  var inp = raceEffInput(), s = JSON.stringify(inp);
  if (!force && s === RACE._lastSent) return;
  RACE._lastSent = s;
  raceSend({ type: 'race_input', input: inp });
}
// Heartbeat: a dropped input message must never leave the car stuck.
function raceStartInputHeartbeat() {
  raceStopInputHeartbeat();
  RACE._inputTimer = setInterval(function () { raceSendInput(true); }, 150);
}
function raceStopInputHeartbeat() { if (RACE._inputTimer) { clearInterval(RACE._inputTimer); RACE._inputTimer = null; } }
function raceBindHold(id, key) {
  var el = raceEl(id);
  if (!el) return;
  var on = function (e) { if (e) e.preventDefault(); RACE_SND.ensure(); el.classList.add('on'); var p = {}; p[key] = true; raceSetHeld(p); };
  var off = function (e) { if (e) e.preventDefault(); el.classList.remove('on'); var p = {}; p[key] = false; raceSetHeld(p); };
  el.addEventListener('pointerdown', on);
  el.addEventListener('pointerup', off);
  el.addEventListener('pointerleave', off);
  el.addEventListener('pointercancel', off);
  el.addEventListener('contextmenu', function (e) { e.preventDefault(); });
}
function raceApplyAuto() {
  var b = raceEl('raceAutoBtn'), g = raceEl('raceGas');
  if (b) { b.classList.toggle('on', RACE.auto); b.textContent = '⚙️ گاز خودکار: ' + (RACE.auto ? 'روشن' : 'خاموش'); }
  if (g) g.classList.toggle('hidden', RACE.auto);
}

/* ---------- lobby ---------- */
function raceRenderLobby() {
  var lobby = raceEl('raceLobby'), game = raceEl('raceGame');
  if (lobby) lobby.classList.remove('hidden');
  if (game) game.classList.add('hidden');
  raceStopRaf();
  RACE_SND.engineStop();
  var q = raceEl('raceQueueBox'), st = raceEl('raceStakes'), info = raceEl('raceLobbyInfo');
  if (q) q.classList.toggle('hidden', !RACE.queued);
  if (st) st.classList.toggle('dis', !!RACE.queued);
  if (info) info.classList.toggle('hidden', !!RACE.queued);
  if (st) Array.prototype.forEach.call(st.querySelectorAll('.race-stake'), function (b) {
    b.classList.toggle('sel', RACE.queued && +b.getAttribute('data-stake') === RACE._queuedStake);
  });
  raceRenderLobbyInfo();
}
function raceRenderLobbyInfo() {
  if (!RACE.lobby) return;
  RACE.lobby.forEach(function (l) {
    var e = document.querySelector('[data-live="' + l.stake + '"]');
    if (!e) return;
    e.textContent = l.waiting ? faNum(l.waiting) + ' در صف' : (l.playing ? faNum(l.playing) + ' مسابقه' : 'آماده');
  });
}
function raceShowLobby() { raceRenderLobby(); }

/* ---------- geometry ---------- */
function raceTrackPoly(extra) {
  var key = '_poly' + (extra || 0);
  if (RACE[key]) return RACE[key];
  var t = RACE.track;
  if (!t || !t.points || t.points.length < 10) return null;
  var pts = t.points, n = pts.length, left = [], right = [], len = 0;
  for (var i = 0; i < n; i++) {
    var p = pts[i], q = pts[(i + 1) % n], r = pts[(i - 1 + n) % n];
    var tx = q[0] - r[0], ty = q[1] - r[1], tl = Math.hypot(tx, ty) || 1;
    var nx = -ty / tl, ny = tx / tl;
    var h = ((t.half && t.half[i] != null) ? t.half[i] : 70) + (extra || 0);
    left.push([p[0] + nx * h, p[1] + ny * h]);
    right.push([p[0] - nx * h, p[1] - ny * h]);
    len += Math.hypot(q[0] - p[0], q[1] - p[1]);
  }
  RACE._ptLen = len / n;
  RACE[key] = { left: left, right: right, n: n };
  return RACE[key];
}
function raceRand(seed) { // mulberry32
  var a = seed >>> 0;
  return function () { a |= 0; a = a + 0x6D2B79F5 | 0; var t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
function raceRing(ctx, edge) {
  ctx.beginPath(); ctx.moveTo(edge[0][0], edge[0][1]);
  for (var i = 1; i < edge.length; i++) ctx.lineTo(edge[i][0], edge[i][1]);
  ctx.closePath();
}
// Ribbon fill: left edge forward, right edge backward as ONE polygon is
// wrong for a closed loop (it would self-join), so we fill the band as
// many small quads — robust and cheap (built once into the bg bitmap).
function raceFillRibbon(ctx, poly, color) {
  ctx.fillStyle = color; ctx.strokeStyle = color; ctx.lineWidth = 1.2; ctx.lineJoin = 'round';
  for (var i = 0; i < poly.n; i++) {
    var j = (i + 1) % poly.n;
    ctx.beginPath();
    ctx.moveTo(poly.left[i][0], poly.left[i][1]); ctx.lineTo(poly.left[j][0], poly.left[j][1]);
    ctx.lineTo(poly.right[j][0], poly.right[j][1]); ctx.lineTo(poly.right[i][0], poly.right[i][1]);
    ctx.closePath(); ctx.fill(); ctx.stroke();
  }
}
function raceDashEdge(ctx, edge, color, w, dash, off) {
  raceRing(ctx, edge);
  ctx.strokeStyle = color; ctx.lineWidth = w; ctx.setLineDash(dash); ctx.lineDashOffset = off || 0; ctx.stroke(); ctx.setLineDash([]);
}
function raceTangent(i) {
  var pts = RACE.track.points, n = pts.length;
  var a = pts[(i + 1) % n], b = pts[(i - 1 + n) % n];
  var tl = Math.hypot(a[0] - b[0], a[1] - b[1]) || 1;
  return [(a[0] - b[0]) / tl, (a[1] - b[1]) / tl];
}
function raceNearestIdx(x, y) {
  var pts = RACE.track.points, best = 0, bd = 1e18;
  for (var i = 0; i < pts.length; i++) { var dx = pts[i][0] - x, dy = pts[i][1] - y, d = dx * dx + dy * dy; if (d < bd) { bd = d; best = i; } }
  return { idx: best, dist: Math.sqrt(bd) };
}

// The static world (grass, trees, run-off, asphalt, curbs, start line,
// pads) is drawn ONCE into an offscreen bitmap; each frame only blits it.
function raceBuildBg() {
  var t = RACE.track; if (!t) return null;
  var W = t.bounds.w, H = t.bounds.h;
  var cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  var c = cv.getContext('2d'), rnd = raceRand(20261204), i, p;
  // Grass with mow stripes and speckles.
  c.fillStyle = '#1f6a35'; c.fillRect(0, 0, W, H);
  for (i = 0; i < W; i += 120) { c.fillStyle = (i / 120) % 2 ? 'rgba(255,255,255,0.035)' : 'rgba(0,0,0,0.05)'; c.fillRect(i, 0, 120, H); }
  for (i = 0; i < 2600; i++) { c.fillStyle = rnd() < 0.5 ? 'rgba(10,50,20,0.35)' : 'rgba(120,200,100,0.18)'; c.fillRect(rnd() * W, rnd() * H, 2 + rnd() * 3, 2 + rnd() * 3); }
  var pad = raceTrackPoly(0), run = raceTrackPoly(20), outer = raceTrackPoly(34);
  // Trees / bushes, kept clear of the road.
  var trees = [];
  for (i = 0; i < 700 && trees.length < 150; i++) {
    var tx = rnd() * W, ty = rnd() * H, nd = raceNearestIdx(tx, ty);
    var hw = (t.half && t.half[nd.idx]) || 70;
    if (nd.dist < hw + 85) continue;
    trees.push([tx, ty, 16 + rnd() * 20]);
  }
  trees.forEach(function (q) { c.fillStyle = 'rgba(0,0,0,0.28)'; c.beginPath(); c.arc(q[0] + 6, q[1] + 8, q[2], 0, 7); c.fill(); });
  // Barrier shadow + gravel run-off + asphalt.
  c.save(); c.shadowColor = 'rgba(0,0,0,0.55)'; c.shadowBlur = 26; raceFillRibbon(c, outer, '#2a2e36'); c.restore();
  raceFillRibbon(c, run, '#b79a5f');
  raceFillRibbon(c, pad, '#363c48');
  // Asphalt grain + darker racing line.
  c.save(); raceClipRibbon(c, pad);
  for (i = 0; i < 2200; i++) { c.fillStyle = rnd() < 0.5 ? 'rgba(255,255,255,0.035)' : 'rgba(0,0,0,0.1)'; c.fillRect(rnd() * W, rnd() * H, 2, 2); }
  c.restore();
  var pts = t.points;
  c.beginPath(); pts.forEach(function (q, k) { if (k) c.lineTo(q[0], q[1]); else c.moveTo(q[0], q[1]); }); c.closePath();
  c.strokeStyle = 'rgba(0,0,0,0.12)'; c.lineWidth = 42; c.lineJoin = 'round'; c.stroke();
  c.strokeStyle = 'rgba(255,255,255,0.3)'; c.lineWidth = 3; c.setLineDash([20, 28]); c.stroke(); c.setLineDash([]);
  // Kerbs: red/white blocks on both edges + solid white line inside.
  raceDashEdge(c, pad.left, '#e23a3a', 9, [24, 24], 0); raceDashEdge(c, pad.left, '#f4f4f4', 9, [24, 24], 24);
  raceDashEdge(c, pad.right, '#e23a3a', 9, [24, 24], 0); raceDashEdge(c, pad.right, '#f4f4f4', 9, [24, 24], 24);
  // Tyre wall around the outer run-off.
  raceDashEdge(c, outer.left, '#15161b', 7, [10, 5], 0); raceDashEdge(c, outer.right, '#15161b', 7, [10, 5], 0);
  // Start / finish line.
  var p0 = pts[0], tg = raceTangent(0), ux = tg[0], uy = tg[1], nx = -uy, ny = ux, h0 = (t.half && t.half[0]) || 70, sq = 10, cols = Math.round(h0 * 2 / sq);
  for (var r = 0; r < 2; r++) for (var cc = 0; cc < cols; cc++) {
    c.save(); c.translate(p0[0] - nx * h0 + nx * cc * sq, p0[1] - ny * h0 + ny * cc * sq); c.rotate(Math.atan2(uy, ux));
    c.fillStyle = (r + cc) % 2 ? '#fff' : '#111'; c.fillRect(r * sq - sq, 0, sq, sq); c.restore();
  }
  // Trees on top of the ground layer.
  trees.forEach(function (q) {
    var g = c.createRadialGradient(q[0] - q[2] * 0.3, q[1] - q[2] * 0.3, 2, q[0], q[1], q[2]);
    g.addColorStop(0, '#4fa24a'); g.addColorStop(1, '#14501f');
    c.fillStyle = g; c.beginPath(); c.arc(q[0], q[1], q[2], 0, 7); c.fill();
  });
  // World border wall.
  c.strokeStyle = '#15161b'; c.lineWidth = 14; c.strokeRect(0, 0, W, H);
  return cv;
}
function raceClipRibbon(ctx, poly) {
  // Clip to the band by uniting all quads into one path.
  ctx.beginPath();
  for (var i = 0; i < poly.n; i++) {
    var j = (i + 1) % poly.n;
    ctx.moveTo(poly.left[i][0], poly.left[i][1]); ctx.lineTo(poly.left[j][0], poly.left[j][1]);
    ctx.lineTo(poly.right[j][0], poly.right[j][1]); ctx.lineTo(poly.right[i][0], poly.right[i][1]); ctx.closePath();
  }
  ctx.clip('nonzero');
}
function raceBuildMini() {
  var t = RACE.track; if (!t) return null;
  var cv = document.createElement('canvas'); cv.width = 120; cv.height = 84;
  var c = cv.getContext('2d'), sx = 108 / t.bounds.w, sy = 72 / t.bounds.h, s = Math.min(sx, sy);
  var ox = (120 - t.bounds.w * s) / 2, oy = (84 - t.bounds.h * s) / 2;
  c.translate(ox, oy); c.scale(s, s);
  c.beginPath(); t.points.forEach(function (q, k) { if (k) c.lineTo(q[0], q[1]); else c.moveTo(q[0], q[1]); }); c.closePath();
  c.lineJoin = 'round'; c.strokeStyle = 'rgba(0,0,0,0.6)'; c.lineWidth = 170; c.stroke();
  c.strokeStyle = '#8c93a6'; c.lineWidth = 120; c.stroke();
  var pd = (t.pads || []);
  c.fillStyle = '#4be07f'; pd.forEach(function (q) { c.beginPath(); c.arc(q[0], q[1], 55, 0, 7); c.fill(); });
  var a = t.points[0]; c.fillStyle = '#fff'; c.fillRect(a[0] - 18, a[1] - 90, 36, 180);
  return { cv: cv, s: s, ox: ox, oy: oy };
}

/* ---------- state from the server ---------- */
function raceOnState(m) {
  if (!m) return;
  var lobby = raceEl('raceLobby'), game = raceEl('raceGame');
  if (lobby) lobby.classList.add('hidden');
  if (game) game.classList.remove('hidden');
  if (m.matchId !== RACE._matchId) {           // a new match
    var keep = RACE.track;
    raceResetMatchVisuals();
    RACE._matchId = m.matchId; RACE.track = keep;
  }
  var now = performance.now();
  for (var i = 0; i < 2; i++) {
    var p = m.players[i]; if (!p || !p.car) continue;
    RACE.tgt[i] = { x: p.car.x, y: p.car.y, a: p.car.angle, sp: p.car.speed, t: now };
    if (!RACE.vis[i]) RACE.vis[i] = { x: p.car.x, y: p.car.y, a: p.car.angle, sp: p.car.speed };
  }
  raceUpdateHud(m);
  raceUpdateCountdown(m);
  raceEvents(m);
  raceStartRaf();
}
function raceResetMatchVisuals() {
  RACE._skids = []; RACE._parts = []; RACE.vis = [null, null]; RACE.tgt = [null, null]; RACE._camA = null; RACE._prev = null;
  RACE._endPlayed = false; RACE._countdownShown = -1; RACE._goShown = false;
  if (RACE._resultTimer) { clearTimeout(RACE._resultTimer); RACE._resultTimer = null; }
  var rs = raceEl('raceResult'); if (rs) rs.classList.add('hidden');
}
function raceRank(m) {
  var me = m.players[m.myIdx], op = m.players[1 - m.myIdx];
  if (!me || !op) return { first: true, gapM: 0 };
  var first;
  if (m.phase === 'finished' && m.winner >= 0) first = m.winner === m.myIdx;
  else if (me.finished && !op.finished) first = true;
  else if (op.finished && !me.finished) first = false;
  else first = me.car.progress >= op.car.progress;
  var gapM = Math.round(Math.abs(me.car.progress - op.car.progress) * (RACE._ptLen || 25) / 10);
  return { first: first, gapM: gapM };
}
function raceUpdateHud(m) {
  var me = m.players[m.myIdx];
  if (!me || !me.car) return;
  var c = me.car;
  raceEl('raceLap').textContent = faNum(Math.min(m.laps, c.lap + 1)) + '/' + faNum(m.laps);
  raceEl('raceSpeed').textContent = Math.round(Math.abs(c.speed) * 0.36);
  var rk = raceRank(m), pill = raceEl('racePosPill');
  raceEl('racePos').textContent = rk.first ? '۱ام 🥇' : '۲ام';
  raceEl('raceGap').textContent = rk.gapM > 1 ? (rk.first ? faNum(rk.gapM) + ' م جلوتر' : faNum(rk.gapM) + ' م عقب‌تر') : 'شانه به شانه';
  pill.classList.toggle('lead', rk.first); pill.classList.toggle('trail', !rk.first);
  var s = Math.max(0, Math.ceil(m.timeLeftMs / 1000));
  raceEl('raceTime').textContent = faNum(Math.floor(s / 60)) + ':' + faNum(String(s % 60).padStart(2, '0'));
  var nb = document.querySelector('.race-nitro');
  raceEl('raceNitroFill').style.width = raceClamp(c.nitro, 0, 100) + '%';
  nb.classList.toggle('burn', !!c.nitroOn || !!c.boost);
  nb.classList.toggle('ready', !c.nitroOn && c.nitro >= 15);
  raceEl('raceNitroTxt').textContent = c.nitroOn ? '🔥 نیترو' : c.boost ? '🟩 پد شتاب' : c.nitro >= 100 ? '⚡ پر!' : '⚡ نیترو';
  var nbtn = raceEl('raceNitro');
  nbtn.classList.toggle('charged', c.nitro >= 15); nbtn.classList.toggle('empty', c.nitro < 15 && !c.nitroOn);
  raceEl('raceWarn').classList.toggle('hidden', !(c.wrongWay && m.phase === 'racing'));
  var bn = raceEl('raceBanner');
  if (m.phase === 'racing' && m.graceLeftMs > 0 && !me.finished) { bn.textContent = '🏁 حریف تمام کرد! ' + faNum(Math.ceil(m.graceLeftMs / 1000)) + ' ثانیه وقت داری'; bn.classList.remove('hidden'); }
  else if (m.phase === 'racing' && me.finished) { bn.textContent = '🏁 تمام کردی! منتظر حریف…'; bn.classList.remove('hidden'); }
  else bn.classList.add('hidden');
}
function raceToast(txt, kind) {
  var el = raceEl('raceToast'); if (!el) return;
  el.textContent = txt; el.className = 'race-toast ' + (kind || '');
  void el.offsetWidth; el.classList.add('pop');
  clearTimeout(RACE._toastT); RACE._toastT = setTimeout(function () { el.classList.add('hidden'); }, 1100);
}
function raceUpdateCountdown(m) {
  var cd = raceEl('raceCountdown'), tip = raceEl('raceTip');
  if (m.phase === 'countdown') {
    var n = Math.ceil(m.countdownMs / 1000);
    tip.classList.remove('hidden');
    if (n !== RACE._countdownShown && n > 0) {
      RACE._countdownShown = n; cd.textContent = faNum(n);
      cd.classList.remove('hidden', 'pop'); void cd.offsetWidth; cd.classList.add('pop');
      RACE_SND.countBeep(false);
    }
  } else if (m.phase === 'racing' && !RACE._goShown) {
    RACE._goShown = true; RACE._countdownShown = -1;
    cd.textContent = 'برو!'; cd.classList.remove('hidden', 'pop'); void cd.offsetWidth; cd.classList.add('pop');
    RACE_SND.countBeep(true);
    setTimeout(function () { cd.classList.add('hidden'); tip.classList.add('hidden'); }, 900);
    RACE_SND.engineStart(); raceStartInputHeartbeat(); raceSendInput(true);
  } else if (m.phase === 'finished') {
    cd.classList.add('hidden'); tip.classList.add('hidden');
    RACE_SND.engineStop(); raceStopInputHeartbeat();
  }
}
// Edge-triggered events: sounds, toasts, particles; then the result card.
function raceEvents(m) {
  var me = m.players[m.myIdx], pv = RACE._prev;
  if (m.phase === 'racing' && me && me.car) {
    var c = me.car, now = Date.now();
    if (now - RACE._engT > 90) { RACE._engT = now; RACE_SND.setEngine(Math.min(1, Math.abs(c.speed) / 420), RACE.held.brake ? false : (RACE.auto || RACE.held.gas), c.boost); }
    if (pv) {
      if (c.nitroOn && !pv.nitroOn) { RACE_SND.nitro(); raceToast('⚡ نیترو!', 'nitro'); }
      else if (c.boost && !pv.boost && !c.nitroOn) { RACE_SND.pad(); raceToast('🟩 پد شتاب!', 'pad'); }
      if (c.draft && !pv.draft) { RACE_SND.draft(); raceToast('🌀 دنباله‌روی', 'nitro'); }
      if (c.crashed && !pv.crashed) { RACE_SND.crash(); raceSparks(RACE.vis[m.myIdx] || c, 14); }
      if (c.wrongWay && !pv.wrongWay) RACE_SND.wrong();
      if (c.lap > pv.lap) { RACE_SND.lap(); raceToast(c.lap >= m.laps ? '🏁 خط پایان!' : '✅ دور ' + faNum(c.lap) + ' تمام شد', 'lap'); }
      else if (c.checkpoint !== pv.checkpoint) RACE_SND.checkpoint();
    }
    RACE._prev = { nitroOn: c.nitroOn, boost: c.boost, draft: c.draft, crashed: c.crashed, wrongWay: c.wrongWay, lap: c.lap, checkpoint: c.checkpoint };
  }
  var op = m.players[1 - m.myIdx];
  if (op && op.car && m.phase === 'racing') { var oc = op.car; if (oc.crashed && !RACE._oppCrash) raceSparks(RACE.vis[1 - m.myIdx] || oc, 8); RACE._oppCrash = oc.crashed; }
  if (m.phase === 'finished' && !RACE._endPlayed) {
    RACE._endPlayed = true;
    if (m.winner === m.myIdx) RACE_SND.win(); else if (m.winner >= 0) RACE_SND.lose();
    RACE._resultTimer = setTimeout(function () { raceShowResult(RACE.match); }, 1100);
  }
}
function raceShowResult(m) {
  if (!m || m.phase !== 'finished') return;
  var me = m.players[m.myIdx], op = m.players[1 - m.myIdx];
  var card = document.querySelector('.race-res-card'), win = m.winner === m.myIdx, draw = m.winner === -2;
  card.classList.toggle('lose', !win && !draw);
  card.classList.toggle('draw', draw); /* a draw is neither win nor loss:
    without this the v9 CSS rule .race-res-card:not(.lose) paints the
    card green while the title says "مساوی". (v10 integration, 2026-12-05) */
  raceEl('raceResIco').textContent = draw ? '🤝' : win ? '🏆' : '🏁';
  raceEl('raceResTitle').textContent = draw ? 'مساوی' : win ? 'بردی!' : 'باختی';
  raceEl('raceResSub').textContent = draw ? 'ورودی‌ات برگشت' : win ? '+' + fmtUsd(m.pot) + ' به حسابت اضافه شد' : 'برنده: ' + (op ? op.name : '') + ' · ' + fmtUsd(m.stake) + ' از دست رفت';
  var rows = '<span class="h"></span><span class="h">تو</span><span class="h">' + raceEsc(op ? op.name : 'حریف') + '</span>';
  rows += '<span>زمان کل</span><b>' + (me.finished ? raceFmtMs(me.finishMs) : '—') + '</b><b>' + (op && op.finished ? raceFmtMs(op.finishMs) : '—') + '</b>';
  rows += '<span>بهترین دور</span><b>' + raceFmtMs(me.bestLap) + '</b><b>' + raceFmtMs(op ? op.bestLap : 0) + '</b>';
  rows += '<span>دور تمام‌شده</span><b>' + Math.min(m.laps, me.car ? me.car.lap : 0) + '</b><b>' + Math.min(m.laps, op && op.car ? op.car.lap : 0) + '</b>';
  raceEl('raceResStats').innerHTML = rows;
  var rb = raceEl('raceRematch'); rb.textContent = 'مسابقه‌ی دوباره (' + fmtUsd(m.stake) + ')';
  raceEl('raceResult').classList.remove('hidden');
}

/* ---------- particles ---------- */
function raceSparks(pos, n) {
  for (var i = 0; i < n; i++) {
    var a = Math.random() * 6.28, v = 80 + Math.random() * 200;
    RACE._parts.push({ x: pos.x, y: pos.y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, life: 0.35 + Math.random() * 0.3, max: 0.6, r: 2 + Math.random() * 2, c: '255,200,80', g: 1 });
  }
}
function racePart(x, y, vx, vy, life, r, color, grow) {
  if (RACE._parts.length > 260) RACE._parts.shift();
  RACE._parts.push({ x: x, y: y, vx: vx, vy: vy, life: life, max: life, r: r, c: color, grow: grow || 0 });
}
function raceCarFx(i, dt, now, m) {
  var v = RACE.vis[i], p = m.players[i], tg = RACE.tgt[i];
  if (!v || !p || !p.car) return;
  var c = p.car, cs = Math.cos(v.a), sn = Math.sin(v.a), rx = v.x - cs * 26, ry = v.y - sn * 26;
  // angular speed → drifting
  var da = raceAngDiff(v.a, RACE._prevAng[i]) / Math.max(dt, 0.001); RACE._prevAng[i] = v.a;
  var drifting = Math.abs(da) > 1.7 && Math.abs(c.speed) > 230;
  if (m.phase !== 'racing') return;
  if (drifting || (c.offTrack && Math.abs(c.speed) > 60)) {
    if (now - RACE._lastSkidT[i] > 45) {
      RACE._lastSkidT[i] = now;
      if (!c.offTrack) {
        for (var s = -1; s <= 1; s += 2) RACE._skids.push({ x: v.x - cs * 16 - sn * 12 * s, y: v.y - sn * 16 + cs * 12 * s, a: v.a, t: now });
        if (RACE._skids.length > 260) RACE._skids.splice(0, RACE._skids.length - 260);
        racePart(rx, ry, (Math.random() - .5) * 30, (Math.random() - .5) * 30, 0.6, 7, '230,230,230', 14);
        if (i === m.myIdx) RACE_SND.skid();
      } else racePart(rx, ry, (Math.random() - .5) * 40, (Math.random() - .5) * 40, 0.55, 6, '120,90,50', 16);
    }
  }
  if (c.boost) {
    var col = c.nitroOn ? '90,200,255' : '255,210,80';
    racePart(rx, ry, -cs * 120 + (Math.random() - .5) * 40, -sn * 120 + (Math.random() - .5) * 40, 0.3, 7, col, -14);
    racePart(rx - cs * 6, ry - sn * 6, -cs * 90, -sn * 90, 0.22, 5, '255,255,255', -12);
  }
  if (c.draft && i === m.myIdx) racePart(v.x + cs * 40 + (Math.random() - .5) * 60, v.y + sn * 40 + (Math.random() - .5) * 60, -cs * 200, -sn * 200, 0.3, 2, '255,255,255', 0);
}

/* ---------- render loop ---------- */
function raceStartRaf() { if (RACE._raf || !RACE._active) return; RACE._lastFrame = performance.now(); RACE._raf = requestAnimationFrame(raceFrame); }
function raceStopRaf() { if (RACE._raf) { cancelAnimationFrame(RACE._raf); RACE._raf = null; } }
function raceFrame(ts) {
  RACE._raf = null;
  var m = RACE.match;
  if (!m || !RACE._active) return;
  var dt = raceClamp((ts - RACE._lastFrame) / 1000, 0.001, 0.1); RACE._lastFrame = ts;
  try { raceDrawFrame(m, dt, ts); } catch (e) { if (!RACE._errShown) { RACE._errShown = true; console.error('race draw', e); } }
  RACE._raf = requestAnimationFrame(raceFrame);
}
function raceDrawFrame(m, dt, now) {
  var cv = raceEl('raceCanvas'), wrap = raceEl('raceTrackWrap');
  if (!cv || !wrap || !RACE.track) return;
  var w = wrap.clientWidth, h = wrap.clientHeight; if (!w || !h) return;
  var dpr = Math.min(2, window.devicePixelRatio || 1);
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  if (!RACE._bg) { raceTrackPoly(0); RACE._bg = raceBuildBg(); }
  var ctx = cv.getContext('2d');
  // Interpolate (with a little dead-reckoning) toward the latest snapshot.
  for (var i = 0; i < 2; i++) {
    var tg = RACE.tgt[i], v = RACE.vis[i]; if (!tg || !v) continue;
    var age = Math.min(0.12, (now - tg.t) / 1000), px = tg.x + Math.cos(tg.a) * tg.sp * age, py = tg.y + Math.sin(tg.a) * tg.sp * age;
    var k = Math.min(1, dt * 14);
    if (Math.hypot(px - v.x, py - v.y) > 160) { v.x = px; v.y = py; v.a = tg.a; }
    else { v.x += (px - v.x) * k; v.y += (py - v.y) * k; v.a += raceAngDiff(tg.a, v.a) * Math.min(1, dt * 16); }
    v.sp = tg.sp;
    raceCarFx(i, dt, now, m);
  }
  var me = RACE.vis[m.myIdx]; if (!me) return;
  var mc = m.players[m.myIdx].car;
  if (RACE._camA == null) RACE._camA = me.a;
  RACE._camA += raceAngDiff(me.a, RACE._camA) * Math.min(1, dt * 5);
  var sp01 = raceClamp(Math.abs(mc.speed) / 420, 0, 1);
  var zTarget = (w / 520) * (1 - 0.2 * sp01) * (mc.boost ? 0.93 : 1);
  zTarget = raceClamp(zTarget, 0.55, 1.5);
  RACE._zoom += (zTarget - RACE._zoom) * Math.min(1, dt * 3);
  var z = RACE._zoom, ax = w / 2, ay = h * 0.68;
  var cx = me.x + Math.cos(RACE._camA) * 0, cy = me.y + Math.sin(RACE._camA) * 0;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#10311a'; ctx.fillRect(0, 0, w, h);
  var rot = -RACE._camA - Math.PI / 2;
  ctx.translate(ax, ay); ctx.scale(z, z); ctx.rotate(rot); ctx.translate(-cx, -cy);
  ctx.drawImage(RACE._bg, 0, 0);
  raceDrawPads(ctx, now);
  // Skid marks, batched into two strokes (young / fading) instead of one
  // save/restore per mark: the old version did up to 260 canvas state
  // changes per frame, the single biggest per-frame cost on a phone.
  // A skid is a 14x5 rect at an angle, drawn here as a thick line segment.
  ctx.lineCap = 'round';
  for (var bk = 0; bk < 2; bk++) {
    ctx.strokeStyle = bk ? 'rgba(17,17,17,0.18)' : 'rgba(17,17,17,0.5)';
    ctx.lineWidth = 5;
    ctx.beginPath();
    for (var s = 0; s < RACE._skids.length; s++) {
      var sk = RACE._skids[s], age2 = (now - sk.t) / 7000; if (age2 >= 1) continue;
      if ((age2 >= 0.5 ? 1 : 0) !== bk) continue;
      var cs2 = Math.cos(sk.a) * 7, sn2 = Math.sin(sk.a) * 7;
      ctx.moveTo(sk.x - cs2, sk.y - sn2); ctx.lineTo(sk.x + cs2, sk.y + sn2);
    }
    ctx.stroke();
  }
  // Cars: opponent first.
  var order = m.myIdx === 0 ? [1, 0] : [0, 1];
  for (var j = 0; j < 2; j++) {
    var ii = order[j], vv = RACE.vis[ii], pp = m.players[ii];
    if (vv && pp && pp.car) raceDrawCar(ctx, vv, pp.car, RACE_COLORS[ii], ii === m.myIdx, now);
  }
  // Particles.
  for (var q = RACE._parts.length - 1; q >= 0; q--) {
    var pt = RACE._parts[q]; pt.life -= dt;
    if (pt.life <= 0) { RACE._parts.splice(q, 1); continue; }
    pt.x += pt.vx * dt; pt.y += pt.vy * dt; if (pt.g) { pt.vx *= 0.97; pt.vy *= 0.97; }
    var al = pt.life / pt.max, rr = Math.max(0.5, pt.r + (pt.grow || 0) * (1 - al));
    ctx.fillStyle = 'rgba(' + pt.c + ',' + (al * 0.7).toFixed(3) + ')';
    ctx.beginPath(); ctx.arc(pt.x, pt.y, rr, 0, 6.3); ctx.fill();
  }
  // Opponent name tag (kept upright).
  var oi = 1 - m.myIdx, ov = RACE.vis[oi], op = m.players[oi];
  if (ov && op && Math.hypot(ov.x - me.x, ov.y - me.y) > 95) {
    ctx.save(); ctx.translate(ov.x, ov.y); ctx.rotate(-rot);
    ctx.font = 'bold ' + Math.round(12 / z) + 'px Tahoma, sans-serif'; ctx.textAlign = 'center';
    ctx.lineWidth = 3 / z; ctx.strokeStyle = 'rgba(0,0,0,.75)'; ctx.fillStyle = '#fff';
    ctx.strokeText(op.name, 0, -44 / z * 0.9 - 6); ctx.fillText(op.name, 0, -44 / z * 0.9 - 6);
    ctx.restore();
  }
  // Screen-space overlays.
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (ov) raceDrawOppArrow(ctx, ov, me, rot, z, ax, ay, w, h, RACE_COLORS[oi]);
  raceDrawMini(m);
}
function raceDrawPads(ctx, now) {
  var pads = RACE.track.pads || [], pulse = 0.55 + 0.45 * Math.sin(now / 180);
  if (!RACE._padIdx) RACE._padIdx = pads.map(function (p) { return raceNearestIdx(p[0], p[1]).idx; });
  for (var i = 0; i < pads.length; i++) {
    var p = pads[i], tg = raceTangent(RACE._padIdx[i]);
    ctx.save(); ctx.translate(p[0], p[1]); ctx.rotate(Math.atan2(tg[1], tg[0]));
    // No shadowBlur: on a phone WebView it is the most expensive canvas op
    // and the pads are redrawn every frame (5 pads x a blur pass). The
    // pulse (alpha) alone still reads as a glowing pad; the bright border
    // keeps its edge.
    ctx.globalAlpha = 0.75 + 0.25 * pulse;
    ctx.fillStyle = 'rgba(20,120,60,0.9)'; ctx.fillRect(-30, -22, 60, 44);
    ctx.strokeStyle = 'rgba(150,255,180,' + (0.5 + 0.5 * pulse) + ')'; ctx.lineWidth = 4; ctx.lineJoin = 'round';
    ctx.strokeRect(-30, -22, 60, 44);
    for (var k = -1; k <= 1; k++) { ctx.beginPath(); ctx.moveTo(k * 16 - 7, -13); ctx.lineTo(k * 16 + 6, 0); ctx.lineTo(k * 16 - 7, 13); ctx.stroke(); }
    ctx.restore();
  }
}
function raceRR(ctx, x, y, w, h, r) {
  ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
function raceDrawCar(ctx, v, car, color, isMe, now) {
  var K = 1.3;
  ctx.save(); ctx.translate(v.x, v.y);
  if (isMe) { // pulsing ground ring
    ctx.strokeStyle = 'rgba(242,210,122,' + (0.55 + 0.25 * Math.sin(now / 200)).toFixed(2) + ')'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.arc(0, 0, 40, 0, 6.3); ctx.stroke();
  }
  ctx.rotate(v.a);
  // shadow
  ctx.fillStyle = 'rgba(0,0,0,.38)'; ctx.beginPath(); ctx.ellipse(3, 5, 25 * K, 13 * K, 0, 0, 6.3); ctx.fill();
  // headlight cone for me (gradient cached: it is the same every frame,
  // and creating a gradient per frame is a known mobile cost — the stops
  // are added only once, at creation, never per frame).
  if (isMe) {
    if (!RACE._headGrad) { RACE._headGrad = ctx.createLinearGradient(20 * K, 0, 150, 0); RACE._headGrad.addColorStop(0, 'rgba(255,240,180,.28)'); RACE._headGrad.addColorStop(1, 'rgba(255,240,180,0)'); }
    ctx.fillStyle = RACE._headGrad; ctx.beginPath(); ctx.moveTo(20 * K, -6); ctx.lineTo(150, -46); ctx.lineTo(150, 46); ctx.lineTo(20 * K, 6); ctx.closePath(); ctx.fill();
  }
  // wheels
  ctx.fillStyle = '#0c0c10';
  [[-14, -12.5], [-14, 12.5], [13, -12.5], [13, 12.5]].forEach(function (w) { raceRR(ctx, w[0] * K - 5 * K, w[1] * K - 3 * K, 10 * K, 6 * K, 2); ctx.fill(); });
  // body — the gradient is the same every frame for a given colour, so it
  // is cached per colour instead of allocated per car per frame.
  var bg = RACE._carGrads && RACE._carGrads[color];
  if (!bg) { bg = ctx.createLinearGradient(0, -12 * K, 0, 12 * K); bg.addColorStop(0, '#fff'); bg.addColorStop(0.15, color); bg.addColorStop(1, '#000'); (RACE._carGrads = RACE._carGrads || {})[color] = bg; }
  ctx.fillStyle = color; raceRR(ctx, -22 * K, -10 * K, 44 * K, 20 * K, 8 * K); ctx.fill();
  ctx.globalAlpha = 0.35; ctx.fillStyle = bg; raceRR(ctx, -22 * K, -10 * K, 44 * K, 20 * K, 8 * K); ctx.fill(); ctx.globalAlpha = 1;
  ctx.strokeStyle = 'rgba(255,255,255,.7)'; ctx.lineWidth = 1.5; raceRR(ctx, -22 * K, -10 * K, 44 * K, 20 * K, 8 * K); ctx.stroke();
  // stripe, cockpit, windshield
  ctx.fillStyle = 'rgba(255,255,255,.85)'; ctx.fillRect(-20 * K, -1.5 * K, 40 * K, 3 * K);
  ctx.fillStyle = 'rgba(10,14,24,.9)'; raceRR(ctx, -6 * K, -7 * K, 15 * K, 14 * K, 5 * K); ctx.fill();
  ctx.fillStyle = 'rgba(150,200,255,.6)'; raceRR(ctx, 4 * K, -6 * K, 6 * K, 12 * K, 3 * K); ctx.fill();
  // rear wing + lights
  ctx.fillStyle = '#15151c'; ctx.fillRect(-25 * K, -11 * K, 4 * K, 22 * K);
  ctx.fillStyle = '#ffeeb0'; ctx.fillRect(19 * K, -8 * K, 3 * K, 4 * K); ctx.fillRect(19 * K, 4 * K, 3 * K, 4 * K);
  var braking = isMe ? RACE.held.brake : false;
  ctx.fillStyle = braking ? '#ff2a2a' : '#8a1818'; ctx.fillRect(-23 * K, -8 * K, 2 * K, 4 * K); ctx.fillRect(-23 * K, 4 * K, 2 * K, 4 * K);
  if (braking) { ctx.fillStyle = 'rgba(255,40,40,.35)'; ctx.beginPath(); ctx.arc(-26 * K, 0, 14, 0, 6.3); ctx.fill(); }
  // flame
  if (car.boost) {
    var fl = 18 + Math.random() * 14, fg = ctx.createLinearGradient(-25 * K, 0, -25 * K - fl * 1.6, 0);
    fg.addColorStop(0, car.nitroOn ? 'rgba(160,230,255,.95)' : 'rgba(255,230,120,.95)'); fg.addColorStop(1, 'rgba(255,120,0,0)');
    ctx.fillStyle = fg; ctx.beginPath(); ctx.moveTo(-25 * K, -6); ctx.lineTo(-25 * K - fl * 1.6, 0); ctx.lineTo(-25 * K, 6); ctx.closePath(); ctx.fill();
  }
  ctx.restore();
}
function raceDrawOppArrow(ctx, ov, me, rot, z, ax, ay, w, h, color) {
  var dx = ov.x - me.x, dy = ov.y - me.y, cs = Math.cos(rot), sn = Math.sin(rot);
  var sx = ax + z * (dx * cs - dy * sn), sy = ay + z * (dx * sn + dy * cs);
  if (sx > 18 && sx < w - 18 && sy > 60 && sy < h - 30) return;
  var ex = raceClamp(sx, 22, w - 22), ey = raceClamp(sy, 62, h - 34), ang = Math.atan2(sy - ey, sx - ex);
  ctx.save(); ctx.translate(ex, ey); ctx.rotate(ang);
  ctx.fillStyle = color; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(14, 0); ctx.lineTo(-8, -10); ctx.lineTo(-8, 10); ctx.closePath(); ctx.fill(); ctx.stroke(); ctx.restore();
}
function raceDrawMini(m) {
  var cv = raceEl('raceMini'); if (!cv || !RACE.track) return;
  if (!RACE._miniBg) RACE._miniBg = raceBuildMini();
  var mb = RACE._miniBg, c = cv.getContext('2d');
  c.clearRect(0, 0, 120, 84); c.drawImage(mb.cv, 0, 0);
  for (var j = 0; j < 2; j++) {
    var i = m.myIdx === 0 ? 1 - j : j, v = RACE.vis[i]; if (!v) continue;
    var x = mb.ox + v.x * mb.s, y = mb.oy + v.y * mb.s;
    c.fillStyle = RACE_COLORS[i]; c.strokeStyle = i === m.myIdx ? '#ffe18a' : '#fff'; c.lineWidth = i === m.myIdx ? 2 : 1;
    c.beginPath(); c.arc(x, y, i === m.myIdx ? 5 : 4, 0, 6.3); c.fill(); c.stroke();
  }
}

/* ---------- sound button + init ---------- */
function raceSoundLabel() { var b = raceEl('raceSoundBtn'); if (b) b.textContent = RACE_SND.muted ? '🔇' : '🔊'; }

(function raceInit() {
  document.addEventListener('pointerdown', function () { RACE_SND.ensure(); });
  document.addEventListener('visibilitychange', function () {
    if (!RACE_SND.ctx) return;
    try { if (document.hidden) RACE_SND.ctx.suspend(); else if (!RACE_SND.muted) RACE_SND.ctx.resume(); } catch (e) {}
  });
  var back = raceEl('raceBackBtn');
  if (back) back.addEventListener('click', function () {
    RACE_SND.click();
    if (RACE.match && RACE.match.phase !== 'finished' && !confirm('اگر الان بروی بازنده حساب می‌شوی. مطمئنی؟')) return;
    raceLeave(); showView('games');
  });
  var snd = raceEl('raceSoundBtn'); if (snd) snd.addEventListener('click', function () { RACE_SND.toggle(); });
  raceSoundLabel(); raceApplyAuto();
  var stakes = raceEl('raceStakes');
  if (stakes) Array.prototype.forEach.call(stakes.querySelectorAll('.race-stake'), function (b) {
    b.addEventListener('click', function () { RACE_SND.click(); raceJoin(+b.getAttribute('data-stake')); });
  });
  var cq = raceEl('raceCancelQueue'); if (cq) cq.addEventListener('click', function () { RACE_SND.click(); raceCancelQueue(); });
  var lv = raceEl('raceLeaveBtn');
  if (lv) lv.addEventListener('click', function () {
    RACE_SND.click();
    if (RACE.match && RACE.match.phase !== 'finished' && !confirm('اگر مسابقه را ترک کنی بازنده حساب می‌شوی. مطمئنی؟')) return;
    raceLeave();
  });
  var ab = raceEl('raceAutoBtn');
  if (ab) ab.addEventListener('click', function () {
    RACE.auto = !RACE.auto; try { localStorage.setItem('raceAuto', RACE.auto ? '1' : '0'); } catch (e) {}
    raceApplyAuto(); raceSendInput(false);
  });
  var rm = raceEl('raceRematch');
  if (rm) rm.addEventListener('click', function () { RACE_SND.click(); var st = RACE.match ? RACE.match.stake : RACE._queuedStake; raceReset(); raceJoin(st); });
  var rl = raceEl('raceResLobby'); if (rl) rl.addEventListener('click', function () { RACE_SND.click(); raceLeave(); });
  raceBindHold('raceGas', 'gas'); raceBindHold('raceBrake', 'brake'); raceBindHold('raceLeft', 'left');
  raceBindHold('raceRight', 'right'); raceBindHold('raceNitro', 'nitro');
  var keymap = { w: 'gas', arrowup: 'gas', s: 'brake', arrowdown: 'brake', a: 'left', arrowleft: 'left', d: 'right', arrowright: 'right', ' ': 'nitro', shift: 'nitro' };
  document.addEventListener('keydown', function (e) {
    if (!RACE._active || !RACE.match || RACE.match.phase !== 'racing') return;
    var tag = (e.target && e.target.tagName) || ''; if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    var k = keymap[e.key.toLowerCase()]; if (!k) return;
    var p = {}; p[k] = true; raceSetHeld(p); e.preventDefault();
  });
  document.addEventListener('keyup', function (e) {
    if (!RACE.match) return; var k = keymap[e.key.toLowerCase()]; if (!k) return;
    var p = {}; p[k] = false; raceSetHeld(p);
  });
  window.addEventListener('blur', function () { raceSetHeld({ gas: false, brake: false, left: false, right: false, nitro: false }); });
  if (typeof showView === 'function') {
    var _showView = showView;
    showView = function (name) {
      _showView(name);
      var was = RACE._active; RACE._active = (name === 'race');
      if (name === 'race') {
        raceHookWs(); raceSend({ type: 'race_lobby' });
        if (RACE.match && RACE.match.phase !== 'finished') raceOnState(RACE.match); else raceShowLobby();
      } else if (was) raceStopRaf();
    };
  }
})();
