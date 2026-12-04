"use strict";
/* ================= RACE SOUND ENGINE (Web Audio, 100% synthesized) =================
   Same building blocks as the poker engine (PLO_SND): filtered noise
   bursts (nz), pitched blips (tn) and FM electric-piano voices (ep) —
   no audio files, a few KB, works offline. The graph is

     voices -> fx bus -> master -> compressor -> speakers
     engine -> eng bus -/

   Race sounds:
     - engine: a continuous sawtooth hum through a lowpass, pitch and
       loudness follow the car's speed (setEngine 0..1, 20x/s)
     - skid: highpass noise when the car drifts / turns hard at speed
     - crash: low thud + noise burst (wall hit, car bump)
     - checkpoint: soft 2-note chime when a gate is passed
     - countdown: low beeps for 3-2-1, a high beep for GO
     - win / lose: the same warm arpeggio / descending notes as poker
   Settings (volume, mute) persist in localStorage. The AudioContext
   starts only after a user gesture. */
var RACE_SND = (function(){
  var CFG_KEY = 'raceSndCfg1';
  var DEFAULTS = { vol: 0.85, mute: false };
  function loadCfg(){
    var c = {}, k;
    for (k in DEFAULTS) c[k] = DEFAULTS[k];
    try {
      var raw = localStorage.getItem(CFG_KEY);
      if (raw) { var j = JSON.parse(raw); for (k in DEFAULTS) if (typeof j[k] === typeof DEFAULTS[k]) c[k] = j[k]; }
    } catch (e) {}
    return c;
  }
  var S = {
    ctx: null, cfg: loadCfg(),
    master: null, comp: null, fxBus: null, engBus: null,
    noiseBuf: null,
    _eng: null, _lastSkid: 0,
  };
  Object.defineProperty(S, 'muted', { get: function(){ return !!S.cfg.mute; }, set: function(v){ S.cfg.mute = !!v; } });

  function save(){ try { localStorage.setItem(CFG_KEY, JSON.stringify(S.cfg)); } catch (e) {} }
  function rnd(a, b){ return a + Math.random() * (b - a); }
  function now(){ return S.ctx.currentTime; }
  function can(){ return !!(S.ctx && !S.cfg.mute); }

  /* ---------- context + graph ---------- */
  S.ensure = function(){
    if (S.cfg.mute && !S.ctx) return;
    try {
      if (!S.ctx) {
        var AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        var ctx = S.ctx = new AC();
        S.comp = ctx.createDynamicsCompressor();
        S.comp.threshold.value = -16; S.comp.knee.value = 18; S.comp.ratio.value = 4;
        S.comp.attack.value = 0.004; S.comp.release.value = 0.22;
        S.master = ctx.createGain();
        S.master.gain.value = S.cfg.mute ? 0 : S.cfg.vol;
        S.master.connect(S.comp); S.comp.connect(ctx.destination);
        S.fxBus = ctx.createGain(); S.fxBus.connect(S.master);
        S.engBus = ctx.createGain(); S.engBus.gain.value = 1; S.engBus.connect(S.master);
        var nl = ctx.sampleRate * 2;
        S.noiseBuf = ctx.createBuffer(1, nl, ctx.sampleRate);
        var nd = S.noiseBuf.getChannelData(0);
        for (var n = 0; n < nl; n++) nd[n] = Math.random() * 2 - 1;
      }
      if (S.ctx.state === 'suspended') S.ctx.resume();
      S._applyBuses();
    } catch (e) {}
  };
  S._applyBuses = function(){
    if (!S.ctx) return;
    var t = now();
    S.master.gain.cancelScheduledValues(t);
    S.master.gain.setTargetAtTime(S.cfg.mute ? 0 : S.cfg.vol, t, 0.04);
  };
  S.setCfg = function(k, v){
    S.cfg[k] = v; save();
    S.ensure(); S._applyBuses();
    if (typeof raceSoundLabel === 'function') raceSoundLabel();
  };

  /* ---------- primitives (same shapes as the poker engine) ---------- */
  function panner(pan){
    if (!pan || !S.ctx.createStereoPanner) return null;
    var p = S.ctx.createStereoPanner(); p.pan.value = Math.max(-1, Math.min(1, pan)); return p;
  }
  function out(node, pan){
    var tail = node, p = panner(pan);
    if (p) { node.connect(p); tail = p; }
    tail.connect(S.fxBus);
  }
  // Filtered noise burst with an exponential decay envelope.
  function nz(o){
    var t0 = (o.t || 0) + now(), dur = o.dur || 0.05;
    var src = S.ctx.createBufferSource(); src.buffer = S.noiseBuf;
    var off = Math.random() * (src.buffer.duration - dur - 0.05);
    var f = S.ctx.createBiquadFilter(); f.type = o.type || 'bandpass';
    f.frequency.setValueAtTime(o.f || 2000, t0);
    if (o.f2) f.frequency.exponentialRampToValueAtTime(o.f2, t0 + dur);
    f.Q.value = o.q || 1;
    var g = S.ctx.createGain(), a = o.attack || 0.002;
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, o.gain || 0.1), t0 + a);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    src.connect(f); f.connect(g); out(g, o.pan);
    src.start(t0, off, dur + 0.05);
  }
  // Pitched blip (sine/triangle) with optional glide.
  function tn(o){
    var t0 = (o.t || 0) + now(), dur = o.dur || 0.1;
    var osc = S.ctx.createOscillator(); osc.type = o.type || 'sine';
    osc.frequency.setValueAtTime(o.f, t0);
    if (o.f2) osc.frequency.exponentialRampToValueAtTime(o.f2, t0 + dur);
    var g = S.ctx.createGain(), a = o.attack || 0.003;
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, o.gain || 0.1), t0 + a);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    var tail = osc;
    if (o.lp) { var lp = S.ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = o.lp; osc.connect(lp); tail = lp; }
    tail.connect(g); out(g, o.pan);
    osc.start(t0); osc.stop(t0 + dur + 0.05);
  }
  // Electric-piano voice (2-op FM): warm, soft attack, decaying bell.
  function ep(f, t, dur, gain, pan){
    var t0 = now() + t, c = S.ctx.createOscillator(), m = S.ctx.createOscillator();
    var mg = S.ctx.createGain(), g = S.ctx.createGain();
    c.type = 'sine'; m.type = 'sine';
    c.frequency.value = f; m.frequency.value = f * 2;
    mg.gain.setValueAtTime(f * 1.6, t0); mg.gain.exponentialRampToValueAtTime(f * 0.06, t0 + dur * 0.7);
    m.connect(mg); mg.connect(c.frequency);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t0 + 0.006);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain * 0.35), t0 + 0.25);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    c.connect(g); out(g, pan);
    c.start(t0); m.start(t0); c.stop(t0 + dur + 0.05); m.stop(t0 + dur + 0.05);
  }

  /* ---------- haptics (Telegram first, then the vibration API) ---------- */
  S.haptic = function(kind){
    try {
      var tg = window.Telegram && window.Telegram.WebApp, h = tg && tg.HapticFeedback;
      if (h) {
        if (kind === 'win' || kind === 'success') h.notificationOccurred('success');
        else if (kind === 'warn') h.notificationOccurred('warning');
        else if (kind === 'heavy') h.impactOccurred('heavy');
        else h.impactOccurred(kind === 'medium' ? 'medium' : 'light');
        return;
      }
      if (navigator.vibrate) navigator.vibrate(kind === 'win' ? [30, 40, 60] : kind === 'heavy' ? 40 : kind === 'warn' ? [20, 30, 20] : 12);
    } catch (e) {}
  };

  /* ---------- engine (continuous loop, pitch follows speed) ---------- */
  // speed01: 0..1 (0 = idle, 1 = top speed). Call ~10-20x/s while racing.
  S.engineStart = function(){
    S.ensure();
    if (!S.ctx || S._eng) return;
    try {
      var ctx = S.ctx;
      var o1 = ctx.createOscillator(); o1.type = 'sawtooth'; o1.frequency.value = 55;
      var o2 = ctx.createOscillator(); o2.type = 'sawtooth'; o2.frequency.value = 110;
      var lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 500; lp.Q.value = 1.2;
      var g = ctx.createGain(); g.gain.value = 0.0;
      g.gain.setTargetAtTime(0.05, now(), 0.3);
      o1.connect(lp); o2.connect(lp); lp.connect(g); g.connect(S.engBus);
      o1.start(); o2.start();
      S._eng = { o1: o1, o2: o2, lp: lp, g: g };
    } catch (e) {}
  };
  S.setEngine = function(speed01, gas, boost){
    if (!S._eng || !S.ctx) return;
    var t = now(), s = Math.max(0, Math.min(1, speed01 || 0));
    var f = 55 + s * 165 + (boost ? 45 : 0); // idle 55 Hz -> top 220 Hz (+boost)
    S._eng.o1.frequency.setTargetAtTime(f, t, 0.08);
    S._eng.o2.frequency.setTargetAtTime(f * 2, t, 0.08);
    S._eng.lp.frequency.setTargetAtTime(380 + s * 1400, t, 0.1);
    S._eng.g.gain.setTargetAtTime(gas ? 0.05 + s * 0.06 + (boost ? 0.03 : 0) : 0.035, t, 0.15);
  };
  S.engineStop = function(){
    var e = S._eng; if (!e || !S.ctx) return;
    S._eng = null;
    try {
      e.g.gain.setTargetAtTime(0, now(), 0.08);
      setTimeout(function(){ try { e.o1.stop(); e.o2.stop(); } catch (err) {} }, 400);
    } catch (err) {}
  };

  /* ---------- one-shots ---------- */
  S.click = function(){
    S.ensure(); if (!can()) return;
    nz({ f: 1900, q: 1.4, dur: 0.03, gain: 0.1 });
    tn({ f: 680, f2: 420, dur: 0.05, gain: 0.07, type: 'triangle', lp: 1800 });
  };
  // Tyre skid: a highpass noise burst. Throttled so a long drift is a
  // series of short bursts, not one endless hiss.
  S.skid = function(){
    if (!can()) return;
    var t = Date.now(); if (t - S._lastSkid < 120) return; S._lastSkid = t;
    nz({ f: 900, f2: 2600, q: 0.8, dur: 0.16, gain: 0.05, type: 'highpass', attack: 0.02 });
  };
  // Wall hit / car bump: low thud + a dry crack.
  S.crash = function(){
    S.ensure(); if (!can()) return;
    tn({ f: 110, f2: 45, dur: 0.22, gain: 0.2, lp: 400 });
    nz({ f: 900, f2: 300, q: 0.7, dur: 0.12, gain: 0.12, type: 'lowpass' });
    S.haptic('heavy');
  };
  // Checkpoint gate: two soft e-piano notes (a rising third).
  S.checkpoint = function(){
    S.ensure(); if (!can()) return;
    ep(659.25, 0, 0.5, 0.07, 0);
    ep(830.61, 0.09, 0.6, 0.06, 0);
  };
  // Countdown: low beep for 3-2-1, high beep for GO.
  S.countBeep = function(go){
    S.ensure(); if (!can()) return;
    if (go) { tn({ f: 880, dur: 0.35, gain: 0.12, type: 'triangle', lp: 2400 }); }
    else { tn({ f: 440, dur: 0.16, gain: 0.1, type: 'triangle', lp: 1600 }); }
  };
  // Win: a warm major-7 arpeggio on the e-piano. Lose: two low notes.
  S.win = function(){
    S.ensure(); if (!can()) return;
    var notes = [261.63, 329.63, 392, 493.88, 659.25];
    for (var i = 0; i < notes.length; i++) ep(notes[i], 0.1 + i * 0.1, 1.3, 0.07, 0);
    S.haptic('win');
  };
  S.lose = function(){
    S.ensure(); if (!can()) return;
    ep(220, 0.05, 0.8, 0.06, 0); ep(164.81, 0.2, 1, 0.055, 0);
    S.haptic('warn');
  };

  // Nitro ignition: a rising whoosh + a low kick.
  S.nitro = function(){
    S.ensure(); if (!can()) return;
    nz({ f: 500, f2: 5200, q: 0.9, dur: 0.55, gain: 0.11, type: 'bandpass', attack: 0.04 });
    tn({ f: 130, f2: 330, dur: 0.35, gain: 0.1, type: 'sawtooth', lp: 900 });
    S.haptic('medium');
  };
  // Boost pad: a bright two-note blip.
  S.pad = function(){
    S.ensure(); if (!can()) return;
    tn({ f: 780, f2: 1180, dur: 0.14, gain: 0.09, type: 'triangle', lp: 3000 });
    tn({ f: 1180, f2: 1560, dur: 0.18, gain: 0.07, type: 'triangle', lp: 3400, t: 0.08 });
    nz({ f: 800, f2: 4200, q: 0.8, dur: 0.3, gain: 0.07, type: 'bandpass', attack: 0.03 });
    S.haptic('light');
  };
  // New lap: a brighter, longer chime than the gates.
  S.lap = function(){
    S.ensure(); if (!can()) return;
    ep(523.25, 0, 0.7, 0.08, 0); ep(783.99, 0.1, 0.8, 0.075, 0); ep(1046.5, 0.2, 1.0, 0.07, 0);
  };
  // Wrong way: a short double buzz.
  S.wrong = function(){
    S.ensure(); if (!can()) return;
    tn({ f: 180, dur: 0.12, gain: 0.08, type: 'square', lp: 700 });
    tn({ f: 180, dur: 0.12, gain: 0.08, type: 'square', lp: 700, t: 0.18 });
    S.haptic('warn');
  };
  // Slipstream engaged: a soft airy swish.
  S.draft = function(){
    S.ensure(); if (!can()) return;
    nz({ f: 1500, f2: 700, q: 0.6, dur: 0.35, gain: 0.05, type: 'bandpass', attack: 0.08 });
  };

  /* ---------- legacy API ---------- */
  S.toggle = function(){
    S.cfg.mute = !S.cfg.mute; save();
    S.ensure(); S._applyBuses();
    if (!S.cfg.mute) S.click();
    if (typeof raceSoundLabel === 'function') raceSoundLabel();
  };
  return S;
})();
