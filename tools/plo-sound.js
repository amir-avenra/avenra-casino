      "use strict";
      /* ================= POKER SOUND ENGINE (Web Audio, 100% synthesized) =================
         No audio files: everything is built from filtered noise and tuned
         resonances, so it weighs a few KB, works offline, and never has a
         licence problem. The graph is

           voices -> fx bus  --\
                   -> reverb ---+-> master -> compressor -> speakers
           room murmur -> amb bus -/
           lounge music -> mus bus -/

         Layers a real card room has:
           - cards: deal flick, flip, riffle shuffle, fold slide
           - clay chips: single clicks, stacks, pushes, an all-in cascade
           - table: knuckle knock for a check, dealer-button clack
           - UI: your-turn cue, urgency ticks, win / lose cues
           - room: soft crowd murmur with distant chip rattles, and an
             optional generative lounge piano (off by default)
         Settings (volume, effects, ambience, music, vibration) persist in
         localStorage. The AudioContext starts only after a user gesture. */
      var PLO_SND = (function(){
        var CFG_KEY = 'ploSndCfg2';
        var DEFAULTS = { vol: 0.85, mute: false, fx: true, amb: true, music: false, haptic: true };
        function loadCfg(){
          var c = {}, k;
          for (k in DEFAULTS) c[k] = DEFAULTS[k];
          try {
            var raw = localStorage.getItem(CFG_KEY);
            if (raw) { var j = JSON.parse(raw); for (k in DEFAULTS) if (typeof j[k] === typeof DEFAULTS[k]) c[k] = j[k]; }
            else if (localStorage.getItem('ploSoundMuted') === '1') c.mute = true; // old setting
          } catch (e) {}
          return c;
        }
        var S = {
          ctx: null, cfg: loadCfg(),
          master: null, comp: null, fxBus: null, ambBus: null, musBus: null, verbIn: null,
          noiseBuf: null, pinkBuf: null,
          _amb: null, _ambTimer: 0, _mus: null, _musTimer: 0,
          _lastTick: 0, _lastSlide: 0,
        };
        Object.defineProperty(S, 'muted', { get: function(){ return !!S.cfg.mute; }, set: function(v){ S.cfg.mute = !!v; } });

        function save(){ try { localStorage.setItem(CFG_KEY, JSON.stringify(S.cfg)); } catch (e) {} }
        function rnd(a, b){ return a + Math.random() * (b - a); }
        function now(){ return S.ctx.currentTime; }
        function can(){ return !!(S.ctx && !S.cfg.mute && S.cfg.fx); }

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
              S.ambBus = ctx.createGain(); S.ambBus.gain.value = 1; S.ambBus.connect(S.master);
              S.musBus = ctx.createGain(); S.musBus.gain.value = 1; S.musBus.connect(S.master);
              // Room reverb: a generated impulse response (decaying, darkened
              // stereo noise ~1.1s) — a small felt-and-wood card room.
              var conv = ctx.createConvolver();
              var len = Math.floor(ctx.sampleRate * 1.15);
              var ir = ctx.createBuffer(2, len, ctx.sampleRate);
              for (var ch = 0; ch < 2; ch++) {
                var d = ir.getChannelData(ch), lp = 0;
                for (var i = 0; i < len; i++) {
                  var env = Math.pow(1 - i / len, 2.6);
                  lp += (((Math.random() * 2 - 1) * env) - lp) * 0.42; // gentle lowpass
                  d[i] = lp;
                }
              }
              conv.buffer = ir;
              S.verbIn = ctx.createGain(); S.verbIn.gain.value = 1;
              var wet = ctx.createGain(); wet.gain.value = 0.5;
              S.verbIn.connect(conv); conv.connect(wet); wet.connect(S.master);
              // Shared noise sources (white + a soft pink-ish).
              var nl = ctx.sampleRate * 2;
              S.noiseBuf = ctx.createBuffer(1, nl, ctx.sampleRate);
              var nd = S.noiseBuf.getChannelData(0);
              for (var n = 0; n < nl; n++) nd[n] = Math.random() * 2 - 1;
              var pl = ctx.sampleRate * 4;
              S.pinkBuf = ctx.createBuffer(1, pl, ctx.sampleRate);
              var pd = S.pinkBuf.getChannelData(0), b0 = 0, b1 = 0, b2 = 0;
              for (var p = 0; p < pl; p++) {
                var w = Math.random() * 2 - 1;
                b0 = 0.99765 * b0 + w * 0.0990460; b1 = 0.96300 * b1 + w * 0.2965164; b2 = 0.57000 * b2 + w * 1.0526913;
                pd[p] = (b0 + b1 + b2 + w * 0.1848) * 0.2;
              }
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
          S.ambBus.gain.setTargetAtTime(S.cfg.amb ? 1 : 0, t, 0.3);
          S.musBus.gain.setTargetAtTime(S.cfg.music ? 1 : 0, t, 0.5);
        };
        S.setCfg = function(k, v){
          S.cfg[k] = v; save();
          if (k === 'mute' && v) { /* keep the loops alive but silent */ }
          S.ensure(); S._applyBuses();
          if (k === 'music') { if (v) S.musicStart(); else S.musicStop(); }
          if (k === 'amb' && v && S._wantAmb) S.ambientStart();
          if (typeof pkSoundLabel === 'function') pkSoundLabel();
        };

        /* ---------- primitives ---------- */
        function panner(pan){
          if (!pan || !S.ctx.createStereoPanner) return null;
          var p = S.ctx.createStereoPanner(); p.pan.value = Math.max(-1, Math.min(1, pan)); return p;
        }
        // Route a node to the fx bus (+ reverb send), optionally panned.
        function out(node, pan, send){
          var tail = node, p = panner(pan);
          if (p) { node.connect(p); tail = p; }
          tail.connect(S.fxBus);
          if (send) { var g = S.ctx.createGain(); g.gain.value = send; tail.connect(g); g.connect(S.verbIn); }
        }
        // Filtered noise burst with an exponential decay envelope.
        function nz(o){
          var t0 = (o.t || 0) + now(), dur = o.dur || 0.05;
          var src = S.ctx.createBufferSource(); src.buffer = o.pink ? S.pinkBuf : S.noiseBuf;
          var off = Math.random() * (src.buffer.duration - dur - 0.05);
          var f = S.ctx.createBiquadFilter(); f.type = o.type || 'bandpass';
          f.frequency.setValueAtTime(o.f || 2000, t0);
          if (o.f2) f.frequency.exponentialRampToValueAtTime(o.f2, t0 + dur);
          f.Q.value = o.q || 1;
          var g = S.ctx.createGain(), a = o.attack || 0.002;
          g.gain.setValueAtTime(0.0001, t0);
          g.gain.exponentialRampToValueAtTime(Math.max(0.0002, o.gain || 0.1), t0 + a);
          g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
          src.connect(f); f.connect(g); out(g, o.pan, o.send);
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
          tail.connect(g); out(g, o.pan, o.send);
          osc.start(t0); osc.stop(t0 + dur + 0.05);
        }
        // Electric-piano voice (2-op FM): warm, soft attack, decaying bell.
        function ep(f, t, dur, gain, pan, send, dest){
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
          c.connect(g);
          if (dest) { g.connect(dest); }
          else out(g, pan, send);
          c.start(t0); m.start(t0); c.stop(t0 + dur + 0.05); m.stop(t0 + dur + 0.05);
        }

        /* ---------- haptics (Telegram first, then the vibration API) ---------- */
        S.haptic = function(kind){
          if (!S.cfg.haptic) return;
          try {
            var tg = window.Telegram && window.Telegram.WebApp, h = tg && tg.HapticFeedback;
            if (h) {
              if (kind === 'win' || kind === 'success') h.notificationOccurred('success');
              else if (kind === 'warn') h.notificationOccurred('warning');
              else if (kind === 'heavy') h.impactOccurred('heavy');
              else if (kind === 'select') h.selectionChanged();
              else h.impactOccurred(kind === 'medium' ? 'medium' : 'light');
              return;
            }
            if (navigator.vibrate) navigator.vibrate(kind === 'win' ? [30, 40, 60] : kind === 'heavy' ? 40 : kind === 'warn' ? [20, 30, 20] : 12);
          } catch (e) {}
        };

        /* ---------- UI ---------- */
        S.click = function(){
          S.ensure(); if (!can()) return;
          nz({ f: 1900, q: 1.4, dur: 0.03, gain: 0.1 });
          tn({ f: 680, f2: 420, dur: 0.05, gain: 0.07, type: 'triangle', lp: 1800 });
        };
        S.tap = S.click;
        S.sliderTick = function(){
          if (!can()) return;
          var t = Date.now(); if (t - S._lastSlide < 45) return; S._lastSlide = t;
          nz({ f: 3200, q: 3, dur: 0.012, gain: 0.04 });
        };
        S.sit = function(){ S.ensure(); if (!can()) return; S.chip(3); nz({ f: 500, f2: 260, q: 0.8, dur: 0.2, gain: 0.05, type: 'lowpass', t: 0.02 }); };

        /* ---------- cards ---------- */
        // One card flicked across felt: a short air swish that ends in a
        // soft paper tap and a barely-there low thud (the felt underneath).
        S.cardFlick = function(t, pan, vol){
          var v = (vol || 1) * 1.35, f = rnd(0.88, 1.15);
          nz({ t: t, f: 3400 * f, f2: 1300 * f, q: 0.9, dur: 0.075, gain: 0.07 * v, attack: 0.006, pan: pan, send: 0.12 });
          nz({ t: t + 0.055, f: 5200 * f, q: 1.6, dur: 0.018, gain: 0.06 * v, pan: pan });
          tn({ t: t + 0.056, f: 170 * f, f2: 85, dur: 0.05, gain: 0.05 * v, pan: pan, lp: 600 });
        };
        // Board cards (flop = 3, turn/river = 1): spaced like a real deal.
        S.deal = function(n){
          S.ensure(); if (!can()) return;
          n = Math.max(1, Math.min(5, n || 1));
          for (var i = 0; i < n; i++) S.cardFlick(i * 0.13, rnd(-0.12, 0.12), 0.9);
        };
        // Hand start: cards go out to every seat. Capped so 30 cards sound
        // like a quick dealer, not a machine gun. pans[] spreads over the stereo field.
        S.dealBurst = function(n, pans){
          S.ensure(); if (!can()) return;
          n = Math.max(2, Math.min(12, n || 6));
          for (var i = 0; i < n; i++) S.cardFlick(0.03 + i * 0.075, pans && pans.length ? pans[i % pans.length] : rnd(-0.7, 0.7), 0.8);
        };
        S.cardFlip = function(pan){
          S.ensure(); if (!can()) return;
          nz({ f: 1500, f2: 4200, q: 1.1, dur: 0.05, gain: 0.07, attack: 0.004, pan: pan, send: 0.1 });
          nz({ t: 0.045, f: 4800, q: 1.8, dur: 0.016, gain: 0.05, pan: pan });
          tn({ t: 0.046, f: 210, f2: 110, dur: 0.045, gain: 0.04, pan: pan, lp: 700 });
        };
        S.reveal = function(pan){ S.cardFlip(pan); };
        // Riffle shuffle: two halves ticking in, a dense bridge, a final tap.
        S.shuffle = function(){
          S.ensure(); if (!can()) return;
          var t = 0, i;
          for (i = 0; i < 18; i++) { t += rnd(0.022, 0.038); nz({ t: t, f: rnd(2800, 4600), q: 2.2, dur: 0.012, gain: rnd(0.03, 0.055), pan: rnd(-0.25, 0.25) }); }
          for (i = 0; i < 34; i++) { t += Math.max(0.006, 0.026 - i * 0.0006); nz({ t: t, f: rnd(2400, 5200), q: 2.6, dur: 0.01, gain: rnd(0.03, 0.06), pan: rnd(-0.2, 0.2) }); }
          nz({ t: t + 0.04, f: 1400, f2: 700, q: 0.9, dur: 0.08, gain: 0.05, send: 0.15 });
          tn({ t: t + 0.07, f: 160, f2: 80, dur: 0.06, gain: 0.05, lp: 500 });
        };
        S.fold = function(pan){
          S.ensure(); if (!can()) return;
          nz({ f: 2300, f2: 520, q: 0.7, dur: 0.24, gain: 0.085, attack: 0.012, pan: pan, send: 0.1 });
          nz({ t: 0.17, f: 3600, q: 1.5, dur: 0.02, gain: 0.04, pan: pan });
          tn({ t: 0.18, f: 120, f2: 62, dur: 0.12, gain: 0.05, pan: pan, lp: 420 });
        };

        /* ---------- chips (clay on felt) ---------- */
        // One chip click: a dry transient + two inharmonic ceramic partials.
        S.chipClick = function(t, pan, vol){
          var v = vol || 1, f = rnd(0.9, 1.12);
          nz({ t: t, f: rnd(3200, 5200), q: 5, dur: 0.016, gain: 0.09 * v, pan: pan });
          tn({ t: t, f: 2350 * f, dur: 0.045, gain: 0.045 * v, pan: pan, send: 0.18 });
          tn({ t: t, f: 3610 * f, dur: 0.03, gain: 0.025 * v, pan: pan });
          tn({ t: t, f: 210 * f, f2: 120, dur: 0.035, gain: 0.05 * v, pan: pan, lp: 700 });
        };
        S.chip = function(n, pan){
          S.ensure(); if (!can()) return;
          n = Math.max(1, Math.min(8, n || (2 + Math.floor(Math.random() * 2))));
          var t = 0;
          for (var i = 0; i < n; i++) { S.chipClick(t, pan == null ? rnd(-0.15, 0.15) : pan, rnd(0.8, 1)); t += rnd(0.03, 0.07); }
        };
        // Chips pushed forward: a soft slide, then the stack settles.
        S.bet = function(scale, pan){
          S.ensure(); if (!can()) return;
          var n = 2 + Math.min(5, Math.round((scale || 1) * 1.2));
          nz({ f: 900, f2: 420, q: 0.8, dur: 0.14, gain: 0.05, attack: 0.02, pan: pan, type: 'lowpass' });
          for (var i = 0; i < n; i++) S.chipClick(0.07 + i * rnd(0.035, 0.06), pan == null ? rnd(-0.2, 0.2) : pan, rnd(0.8, 1));
        };
        S.call = function(pan){ S.chip(2 + Math.floor(Math.random() * 2), pan); };
        S.raise = function(scale, pan){ S.bet(Math.max(1.5, scale || 2), pan); };
        // All in: a big push, a cascade of chips and a low impact.
        S.allin = function(pan){
          S.ensure(); if (!can()) return;
          nz({ f: 1200, f2: 300, q: 0.7, dur: 0.32, gain: 0.09, attack: 0.03, pan: pan, type: 'lowpass', send: 0.2 });
          tn({ t: 0.12, f: 96, f2: 42, dur: 0.34, gain: 0.16, pan: pan, send: 0.18 });
          var t = 0.1;
          for (var i = 0; i < 18; i++) { S.chipClick(t, rnd(-0.35, 0.35), rnd(0.7, 1)); t += 0.02 + i * 0.006 + rnd(0, 0.02); }
        };
        // Knuckle knock on the rail for a check.
        S.check = function(pan){
          S.ensure(); if (!can()) return;
          for (var i = 0; i < 2; i++) {
            var t = i * 0.115, f = i ? 0.92 : 1;
            nz({ t: t, f: 700, q: 0.9, dur: 0.03, gain: 0.1, type: 'lowpass', pan: pan });
            tn({ t: t, f: 230 * f, f2: 150 * f, dur: 0.09, gain: 0.14, pan: pan, send: 0.1, lp: 900 });
          }
        };
        S.dealerBtn = function(){
          S.ensure(); if (!can()) return;
          nz({ f: 2600, q: 2, dur: 0.03, gain: 0.06 });
          tn({ t: 0.03, f: 320, f2: 180, dur: 0.05, gain: 0.07, lp: 1200 });
        };
        // Pot pushed to the winner: chips rattling in, decelerating.
        S.potSlide = function(pan){
          S.ensure(); if (!can()) return;
          nz({ f: 800, f2: 300, q: 0.7, dur: 0.4, gain: 0.05, attack: 0.04, pan: pan, type: 'lowpass' });
          var t = 0.05;
          for (var i = 0; i < 12; i++) { S.chipClick(t, pan == null ? rnd(-0.3, 0.3) : pan, rnd(0.55, 0.95)); t += 0.03 + i * 0.012; }
        };

        /* ---------- turn / timer ---------- */
        // Someone else's turn: only a faint wooden tick — you notice it, you
        // do not get pinged on every action at a 6-handed table.
        S.turn = function(){ S.ensure(); if (!can()) return; nz({ f: 1400, q: 3, dur: 0.02, gain: 0.04 }); tn({ f: 520, f2: 380, dur: 0.05, gain: 0.03, lp: 900 }); };
        // Your turn: two soft electric-piano notes (a gentle rising fourth).
        S.myTurn = function(){
          S.ensure(); if (!can()) return;
          ep(659.25, 0, 0.7, 0.085, 0, 0.5);
          ep(880, 0.11, 0.9, 0.075, 0, 0.6);
          S.haptic('medium');
        };
        S.tick = function(secs){
          S.ensure(); if (!can()) return;
          var hi = secs <= 3;
          nz({ f: hi ? 2600 : 1900, q: 4, dur: 0.02, gain: hi ? 0.1 : 0.07 });
          tn({ f: hi ? 1320 : 990, dur: 0.06, gain: hi ? 0.07 : 0.045, type: 'triangle', lp: 2400 });
          S.haptic(hi ? 'warn' : 'light');
        };
        S.timeUp = function(){ S.ensure(); if (!can()) return; tn({ f: 330, f2: 196, dur: 0.28, gain: 0.09, type: 'triangle', lp: 900, send: 0.2 }); };

        /* ---------- showdown ---------- */
        S.drumroll = function(){
          S.ensure(); if (!can()) return;
          for (var i = 0; i < 4; i++) nz({ t: i * 0.07, f: 1200 + i * 350, q: 1.2, dur: 0.06, gain: 0.04 + i * 0.01, attack: 0.01 });
        };
        // Win: chips slide in, then a warm major-7 arpeggio on the e-piano.
        S.win = function(big){
          S.ensure(); if (!can()) return;
          S.potSlide();
          var notes = big ? [261.63, 329.63, 392, 493.88, 659.25] : [293.66, 369.99, 440, 554.37];
          for (var i = 0; i < notes.length; i++) ep(notes[i], 0.22 + i * 0.1, 1.3, 0.07, rnd(-0.1, 0.1), 0.7);
          S.haptic('win');
        };
        S.lose = function(){
          S.ensure(); if (!can()) return;
          ep(220, 0.05, 0.8, 0.06, 0, 0.6); ep(164.81, 0.2, 1, 0.055, 0, 0.6);
          S.haptic('warn');
        };

        /* ---------- ambience: a quiet card room ---------- */
        S._wantAmb = false;
        S.ambientStart = function(){
          S._wantAmb = true;
          S.ensure();
          if (!S.ctx || S._amb) return;
          try {
            var ctx = S.ctx, g = ctx.createGain(); g.gain.value = 0;
            g.gain.linearRampToValueAtTime(1, now() + 2.5);
            g.connect(S.ambBus);
            function layer(fc, q, vol, lfoHz, lfoDepth){
              var s = ctx.createBufferSource(); s.buffer = S.pinkBuf; s.loop = true;
              s.loopStart = Math.random() * 1.5;
              var f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = fc; f.Q.value = q;
              var lg = ctx.createGain(); lg.gain.value = vol;
              var lfo = ctx.createOscillator(); lfo.frequency.value = lfoHz;
              var ld = ctx.createGain(); ld.gain.value = vol * lfoDepth;
              lfo.connect(ld); ld.connect(lg.gain);
              s.connect(f); f.connect(lg); lg.connect(g);
              s.start(); lfo.start();
              return [s, lfo];
            }
            // Crowd murmur: three slowly breathing speech-band layers + a low room hum.
            var nodes = [].concat(layer(380, 0.8, 0.09, 0.11, 0.5), layer(900, 0.9, 0.06, 0.07, 0.6), layer(1900, 1.1, 0.025, 0.13, 0.7), layer(90, 0.7, 0.12, 0.05, 0.2));
            S._amb = { g: g, nodes: nodes };
            // Distant chip rattles / a card shuffle now and then.
            (function sched(){
              S._ambTimer = setTimeout(function(){
                if (!S._amb) return;
                try {
                  if (can() && S.cfg.amb) {
                    var r = Math.random(), pan = rnd(-0.9, 0.9);
                    if (r < 0.6) { var n = 2 + Math.floor(Math.random() * 4); for (var i = 0; i < n; i++) S.chipClick(i * rnd(0.04, 0.09), pan, 0.18); }
                    else { for (var j = 0; j < 8; j++) nz({ t: j * 0.03, f: rnd(3000, 4800), q: 2, dur: 0.01, gain: 0.012, pan: pan, send: 0.3 }); }
                  }
                } catch (e) {}
                sched();
              }, rnd(5000, 14000));
            })();
          } catch (e) {}
        };
        // immediate=true: silence NOW (leaving the table / backgrounding) —
        // no 2.2 s fade. The plain call keeps the gentle fade (settings toggle).
        S.ambientStop = function(immediate){
          S._wantAmb = false;
          clearTimeout(S._ambTimer);
          var a = S._amb; if (!a || !S.ctx) return;
          S._amb = null;
          try {
            if (immediate) {
              try { a.g.gain.cancelScheduledValues(now()); a.g.gain.value = 0; } catch (e2) {}
              a.nodes.forEach(function(n){ try { n.stop(); } catch (e) {} });
              try { a.g.disconnect(); } catch (e) {}
            } else {
              a.g.gain.cancelScheduledValues(now()); a.g.gain.setTargetAtTime(0, now(), 0.4);
              setTimeout(function(){ a.nodes.forEach(function(n){ try { n.stop(); } catch (e) {} }); try { a.g.disconnect(); } catch (e) {} }, 2200);
            }
          } catch (e) {}
        };

        /* ---------- optional lounge music (generative, 72 bpm) ---------- */
        var PROG = [
          { root: 38, notes: [53, 57, 60, 64, 67] },   // Dm9
          { root: 43, notes: [53, 57, 59, 64, 65] },   // G13
          { root: 36, notes: [52, 55, 59, 62, 64] },   // Cmaj9
          { root: 45, notes: [52, 55, 61, 62, 65] },   // A7b9 colour
        ];
        function mtof(m){ return 440 * Math.pow(2, (m - 69) / 12); }
        S.musicStart = function(){
          S.ensure(); if (!S.ctx || S._mus || !S.cfg.music) return;
          var beat = 60 / 72, step = 0, nextT = now() + 0.3;
          S._mus = true;
          function schedule(){
            if (!S._mus || !S.ctx) return;
            while (nextT < now() + 0.6) {
              var bar = Math.floor(step / 8) % PROG.length, pos = step % 8, ch = PROG[bar], tt = nextT - now();
              var swing = (pos % 2) ? beat * 0.14 : 0;
              tt += swing;
              if (pos === 0) {
                ch.notes.forEach(function(m, i){ ep(mtof(m), tt + i * 0.025, beat * 3.4, 0.03, rnd(-0.3, 0.3), 0.55, S.musBus); });
                tn2(mtof(ch.root), tt, beat * 1.6, 0.11);
              } else if (pos === 4) {
                tn2(mtof(ch.root + 7), tt, beat * 1.2, 0.08);
                if (Math.random() < 0.6) ep(mtof(ch.notes[1 + Math.floor(Math.random() * 3)]), tt + beat * 0.5, beat * 1.4, 0.026, rnd(-0.3, 0.3), 0.5, S.musBus);
              } else if (Math.random() < 0.38) {
                ep(mtof(ch.notes[Math.floor(Math.random() * ch.notes.length)] + 12), tt, beat * 1.8, 0.022, rnd(-0.4, 0.4), 0.6, S.musBus);
              }
              if (pos % 2 === 1) brush(tt, 0.016);
              step++; nextT += beat / 2;
            }
          }
          function tn2(f, tt, dur, gain){ // upright-ish bass, straight to the music bus
            var t0 = now() + tt, o = S.ctx.createOscillator(), g = S.ctx.createGain();
            o.type = 'sine'; o.frequency.value = f;
            g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(gain, t0 + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
            o.connect(g); g.connect(S.musBus); o.start(t0); o.stop(t0 + dur + 0.05);
          }
          function brush(tt, gain){
            var t0 = now() + tt, s = S.ctx.createBufferSource(); s.buffer = S.noiseBuf;
            var f = S.ctx.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = 6500;
            var g = S.ctx.createGain(); g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(gain, t0 + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.09);
            s.connect(f); f.connect(g); g.connect(S.musBus); s.start(t0, Math.random() * 1.5, 0.12);
          }
          schedule();
          S._musTimer = setInterval(schedule, 120);
        };
        S.musicStop = function(){ S._mus = null; clearInterval(S._musTimer); };

        /* ---------- penalty shootout: stadium sounds ----------
           Same engine, so the poker volume / mute / haptics settings apply.
           Built like a real broadcast: a living crowd bed that hushes
           before the kick and swells on the result, a pea-whistle, the
           boot striking the ball, net / post / glove contact, the keeper
           hitting the turf, and the crowd's cheer or groan. */
        S._crowd = null;
        S.penCrowdStart = function(){
          S.ensure(); if (!S.ctx || S._crowd) return;
          try {
            var ctx = S.ctx, out = ctx.createGain(); out.gain.value = 0;
            out.gain.linearRampToValueAtTime(0.5, now() + 2);
            out.connect(S.ambBus);
            var nodes = [];
            function bed(fc, q, vol, lfoHz, depth){
              var src = ctx.createBufferSource(); src.buffer = S.pinkBuf; src.loop = true; src.loopStart = Math.random() * 2;
              var f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = fc; f.Q.value = q;
              var g = ctx.createGain(); g.gain.value = vol;
              var lfo = ctx.createOscillator(); lfo.frequency.value = lfoHz;
              var ld = ctx.createGain(); ld.gain.value = vol * depth; lfo.connect(ld); ld.connect(g.gain);
              src.connect(f); f.connect(g); g.connect(out); src.start(); lfo.start(); nodes.push(src, lfo);
            }
            bed(260, 0.7, 0.16, 0.08, 0.5); bed(620, 0.8, 0.12, 0.13, 0.55); bed(1500, 0.9, 0.05, 0.19, 0.6); bed(95, 0.6, 0.12, 0.05, 0.2);
            S._crowd = { out: out, nodes: nodes, base: 0.5 };
          } catch (e) {}
        };
        S.penCrowdLevel = function(v, secs){ // 0..1.6 : 0.5 = normal murmur
          if (!S._crowd || !S.ctx) return;
          S._crowd.out.gain.cancelScheduledValues(now());
          S._crowd.out.gain.setTargetAtTime(v, now(), secs || 0.4);
        };
        S.penCrowdStop = function(){
          var c = S._crowd; if (!c || !S.ctx) return; S._crowd = null;
          try { c.out.gain.cancelScheduledValues(now()); c.out.gain.setTargetAtTime(0, now(), 0.3); setTimeout(function(){ c.nodes.forEach(function(n){ try { n.stop(); } catch (e) {} }); try { c.out.disconnect(); } catch (e) {} }, 1800); } catch (e) {}
        };
        // Pea whistle: a ~3.3 kHz tone with the rapid amplitude "trill" of the pea.
        S.penWhistle = function(n, long){
          S.ensure(); if (!can()) return;
          n = n || 1;
          for (var i = 0; i < n; i++) {
            var t0 = now() + i * (long ? 0.7 : 0.38), dur = long ? 0.62 : 0.26;
            var o1 = S.ctx.createOscillator(), o2 = S.ctx.createOscillator(), am = S.ctx.createOscillator();
            var amg = S.ctx.createGain(), g = S.ctx.createGain(), bp = S.ctx.createBiquadFilter();
            o1.type = 'sine'; o2.type = 'sine'; o1.frequency.setValueAtTime(3180, t0); o2.frequency.setValueAtTime(3330, t0);
            o1.frequency.linearRampToValueAtTime(3260, t0 + dur); o2.frequency.linearRampToValueAtTime(3410, t0 + dur);
            am.frequency.value = 31; amg.gain.value = 0.45;
            var base = S.ctx.createGain(); base.gain.value = 0.55;
            am.connect(amg); amg.connect(base.gain);
            bp.type = 'bandpass'; bp.frequency.value = 3300; bp.Q.value = 2.2;
            o1.connect(base); o2.connect(base); base.connect(bp); bp.connect(g);
            g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(0.16, t0 + 0.02);
            g.gain.setValueAtTime(0.16, t0 + dur - 0.05); g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
            out(g, 0, 0.25);
            o1.start(t0); o2.start(t0); am.start(t0); o1.stop(t0 + dur + .05); o2.stop(t0 + dur + .05); am.stop(t0 + dur + .05);
            nz({ t: i * (long ? 0.7 : 0.38), f: 4200, q: 1.5, dur: dur, gain: 0.02, type: 'highpass' });
          }
        };
        S.penFootstep = function(pan, vol){
          S.ensure(); if (!can()) return;
          var v = vol || 1;
          tn({ f: 90, f2: 55, dur: 0.09, gain: 0.1 * v, pan: pan, lp: 300 });
          nz({ f: 1400, f2: 500, q: 0.8, dur: 0.07, gain: 0.05 * v, pan: pan, type: 'lowpass' });
        };
        // The strike: a deep leather thump, the snap of the boot, a short air rush.
        S.penKick = function(power){
          S.ensure(); if (!can()) return;
          var p = power || 1;
          tn({ f: 135, f2: 48, dur: 0.17, gain: 0.34 * p, send: 0.15, lp: 500 });
          nz({ f: 1800, f2: 700, q: 0.9, dur: 0.07, gain: 0.2 * p });
          nz({ t: 0.01, f: 4200, q: 1.5, dur: 0.03, gain: 0.07 });
          nz({ t: 0.05, f: 900, f2: 2600, q: 0.7, dur: 0.4, gain: 0.04, attack: 0.1, pan: 0.0 });
          S.haptic('medium');
        };
        // Ball into the net: a soft slap, then the strands rattling out.
        S.penNet = function(pan){
          S.ensure(); if (!can()) return;
          nz({ f: 700, q: 0.8, dur: 0.12, gain: 0.2, type: 'lowpass', pan: pan });
          tn({ f: 105, f2: 60, dur: 0.14, gain: 0.16, lp: 300 });
          nz({ t: 0.02, f: 5200, f2: 2200, q: 0.7, dur: 0.55, gain: 0.07, type: 'highpass', attack: 0.01, send: 0.3, pan: pan });
          for (var i = 0; i < 9; i++) nz({ t: 0.05 + i * 0.045 + Math.random() * 0.03, f: rnd(3500, 7000), q: 4, dur: 0.02, gain: 0.03 * (1 - i / 11), pan: pan });
        };
        S.penPost = function(){
          S.ensure(); if (!can()) return;
          nz({ f: 3000, q: 2, dur: 0.03, gain: 0.25 });
          [1180, 2310, 3470, 4710].forEach(function(f, i){ tn({ f: f, dur: 0.9 - i * 0.15, gain: 0.12 / (i + 1), send: 0.5 }); });
          tn({ f: 190, f2: 120, dur: 0.12, gain: 0.12, lp: 600 });
          S.haptic('heavy');
        };
        S.penGlove = function(){
          S.ensure(); if (!can()) return;
          nz({ f: 1900, q: 0.9, dur: 0.06, gain: 0.26 });
          tn({ f: 150, f2: 75, dur: 0.13, gain: 0.3, lp: 400, send: 0.1 });
          nz({ t: 0.02, f: 700, q: 0.6, dur: 0.12, gain: 0.08, type: 'lowpass' });
          S.haptic('heavy');
        };
        S.penBodyFall = function(){
          S.ensure(); if (!can()) return;
          tn({ f: 78, f2: 40, dur: 0.22, gain: 0.26, lp: 250 });
          nz({ f: 1000, f2: 280, q: 0.6, dur: 0.45, gain: 0.1, type: 'lowpass', attack: 0.02 });
        };
        S.penRoll = function(){ S.ensure(); if (!can()) return; nz({ f: 600, f2: 300, q: 0.7, dur: 0.7, gain: 0.04, type: 'lowpass', attack: 0.1 }); };
        // Crowd voices: detuned saws through a vowel-ish low-pass make a choir
        // "aaah" that rises for a cheer and falls for a groan.
        function choir(t0, dur, f0, f1, gain, pan){
          for (var i = 0; i < 6; i++) {
            var o = S.ctx.createOscillator(), g = S.ctx.createGain(), lp = S.ctx.createBiquadFilter();
            o.type = 'sawtooth'; o.detune.value = rnd(-35, 35);
            o.frequency.setValueAtTime(f0 * rnd(0.97, 1.03), now() + t0);
            o.frequency.exponentialRampToValueAtTime(f1 * rnd(0.97, 1.03), now() + t0 + dur);
            lp.type = 'lowpass'; lp.frequency.value = 1100; lp.Q.value = 2;
            g.gain.setValueAtTime(0.0001, now() + t0);
            g.gain.exponentialRampToValueAtTime(gain / 6, now() + t0 + dur * 0.25);
            g.gain.exponentialRampToValueAtTime(0.0001, now() + t0 + dur);
            o.connect(lp); lp.connect(g); out(g, pan || 0, 0.5);
            o.start(now() + t0); o.stop(now() + t0 + dur + 0.1);
          }
        }
        S.penCheer = function(big){
          S.ensure(); if (!can()) return;
          var m = big ? 1.4 : 1;
          S.penCrowdLevel(1.5 * m, 0.12); setTimeout(function(){ S.penCrowdLevel(0.55, 1.6); }, big ? 3000 : 2200);
          nz({ f: 900, f2: 1500, q: 0.7, dur: 2.6, gain: 0.2 * m, attack: 0.18, pan: -0.2, send: 0.3 });
          nz({ f: 2400, f2: 1800, q: 0.8, dur: 2.2, gain: 0.1 * m, attack: 0.15, pan: 0.2 });
          nz({ f: 380, f2: 300, q: 0.8, dur: 2.8, gain: 0.16 * m, attack: 0.2 });
          choir(0.0, 2.2, 190, 260, 0.14 * m, -0.3); choir(0.08, 2.4, 240, 330, 0.12 * m, 0.3);
          S.haptic('win');
        };
        S.penGroan = function(){
          S.ensure(); if (!can()) return;
          S.penCrowdLevel(1.0, 0.15); setTimeout(function(){ S.penCrowdLevel(0.5, 1.2); }, 1300);
          choir(0.0, 1.5, 290, 150, 0.13, -0.2); choir(0.05, 1.6, 240, 130, 0.11, 0.25);
          nz({ f: 1100, f2: 420, q: 0.8, dur: 1.4, gain: 0.1, attack: 0.1 });
        };
        S.penGasp = function(){ // the "oooh" as the ball leaves the foot
          S.ensure(); if (!can()) return;
          nz({ f: 1300, f2: 2400, q: 0.9, dur: 0.5, gain: 0.06, attack: 0.25 });
        };
        S.penTension = function(){ // heartbeat in the last seconds of a decision
          S.ensure(); if (!can()) return;
          tn({ f: 62, f2: 44, dur: 0.12, gain: 0.2, lp: 200 }); tn({ t: 0.16, f: 56, f2: 40, dur: 0.12, gain: 0.14, lp: 200 });
          S.haptic('light');
        };
        S.penResult = function(won){
          S.ensure(); if (!can()) return;
          if (won) { S.penWhistle(3, true); S.win(true); S.penCheer(true); }
          else { S.penWhistle(3, true); S.lose(); }
        };

        /* ---------- HOKM (trick-taking table) ----------
           A card thrown onto felt is heavier than a poker deal flick: a
           longer air swish, a firm paper slap and a low thud. Sweeping a
           trick is one long slide with soft taps. Fanfares use the same
           warm e-piano voice as the poker wins. */
        S.hkSlap = function(pan, vol){
          S.ensure(); if (!can()) return;
          var v = vol || 1, f = rnd(0.9, 1.12);
          nz({ f: 3000 * f, f2: 1100 * f, q: 0.8, dur: 0.09, gain: 0.07 * v, attack: 0.008, pan: pan, send: 0.1 });
          nz({ t: 0.07, f: 4200 * f, q: 1.3, dur: 0.03, gain: 0.085 * v, pan: pan });
          nz({ t: 0.072, f: 900 * f, q: 0.7, dur: 0.05, gain: 0.07 * v, pan: pan, type: 'lowpass' });
          tn({ t: 0.072, f: 150 * f, f2: 70, dur: 0.09, gain: 0.09 * v, pan: pan, lp: 500, send: 0.06 });
        };
        S.hkSweep = function(pan){
          S.ensure(); if (!can()) return;
          nz({ f: 2600, f2: 700, q: 0.6, dur: 0.38, gain: 0.07, attack: 0.05, pan: pan, send: 0.12 });
          for (var i = 0; i < 4; i++) nz({ t: 0.04 + i * 0.07, f: rnd(2400, 4200), q: 1.4, dur: 0.016, gain: 0.04, pan: pan });
          tn({ t: 0.3, f: 130, f2: 70, dur: 0.1, gain: 0.05, pan: pan, lp: 420 });
        };
        S.hkDeal = function(n, pans){
          S.ensure(); if (!can()) return;
          n = Math.max(1, Math.min(20, n || 5));
          for (var i = 0; i < n; i++) S.cardFlick(i * 0.075, pans && pans.length ? pans[i % pans.length] : rnd(-0.6, 0.6), 0.85);
        };
        S.hkTrump = function(red){
          S.ensure(); if (!can()) return;
          var base = red ? 392 : 349.23;
          ep(base, 0, 1.4, 0.07, 0, 0.7); ep(base * 1.25, 0.06, 1.4, 0.06, 0, 0.7); ep(base * 1.5, 0.12, 1.6, 0.06, 0, 0.8); ep(base * 2, 0.2, 1.8, 0.05, 0, 0.8);
          nz({ f: 6000, f2: 9000, q: 3, dur: 0.5, gain: 0.025, attack: 0.1, send: 0.4 });
          tn({ f: 98, f2: 65, dur: 0.35, gain: 0.1, lp: 300 });
          S.haptic('medium');
        };
        S.hkCrown = function(){
          S.ensure(); if (!can()) return;
          var n = [392, 493.88, 587.33, 783.99];
          for (var i = 0; i < n.length; i++) { ep(n[i], i * 0.09, 1.2, 0.06, 0, 0.7); tn({ t: i * 0.09, f: n[i] / 2, dur: 0.4, gain: 0.03, type: 'sawtooth', lp: 900 }); }
        };
        S.hkAce = function(){
          S.ensure(); if (!can()) return;
          for (var i = 0; i < 6; i++) tn({ t: i * 0.05, f: 1500 + i * 330, dur: 0.18, gain: 0.04, type: 'triangle', pan: rnd(-0.4, 0.4), send: 0.5 });
          ep(784, 0.1, 1.2, 0.07, 0, 0.7);
          S.haptic('success');
        };
        S.hkTrickWin = function(big){
          S.ensure(); if (!can()) return;
          ep(523.25, 0, 0.7, 0.07, 0, 0.5); ep(659.25, 0.08, 0.8, 0.065, 0, 0.5); if (big) ep(783.99, 0.16, 1, 0.065, 0, 0.6);
          S.haptic('light');
        };
        S.hkTrickLose = function(){
          S.ensure(); if (!can()) return;
          ep(329.63, 0, 0.6, 0.05, 0, 0.5); ep(246.94, 0.1, 0.8, 0.045, 0, 0.5);
        };
        S.hkRuff = function(){ // a trump cuts a side suit: sharp accent
          S.ensure(); if (!can()) return;
          nz({ f: 5200, q: 2.5, dur: 0.05, gain: 0.08 });
          tn({ f: 220, f2: 90, dur: 0.18, gain: 0.1, lp: 700, type: 'triangle' });
        };
        /* ---------- HOKM excitement kit ----------
           A card thrown in anger sounds different from one laid down: the
           harder the throw, the lower the thud, the sharper the crack and
           the longer the room rings. Levels:
             0 laid gently (a discard / a losing card)
             1 normal play (the original slap)
             2 firm  — the card that takes the lead in the trick
             3 hard  — a master card, or a decisive trick
             4 slam  — a ruff, an over-ruff, or the card that settles a hand */
        S.hkCard = function(level, pan, vol){
          S.ensure(); if (!can()) return;
          var v = (vol || 1), f = rnd(0.94, 1.08);
          if (level <= 0){
            nz({ f: 2400 * f, f2: 900, q: 0.7, dur: 0.11, gain: 0.04 * v, attack: 0.012, pan: pan, send: 0.08 });
            nz({ t: 0.06, f: 1500 * f, q: 0.9, dur: 0.04, gain: 0.04 * v, pan: pan, type: 'lowpass' });
            tn({ t: 0.06, f: 120 * f, f2: 70, dur: 0.07, gain: 0.04 * v, pan: pan, lp: 420 });
            return;
          }
          if (level === 1){ S.hkSlap(pan, vol); return; }
          var k = level === 2 ? 1 : level === 3 ? 1.6 : 2.3;
          // air swish just before contact
          nz({ f: 3200 * f, f2: 1000, q: 0.8, dur: 0.07, gain: 0.05 * v, attack: 0.01, pan: pan });
          // the crack of paper on a hard surface
          nz({ t: 0.06, f: 4600 * f, q: 1.2, dur: 0.035, gain: 0.11 * k * v, pan: pan });
          nz({ t: 0.062, f: 1300 * f, q: 0.7, dur: 0.07, gain: 0.1 * k * v, pan: pan, type: 'lowpass', send: 0.12 });
          // body of the table: a wooden knock plus a low thump
          tn({ t: 0.062, f: 190 * f, f2: 85, dur: 0.14, gain: 0.12 * k * v, pan: pan, lp: 700, type: 'triangle', send: 0.1 });
          tn({ t: 0.062, f: 110 * f, f2: 48, dur: 0.2 + 0.05 * k, gain: 0.15 * k * v, pan: pan, lp: 260 });
          if (level >= 3){
            // the whole table rings
            nz({ t: 0.07, f: 520, q: 4, dur: 0.22, gain: 0.05 * k * v, pan: pan, send: 0.35 });
            tn({ t: 0.07, f: 62, f2: 38, dur: 0.38, gain: 0.17 * v, pan: pan, lp: 160 });
          }
          if (level >= 4){
            // loose chips and wood rattle after a real slam
            for (var i = 0; i < 4; i++) nz({ t: 0.16 + i * 0.045 + rnd(0, 0.02), f: rnd(2600, 5200), q: 2, dur: 0.02, gain: 0.03 * v, pan: rnd(-0.4, 0.4), send: 0.2 });
            nz({ t: 0.07, f: 900, f2: 200, q: 0.6, dur: 0.5, gain: 0.07 * v, attack: 0.01, send: 0.5 });
          }
          S.haptic(level >= 4 ? 'heavy' : level === 3 ? 'medium' : 'light');
        };
        // a trump cuts a side suit: a rising scissor-like cut, then a dark hit
        S.hkRuffCrash = function(pan, over){
          S.ensure(); if (!can()) return;
          nz({ f: 1200, f2: 7600, q: 1.6, dur: 0.16, gain: 0.07, attack: 0.1, pan: pan, send: 0.2 });
          nz({ t: 0.15, f: 7400, q: 3, dur: 0.07, gain: 0.1, pan: pan });
          tn({ t: 0.15, f: 2480, f2: 2380, dur: 0.22, gain: 0.04, type: 'square', lp: 4200, pan: pan, send: 0.4 });
          tn({ t: 0.15, f: 3320, f2: 3200, dur: 0.18, gain: 0.03, type: 'square', lp: 4600, pan: pan, send: 0.4 });
          tn({ t: 0.15, f: 80, f2: 34, dur: 0.5, gain: 0.22, lp: 180, pan: 0 });
          tn({ t: 0.15, f: 196, f2: 90, dur: 0.22, gain: 0.12, type: 'sawtooth', lp: 520, pan: pan });
          // tritone stab: the sound of something going wrong for someone
          ep(311.13, 0.16, 0.8, 0.07, 0, 0.5); ep(220, 0.16, 0.8, 0.07, 0, 0.5);
          if (over){
            // a ruff over a ruff: a second, higher cut and a longer boom
            nz({ t: 0.3, f: 1600, f2: 8800, q: 1.6, dur: 0.12, gain: 0.07, attack: 0.07, pan: pan });
            nz({ t: 0.4, f: 8200, q: 3, dur: 0.06, gain: 0.09, pan: pan });
            tn({ t: 0.4, f: 66, f2: 30, dur: 0.7, gain: 0.2, lp: 150 });
            ep(369.99, 0.42, 0.9, 0.06, 0, 0.6);
          }
          S.haptic('heavy');
        };
        // two low heartbeats, for a trick that can decide the hand
        S.hkHeart = function(level){
          S.ensure(); if (!can()) return;
          var g = level >= 2 ? 0.2 : 0.13;
          tn({ f: 74, f2: 46, dur: 0.16, gain: g, lp: 170 });
          tn({ t: 0.2, f: 66, f2: 42, dur: 0.18, gain: g * 0.8, lp: 160 });
          if (level >= 2) S.haptic('light');
        };
        // the tension riser when the deciding trick begins
        S.hkClutch = function(level){
          S.ensure(); if (!can()) return;
          nz({ f: 400, f2: level >= 2 ? 5200 : 2600, q: 1.2, dur: 0.9, gain: 0.06, attack: 0.7, send: 0.35 });
          tn({ f: 98, f2: level >= 2 ? 196 : 147, dur: 0.9, gain: 0.07, type: 'sawtooth', lp: 420, attack: 0.6 });
          tn({ t: 0.9, f: 58, f2: 36, dur: 0.5, gain: 0.16, lp: 140 });
        };
        // a trick won with weight: ours bright and heavy, theirs dark and heavy
        S.hkClaim = function(mine, level){
          S.ensure(); if (!can()) return;
          var k = level >= 3 ? 1.5 : 1;
          nz({ f: 3800, q: 1.1, dur: 0.04, gain: 0.08 * k });
          tn({ f: 96, f2: 44, dur: 0.3, gain: 0.15 * k, lp: 200 });
          if (mine){ ep(523.25, 0.03, 0.9, 0.06 * k, 0, 0.5); ep(783.99, 0.1, 1.1, 0.055 * k, 0, 0.6); if (level >= 3) ep(1046.5, 0.18, 1.2, 0.05, 0, 0.7); }
          else { ep(207.65, 0.03, 0.9, 0.06 * k, 0, 0.5); ep(155.56, 0.12, 1.2, 0.055 * k, 0, 0.6); }
          S.haptic(mine ? (level >= 3 ? 'heavy' : 'medium') : 'warn');
        };
        // kot: a shutout. a huge hit with a long tail, for whoever it favours
        S.hkKot = function(mine){
          S.ensure(); if (!can()) return;
          nz({ f: 5200, q: 1, dur: 0.07, gain: 0.16 });
          nz({ f: 800, f2: 120, q: 0.6, dur: 0.9, gain: 0.12, attack: 0.01, send: 0.6 });
          tn({ f: 70, f2: 28, dur: 0.9, gain: 0.3, lp: 150 });
          tn({ t: 0.02, f: 140, f2: 55, dur: 0.4, gain: 0.16, type: 'triangle', lp: 380 });
          for (var i = 0; i < 6; i++) nz({ t: 0.12 + i * 0.05, f: rnd(2400, 6000), q: 2, dur: 0.02, gain: 0.04, pan: rnd(-0.6, 0.6), send: 0.3 });
          if (!mine) ep(138.59, 0.1, 1.6, 0.06, 0, 0.7);
          S.haptic('heavy');
        };
        S.hkHandWin = function(kot){
          S.ensure(); if (!can()) return;
          var n = kot ? [392, 493.88, 587.33, 783.99, 987.77] : [329.63, 415.3, 493.88, 659.25];
          for (var i = 0; i < n.length; i++) ep(n[i], 0.05 + i * 0.1, 1.5, 0.07, rnd(-0.1, 0.1), 0.7);
          if (kot) { S.potSlide(); nz({ f: 1400, f2: 2600, q: 0.8, dur: 1.6, gain: 0.08, attack: 0.3, send: 0.3 }); }
          S.haptic('win');
        };
        S.hkHandLose = function(){
          S.ensure(); if (!can()) return;
          ep(246.94, 0.05, 1, 0.06, 0, 0.6); ep(196, 0.2, 1.1, 0.055, 0, 0.6); ep(146.83, 0.38, 1.3, 0.05, 0, 0.6);
          S.haptic('warn');
        };
        S.hkMatchWin = function(){
          S.ensure(); if (!can()) return;
          S.win(true);
          var n = [523.25, 659.25, 783.99, 1046.5, 1318.5];
          for (var i = 0; i < n.length; i++) ep(n[i], 0.6 + i * 0.12, 1.6, 0.06, rnd(-0.2, 0.2), 0.8);
          nz({ t: 0.4, f: 1200, f2: 2800, q: 0.7, dur: 2.4, gain: 0.1, attack: 0.4, send: 0.4 });
        };
        S.hkMatchLose = function(){ S.ensure(); if (!can()) return; S.lose(); ep(130.81, 0.5, 1.8, 0.05, 0, 0.7); };
        S.hkEmote = function(pan){
          S.ensure(); if (!can()) return;
          tn({ f: 740, f2: 1100, dur: 0.09, gain: 0.05, type: 'triangle', pan: pan, send: 0.2 });
          tn({ t: 0.08, f: 1100, dur: 0.09, gain: 0.04, type: 'triangle', pan: pan });
        };
        S.hkDeny = function(){ S.ensure(); if (!can()) return; tn({ f: 180, f2: 120, dur: 0.12, gain: 0.07, type: 'square', lp: 700 }); S.haptic('warn'); };
        S.hkPick = function(){ S.ensure(); if (!can()) return; tn({ f: 880, dur: 0.05, gain: 0.05, type: 'triangle' }); S.haptic('select'); };

        /* ---------- legacy API used elsewhere ---------- */
        S.toggle = function(){
          S.cfg.mute = !S.cfg.mute; save();
          S.ensure(); S._applyBuses();
          if (!S.cfg.mute) S.click();
          if (typeof pkSoundLabel === 'function') pkSoundLabel();
        };
        return S;
      })();
