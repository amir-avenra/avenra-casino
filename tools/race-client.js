"use strict";
/* ================= CAR RACE (online 1v1, server-authoritative) =================
   Two players race simultaneously on a closed circuit; first to finish
   3 laps wins the whole pot. The server simulates physics at 20 Hz and
   broadcasts positions; this client only renders what the server sends
   and plays the sounds — it never decides the result.
   Controls: hold GAS / BRAKE (right thumb) and LEFT / RIGHT (left thumb).
   Keyboard (desktop): W/Up gas, S/Down brake, A/Left + D/Right steer.
   Graphics use the same tricks as the v2 poker client: synthesized
   sounds (RACE_SND), canvas particles (skid smoke, crash sparks),
   gradient textures, and a follow camera. */
var RACE = {
  match: null, lobby: null, queued: false, track: null,
  _wsHooked: null, _trackPoly: null,
  input: { gas: false, brake: false, steer: 0 },
  _inputTimer: null, _lastSentInput: '',
  _raf: null, _skids: [], _particles: [],
  _myCheckpoint: -1, _myLap: 0, _myCrashed: false,
  _countdownShown: -1, _goShown: false,
  _camX: 0, _camY: 0, _engT: 0,
};
var RACE_COLORS = ['#e33d3d', '#2f7fe0']; // player 0 red, player 1 blue
var RACE_NAMES = ['تو', 'حریف'];

function raceEl(id) { return document.getElementById(id); }

/* ---------- WebSocket ---------- */
function raceHookWs() {
  var ws = (typeof PKO !== 'undefined') ? PKO.ws : null;
  if (!ws || RACE._wsHooked === ws) return;
  RACE._wsHooked = ws;
  ws.addEventListener('message', function (ev) {
    var m;
    try { m = JSON.parse(ev.data); } catch (e) { return; }
    if (m.type === 'race_state') {
      RACE.match = m.match;
      if (typeof m.coins === 'number') raceCoins(m.coins);
      raceRender();
    } else if (m.type === 'race_track') {
      RACE.track = m.track;
      RACE._trackPoly = null;
      raceRender();
    } else if (m.type === 'race_lobby') {
      RACE.lobby = m.lobbies || [];
      raceRenderLobbyInfo();
    } else if (m.type === 'race_queued') {
      RACE.queued = true;
      raceRenderLobby();
    }
  });
}

function raceCoins(n) {
  var c = raceEl('raceCoins');
  if (c) c.textContent = fmtUsd(n);
  if (typeof pkCoins === 'function') pkCoins(n);
}

function raceSend(obj) {
  if (typeof pkSend === 'function') return pkSend(obj);
  return false;
}

function raceJoin(stake) {
  raceHookWs();
  if (!raceSend({ type: 'race_join', stake: stake })) {
    toast('اتصال به سرور قطع است؛ صبر کن وصل شود…');
  }
}

function raceLeave() {
  if (RACE.match && RACE.match.phase !== 'finished') raceSend({ type: 'race_leave' });
  RACE_SND.engineStop();
  RACE.match = null;
  RACE.queued = false;
  RACE.input = { gas: false, brake: false, steer: 0 };
  raceShowLobby();
}

function raceCancelQueue() {
  raceSend({ type: 'race_leave_queue' });
  RACE.queued = false;
  raceRenderLobby();
}

/* ---------- input (hold-to-press) ---------- */
function raceSetInput(patch) {
  var changed = false;
  for (var k in patch) {
    if (RACE.input[k] !== patch[k]) { RACE.input[k] = patch[k]; changed = true; }
  }
  if (changed) raceSendInput();
}

function raceSendInput() {
  if (!RACE.match || RACE.match.phase !== 'racing') return;
  var s = JSON.stringify(RACE.input);
  if (s === RACE._lastSentInput) return;
  RACE._lastSentInput = s;
  raceSend({ type: 'race_input', input: RACE.input });
}

// Heartbeat while racing: a dropped input message must never leave a
// car stuck on gas (or stuck still) for the rest of the race.
function raceStartInputHeartbeat() {
  raceStopInputHeartbeat();
  RACE._inputTimer = setInterval(function(){
    if (RACE.match && RACE.match.phase === 'racing') {
      RACE._lastSentInput = '';
      raceSendInput();
    }
  }, 150);
}
function raceStopInputHeartbeat() {
  if (RACE._inputTimer) { clearInterval(RACE._inputTimer); RACE._inputTimer = null; }
}

function raceBindHold(id, patchOn, patchOff) {
  var el = raceEl(id);
  if (!el) return;
  var on = function(e){ if (e) e.preventDefault(); RACE_SND.ensure(); el.classList.add('on'); raceSetInput(patchOn); };
  var off = function(e){ if (e) e.preventDefault(); el.classList.remove('on'); raceSetInput(patchOff); };
  el.addEventListener('pointerdown', on);
  el.addEventListener('pointerup', off);
  el.addEventListener('pointerleave', off);
  el.addEventListener('pointercancel', off);
  el.addEventListener('contextmenu', function(e){ e.preventDefault(); });
}

/* ---------- lobby ---------- */
function raceRenderLobby() {
  var lobby = raceEl('raceLobby'), game = raceEl('raceGame');
  if (lobby) lobby.classList.remove('hidden');
  if (game) game.classList.add('hidden');
  raceStopInputHeartbeat();
  RACE_SND.engineStop();
  var info = raceEl('raceLobbyInfo');
  if (info) info.textContent = RACE.queued ? 'در صف هستی — حریف پیدا می‌شود…' : 'یک ورودی را انتخاب کن.';
  var cq = raceEl('raceCancelQueue');
  if (cq) cq.classList.toggle('hidden', !RACE.queued);
  var stakes = raceEl('raceStakes');
  if (stakes) {
    Array.prototype.forEach.call(stakes.querySelectorAll('button'), function(b){
      b.classList.toggle('sel', RACE.queued && +b.getAttribute('data-stake') === RACE._queuedStake);
    });
  }
}

function raceRenderLobbyInfo() {
  var info = raceEl('raceLobbyInfo');
  if (!info || !RACE.lobby) return;
  if (RACE.queued) { info.textContent = 'در صف هستی — حریف پیدا می‌شود…'; return; }
  var parts = RACE.lobby.map(function(l){
    return fmtUsd(l.stake) + ': ' + (l.waiting ? l.waiting + ' در صف' : 'خالی') + (l.playing ? ' · ' + l.playing + ' در حال مسابقه' : '');
  });
  info.textContent = parts.join('  |  ');
}

function raceShowLobby() {
  raceRenderLobby();
  raceRenderLobbyInfo();
}

/* ---------- track geometry (precomputed once per track) ---------- */
function raceTrackPoly() {
  if (RACE._trackPoly) return RACE._trackPoly;
  var t = RACE.track;
  if (!t || !t.points || t.points.length < 10) return null;
  var pts = t.points, n = pts.length;
  var left = [], right = [];
  for (var i = 0; i < n; i++) {
    var p = pts[i], q = pts[(i + 1) % n], r = pts[(i - 1 + n) % n];
    var tx = q[0] - r[0], ty = q[1] - r[1];
    var tl = Math.hypot(tx, ty) || 1;
    var nx = -ty / tl, ny = tx / tl;
    var h = (t.half && t.half[i] != null) ? t.half[i] : 70;
    left.push([p[0] + nx * h, p[1] + ny * h]);
    right.push([p[0] - nx * h, p[1] - ny * h]);
  }
  RACE._trackPoly = { left: left, right: right, n: n };
  return RACE._trackPoly;
}

/* ---------- canvas rendering ---------- */
function raceCanvasSize() {
  var cv = raceEl('raceCanvas');
  if (!cv) return null;
  var wrap = raceEl('raceTrackWrap');
  var w = wrap.clientWidth, h = wrap.clientHeight;
  var dpr = Math.min(2, window.devicePixelRatio || 1);
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
  }
  return { cv: cv, w: w, h: h, dpr: dpr };
}

/* ---------- canvas rendering: the WHOLE track, from above ---------- */
// The whole map is visible at once (the owner asked for this — the
// follow camera hid the road ahead and made the race feel too hard).
// Cars are drawn ~1.9x their physics size with a bright direction
// arrow, so they stay readable at full-map scale. Everything draws in
// WORLD coordinates under one fit-to-screen transform.
var RACE_CAR_DRAW = 1.9; // visual car size vs physics size

function raceDrawTrack(ctx, poly) {
  var pts = RACE.track.points, n = poly.n;
  // Asphalt: filled polygon (left edge forward + right edge backward).
  ctx.beginPath();
  ctx.moveTo(poly.left[0][0], poly.left[0][1]);
  for (var i = 1; i < n; i++) ctx.lineTo(poly.left[i][0], poly.left[i][1]);
  for (var j = n - 1; j >= 0; j--) ctx.lineTo(poly.right[j][0], poly.right[j][1]);
  ctx.closePath();
  ctx.fillStyle = '#3a3f4a';
  ctx.fill();
  // Subtle asphalt texture: a few darker patches along the track.
  ctx.save();
  ctx.clip();
  ctx.fillStyle = 'rgba(0,0,0,0.08)';
  for (var k = 0; k < n; k += 7) {
    var p = pts[k];
    ctx.beginPath();
    ctx.arc(p[0] + ((k * 37) % 40) - 20, p[1] + ((k * 53) % 36) - 18, 14 + (k % 5) * 3, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
  // Curbs: red/white dashed edges.
  raceStrokeEdge(ctx, poly.left, '#d23b3b', 0);
  raceStrokeEdge(ctx, poly.left, '#f2f2f2', 22);
  raceStrokeEdge(ctx, poly.right, '#d23b3b', 0);
  raceStrokeEdge(ctx, poly.right, '#f2f2f2', 22);
  // Centre dashed line.
  ctx.beginPath();
  for (var m = 0; m < n; m++) {
    var q = pts[m];
    if (m === 0) ctx.moveTo(q[0], q[1]);
    else ctx.lineTo(q[0], q[1]);
  }
  ctx.closePath();
  ctx.strokeStyle = 'rgba(255,255,255,0.35)';
  ctx.lineWidth = 3;
  ctx.setLineDash([18, 26]);
  ctx.stroke();
  ctx.setLineDash([]);
  // Start/finish: checkered line across the track at point 0.
  raceDrawStartLine(ctx);
}

function raceStrokeEdge(ctx, edge, color, dashOffset) {
  ctx.beginPath();
  for (var i = 0; i < edge.length; i++) {
    var p = edge[i];
    if (i === 0) ctx.moveTo(p[0], p[1]);
    else ctx.lineTo(p[0], p[1]);
  }
  ctx.closePath();
  ctx.strokeStyle = color;
  ctx.lineWidth = 5;
  ctx.setLineDash([22, 22]);
  ctx.lineDashOffset = dashOffset;
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.lineDashOffset = 0;
}

function raceDrawStartLine(ctx) {
  var t = RACE.track;
  var p0 = t.points[0], p1 = t.points[1], pm = t.points[t.points.length - 1];
  var tx = p1[0] - pm[0], ty = p1[1] - pm[1];
  var tl = Math.hypot(tx, ty) || 1;
  var ux = tx / tl, uy = ty / tl;
  var nx = -uy, ny = ux;
  var h = (t.half && t.half[0] != null) ? t.half[0] : 70;
  var sq = 10, rows = 2, cols = Math.max(4, Math.round((h * 2) / sq));
  for (var r = 0; r < rows; r++) {
    for (var c = 0; c < cols; c++) {
      var bx = p0[0] - nx * h + nx * c * sq + ux * r * sq;
      var by = p0[1] - ny * h + ny * c * sq + uy * r * sq;
      ctx.fillStyle = (r + c) % 2 === 0 ? '#111' : '#fff';
      ctx.save();
      ctx.translate(bx, by);
      ctx.rotate(Math.atan2(uy, ux));
      ctx.fillRect(0, 0, sq, sq);
      ctx.restore();
    }
  }
}

function raceDrawCar(ctx, car, color, name, isMe, scale) {
  var x = car.x, y = car.y;
  var k = RACE_CAR_DRAW; // visual scale vs physics size
  ctx.save();
  ctx.translate(x, y);
  // My car: a pulsing gold ring so it is always easy to find.
  if (isMe) {
    var pulse = 1 + 0.12 * Math.sin(Date.now() / 180);
    ctx.strokeStyle = 'rgba(242,210,122,0.95)';
    ctx.lineWidth = 5;
    ctx.beginPath();
    ctx.arc(0, 0, 34 * pulse, 0, Math.PI * 2);
    ctx.stroke();
  }
  // Shadow.
  ctx.fillStyle = 'rgba(0,0,0,0.35)';
  ctx.beginPath();
  ctx.ellipse(3 * k, 5 * k, 24 * k, 13 * k, car.angle, 0, Math.PI * 2);
  ctx.fill();
  ctx.rotate(car.angle);
  // Body.
  ctx.fillStyle = color;
  raceRoundRect(ctx, -22 * k, -12 * k, 44 * k, 24 * k, 7 * k);
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.75)';
  ctx.lineWidth = 2;
  ctx.stroke();
  // Roof + windshield.
  ctx.fillStyle = 'rgba(0,0,0,0.35)';
  raceRoundRect(ctx, -6 * k, -9 * k, 14 * k, 18 * k, 4 * k);
  ctx.fill();
  ctx.fillStyle = 'rgba(180,220,255,0.85)';
  raceRoundRect(ctx, 8 * k, -8 * k, 7 * k, 16 * k, 3 * k);
  ctx.fill();
  // Headlights.
  ctx.fillStyle = '#ffe9a3';
  ctx.fillRect(20 * k, -9 * k, 3 * k, 5 * k);
  ctx.fillRect(20 * k, 4 * k, 3 * k, 5 * k);
  // Rear wing.
  ctx.fillStyle = 'rgba(0,0,0,0.45)';
  ctx.fillRect(-23 * k, -11 * k, 4 * k, 22 * k);
  // Direction arrow: a bright chevron in front of the nose, so the
  // car's facing is obvious at full-map scale.
  ctx.fillStyle = '#ffe18a';
  ctx.beginPath();
  ctx.moveTo(30 * k, 0);
  ctx.lineTo(20 * k, -7 * k);
  ctx.lineTo(20 * k, 7 * k);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
  // Name + lap tag above the car (font sized in world units so it
  // renders ~12px on screen at any zoom).
  ctx.font = 'bold ' + Math.round(13 / scale) + 'px Tahoma, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillStyle = isMe ? '#ffe18a' : '#fff';
  ctx.fillText(name + (car.lap > 0 ? ' · دور ' + (car.lap + 1) : ''), x, y - 46);
}

function raceRoundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function raceRender() {
  var m = RACE.match;
  var lobby = raceEl('raceLobby'), game = raceEl('raceGame');
  if (!m) { raceRenderLobby(); return; }
  if (lobby) lobby.classList.add('hidden');
  if (game) game.classList.remove('hidden');
  raceUpdateHud(m);
  raceUpdateCountdown(m);
  raceUpdateSounds(m);
  raceDraw(m);
}

function raceUpdateHud(m) {
  var me = m.players[m.myIdx];
  var opp = m.players[m.myIdx === 0 ? 1 : 0];
  if (me && me.car) {
    var lapEl = raceEl('raceLap');
    if (lapEl) lapEl.textContent = faNum(Math.min(m.laps, me.car.lap + 1)) + ' / ' + faNum(m.laps);
    var spEl = raceEl('raceSpeed');
    if (spEl) spEl.textContent = faNum(Math.round(Math.abs(me.car.speed) * 0.36));
    var posEl = raceEl('racePos');
    if (posEl) {
      var ahead = opp && opp.car ? me.car.progress >= opp.car.progress : true;
      if (me.finished) posEl.textContent = '۱ام 🏁';
      else posEl.textContent = ahead ? '۱ام' : '۲ام';
    }
  }
  var tEl = raceEl('raceTime');
  if (tEl) {
    var s = Math.max(0, Math.ceil(m.timeLeftMs / 1000));
    tEl.textContent = faNum(Math.floor(s / 60)) + ':' + faNum(String(s % 60).padStart(2, '0'));
  }
  var bn = raceEl('raceBanner');
  if (bn) {
    if (m.phase === 'finished') {
      var txt = '';
      if (m.winner === -2) txt = '🤝 مساوی — ورودی برگشت';
      else if (m.winner === m.myIdx) txt = '🏆 بردی! +' + fmtUsd(m.pot);
      else txt = '😞 باختی — برنده ' + (m.players[m.winner] ? m.players[m.winner].name : '');
      bn.textContent = txt;
      bn.classList.remove('hidden');
    } else {
      bn.classList.add('hidden');
    }
  }
}

function raceUpdateCountdown(m) {
  var cd = raceEl('raceCountdown');
  if (!cd) return;
  if (m.phase === 'countdown') {
    var n = Math.ceil(m.countdownMs / 1000);
    if (n !== RACE._countdownShown) {
      RACE._countdownShown = n;
      cd.textContent = faNum(n);
      cd.classList.remove('hidden');
      cd.classList.remove('pop');
      void cd.offsetWidth;
      cd.classList.add('pop');
      RACE_SND.countBeep(false);
    }
    RACE._goShown = false;
  } else if (m.phase === 'racing' && !RACE._goShown) {
    RACE._goShown = true;
    RACE._countdownShown = -1;
    cd.textContent = 'برو!';
    cd.classList.remove('hidden');
    cd.classList.remove('pop');
    void cd.offsetWidth;
    cd.classList.add('pop');
    RACE_SND.countBeep(true);
    setTimeout(function(){ cd.classList.add('hidden'); }, 900);
    RACE_SND.engineStart();
    raceStartInputHeartbeat();
  } else if (m.phase === 'finished') {
    cd.classList.add('hidden');
    RACE_SND.engineStop();
    raceStopInputHeartbeat();
  }
}

function raceUpdateSounds(m) {
  if (!m || m.phase !== 'racing') return;
  var me = m.players[m.myIdx];
  if (!me || !me.car) return;
  // Engine pitch follows speed.
  var now = Date.now();
  if (now - RACE._engT > 90) {
    RACE._engT = now;
    RACE_SND.setEngine(Math.min(1, Math.abs(me.car.speed) / 420), RACE.input.gas);
  }
  // Checkpoint chime.
  if (me.car.checkpoint !== RACE._myCheckpoint || me.car.lap !== RACE._myLap) {
    if (RACE._myCheckpoint >= 0) RACE_SND.checkpoint();
    RACE._myCheckpoint = me.car.checkpoint;
    RACE._myLap = me.car.lap;
  }
  // Crash thud (edge-triggered).
  if (me.car.crashed && !RACE._myCrashed) RACE_SND.crash();
  RACE._myCrashed = !!me.car.crashed;
  // Skid when turning hard at speed or sliding on grass.
  if ((Math.abs(RACE.input.steer) === 1 && Math.abs(me.car.speed) > 240) || me.car.offTrack) {
    RACE_SND.skid();
    raceAddSkid(me.car);
  }
  // Win / lose sting (once, when the phase flips to finished).
  if (m.phase === 'finished' && !RACE._endPlayed) {
    RACE._endPlayed = true;
    if (m.winner === m.myIdx) RACE_SND.win();
    else if (m.winner >= 0) RACE_SND.lose();
  }
  if (m.phase !== 'finished') RACE._endPlayed = false;
}

function raceAddSkid(car) {
  var now = Date.now();
  if (RACE._skids.length && now - RACE._skids[RACE._skids.length - 1].t < 60) return;
  RACE._skids.push({ x: car.x, y: car.y, angle: car.angle, t: now });
  if (RACE._skids.length > 160) RACE._skids.splice(0, RACE._skids.length - 160);
}

function raceDraw(m) {
  var s = raceCanvasSize();
  if (!s || !RACE.track) return;
  var ctx = s.cv.getContext('2d');
  // Fit the WHOLE world into the canvas (owner's call): the follow
  // camera hid the road ahead. Scale to fit, centre the world.
  var bw = RACE.track.bounds.w, bh = RACE.track.bounds.h;
  var scale = Math.min(s.w / bw, s.h / bh);
  var ox = (s.w - bw * scale) / 2;
  var oy = (s.h - bh * scale) / 2;
  RACE._viewScale = scale;
  ctx.setTransform(s.dpr * scale, 0, 0, s.dpr * scale, s.dpr * ox, s.dpr * oy);
  ctx.clearRect(-ox / scale, -oy / scale, s.w / scale, s.h / scale);
  var poly = raceTrackPoly();
  if (poly) raceDrawTrack(ctx, poly);
  // Skid marks (fade with age), drawn bigger so they read at full-map scale.
  var now = Date.now();
  ctx.save();
  for (var i = 0; i < RACE._skids.length; i++) {
    var sk = RACE._skids[i];
    var age = (now - sk.t) / 6000;
    if (age >= 1) continue;
    ctx.globalAlpha = (1 - age) * 0.5;
    ctx.fillStyle = '#1a1a1a';
    ctx.save();
    ctx.translate(sk.x, sk.y);
    ctx.rotate(sk.angle);
    ctx.fillRect(-20, -20, 38, 6);
    ctx.fillRect(-20, 14, 38, 6);
    ctx.restore();
  }
  ctx.restore();
  // Cars (opponent first so mine draws on top).
  var order = [0, 1];
  if (m.myIdx === 0) order = [1, 0];
  for (var j = 0; j < order.length; j++) {
    var p = m.players[order[j]];
    if (!p || !p.car) continue;
    var isMe = order[j] === m.myIdx;
    raceDrawCar(ctx, p.car, RACE_COLORS[order[j] % 2], isMe ? 'تو' : p.name, isMe, scale);
  }
}

/* ---------- sound button + view entry ---------- */
function raceSoundLabel() {
  var b = raceEl('raceSoundBtn');
  if (b) b.textContent = RACE_SND.muted ? '🔇' : '🔊';
}

(function raceInit(){
  document.addEventListener('pointerdown', function(){ RACE_SND.ensure(); });
  document.addEventListener('visibilitychange', function(){
    if (!RACE_SND.ctx) return;
    try { if (document.hidden) RACE_SND.ctx.suspend(); else if (!RACE_SND.muted) RACE_SND.ctx.resume(); } catch (e) {}
  });
  var back = raceEl('raceBackBtn');
  if (back) back.addEventListener('click', function(){ RACE_SND.click(); raceLeave(); showView('games'); });
  var snd = raceEl('raceSoundBtn');
  if (snd) snd.addEventListener('click', function(){ RACE_SND.toggle(); });
  raceSoundLabel();
  var stakes = raceEl('raceStakes');
  if (stakes) {
    Array.prototype.forEach.call(stakes.querySelectorAll('button'), function(b){
      b.addEventListener('click', function(){
        RACE_SND.click();
        RACE._queuedStake = +b.getAttribute('data-stake');
        raceJoin(RACE._queuedStake);
      });
    });
  }
  var cq = raceEl('raceCancelQueue');
  if (cq) cq.addEventListener('click', function(){ RACE_SND.click(); raceCancelQueue(); });
  var lv = raceEl('raceLeaveBtn');
  if (lv) lv.addEventListener('click', function(){ RACE_SND.click(); raceLeave(); });
  raceBindHold('raceGas', { gas: true }, { gas: false });
  raceBindHold('raceBrake', { brake: true }, { brake: false });
  raceBindHold('raceLeft', { steer: -1 }, { steer: 0 });
  raceBindHold('raceRight', { steer: 1 }, { steer: 0 });
  // Keyboard (desktop): W/Up gas, S/Down brake, A/Left + D/Right steer.
  document.addEventListener('keydown', function(e){
    if (!RACE.match || RACE.match.phase !== 'racing') return;
    var tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    var k = e.key.toLowerCase();
    if (k === 'w' || k === 'arrowup') { raceSetInput({ gas: true }); e.preventDefault(); }
    else if (k === 's' || k === 'arrowdown') { raceSetInput({ brake: true }); e.preventDefault(); }
    else if (k === 'a' || k === 'arrowleft') { raceSetInput({ steer: -1 }); e.preventDefault(); }
    else if (k === 'd' || k === 'arrowright') { raceSetInput({ steer: 1 }); e.preventDefault(); }
  });
  document.addEventListener('keyup', function(e){
    if (!RACE.match) return;
    var k = e.key.toLowerCase();
    if (k === 'w' || k === 'arrowup') raceSetInput({ gas: false });
    else if (k === 's' || k === 'arrowdown') raceSetInput({ brake: false });
    else if (k === 'a' || k === 'arrowleft' || k === 'd' || k === 'arrowright') raceSetInput({ steer: 0 });
  });
  // Enter the race view: hook the shared socket and refresh the lobby.
  // (Wraps the poker client's showView wrapper, which wraps the original.)
  if (typeof showView === 'function') {
    var _showView = showView;
    showView = function (name) {
      _showView(name);
      if (name === 'race') {
        raceHookWs();
        raceSend({ type: 'race_lobby' });
        raceShowLobby();
      }
    };
  }
})();
