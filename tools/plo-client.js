      "use strict";
      /* ================= POKER ONLINE (PLO5, real players, server-authoritative) =================
         The server deals, enforces the betting rules and decides the winner.
         This client only renders what the server sends — it never sees
         another player's hole cards. Identity comes from the Telegram Mini
         App (window.Telegram.WebApp.initData). Money is stored in cents. */
      // Dollars for display: 200 cents -> "$2.00". Shared with the rest of
      // the page (header, wheel, admin) — defined once, guarded.
      if (typeof window.fmtUsd !== 'function') {
        window.fmtUsd = function(c){ return '$' + (Number(c) / 100).toFixed(2); };
      }
      var PKO = {
        ws: null, authed: false, userId: null, name: null, coins: 0,
        tables: [], table: null, pendingSeat: -1, topupOpen: false, reconnectTimer: null,
        initData: '',
      };
      var PLO_SEAT_POS = [
        { left: '50%', top: '85%' },
        { left: '86%', top: '68%' },
        { left: '86%', top: '24%' },
        { left: '50%', top: '-2%' },
        { left: '14%', top: '24%' },
        { left: '14%', top: '68%' },
      ];
      var PLO_STAGE_FA = { idle: 'در انتظار بازیکن…', preflop: 'پری‌فلاپ', flop: 'فلاپ', turn: 'ترن', river: 'ریور', showdown: 'شو‌داون' };

      // Current best PLO hand (exactly 2 hole + 3 board), same rules as the
      // server: shown under the player's own cards so they notice what they
      // actually have (e.g. a straight) as the board comes out.
      function pkEval5(cards){
        var ranks = cards.map(function(c){ return c.r; }).sort(function(a,b){ return b-a; });
        var flush = cards.every(function(c){ return c.s === cards[0].s; });
        var uniq = ranks.filter(function(r,i){ return ranks.indexOf(r) === i; });
        var straight = false, sHigh = 0;
        if (uniq.length === 5) {
          if (uniq[0] - uniq[4] === 4) { straight = true; sHigh = uniq[0]; }
          else if (uniq.join() === '14,5,4,3,2') { straight = true; sHigh = 5; }
        }
        var counts = {};
        ranks.forEach(function(r){ counts[r] = (counts[r] || 0) + 1; });
        var groups = Object.keys(counts).map(function(r){ return { r: +r, n: counts[r] }; })
          .sort(function(a,b){ return b.n - a.n || b.r - a.r; });
        if (straight && flush) return [8, sHigh];
        if (groups[0].n === 4) return [7, groups[0].r, groups[1].r];
        if (groups[0].n === 3 && groups[1].n === 2) return [6, groups[0].r, groups[1].r];
        if (flush) return [5].concat(ranks);
        if (straight) return [4, sHigh];
        if (groups[0].n === 3) return [3, groups[0].r].concat(groups.slice(1).map(function(g){ return g.r; }).sort(function(a,b){ return b-a; }));
        if (groups[0].n === 2 && groups[1].n === 2) return [2].concat(groups.slice(0,2).map(function(g){ return g.r; }).sort(function(a,b){ return b-a; }), [groups[2].r]);
        if (groups[0].n === 2) return [1, groups[0].r].concat(groups.slice(1).map(function(g){ return g.r; }).sort(function(a,b){ return b-a; }));
        return [0].concat(ranks);
      }
      function pkCmpScore(a,b){ for (var i=0;i<Math.max(a.length,b.length);i++){ var d=(a[i]||0)-(b[i]||0); if(d) return d; } return 0; }
      function pkBestHand(hole, board){
        if (!hole || hole.length !== 5 || !board || board.length < 3) return null;
        var best = null;
        for (var h1=0;h1<4;h1++) for (var h2=h1+1;h2<5;h2++)
          for (var b1=0;b1<board.length-2;b1++) for (var b2=b1+1;b2<board.length-1;b2++) for (var b3=b2+1;b3<board.length;b3++){
            var sc = pkEval5([hole[h1],hole[h2],board[b1],board[b2],board[b3]]);
            if (!best || pkCmpScore(sc,best) > 0) best = sc;
          }
        return best;
      }
      // Hand-strength hint under my own cards: just the English category
      // name ("Straight", "Two Pair", ...). High card shows nothing.
      var HAND_EN = ['High Card', 'Pair', 'Two Pair', 'Three of a Kind',
        'Straight', 'Flush', 'Full House', 'Four of a Kind', 'Straight Flush'];
      function pkHandHint(hole, board){
        if (!hole || hole.length !== 5) return '';
        if (!board || board.length === 0) {
          // Preflop: no board yet. Show what you HOLD among the 5 hole
          // cards — a pair or two pairs. (Straights and flushes are NOT
          // shown preflop: PLO only lets you use 2 hole cards in the
          // final hand, so a 5-card straight/flush in hand is not a made
          // hand. And three/four of a rank in hand is NOT trips/quads:
          // you can only use 2 of them, so it is a Pair — showing
          // "Three of a Kind" preflop and "Pair" after the flop looked
          // like a bug. Two pairs in hand IS two pairs, so it is shown.)
          var counts = {};
          hole.forEach(function(c){ counts[c.r] = (counts[c.r] || 0) + 1; });
          var groups = Object.keys(counts).map(function(r){ return counts[r]; }).sort(function(a,b){ return b-a; });
          if (groups[0] === 2 && groups[1] === 2) return 'Two Pair';
          if (groups[0] >= 2) return 'Pair';
          return '';
        }
        var sc = pkBestHand(hole, board);
        if (!sc || sc[0] < 1) return '';
        if (sc[0] === 8 && sc[1] === 14) return 'Royal Flush';
        return HAND_EN[sc[0]];
      }

      /* ---------- poker sounds (Web Audio, synthesized — no audio files) ----------
         The AudioContext is created/resumed only after a real user gesture
         (browser autoplay rules). Mute state persists in localStorage. */
      // ---- Poker sounds: a real room, not a toy. Everything is
      // noise or low wood — card swishes on felt, woody chip clacks, a
      // soft tap for your turn — plus a barely-there room tone while you
      // sit at a table. No bright chimes, no coin pings, no fanfares.
      // Real recorded sounds (CC BY 4.0, vinish.dev): a card deal on
      // felt, a deck riffle-shuffle, and a coin/chip jingle. These are
      // embedded as data URIs so the single-file build still works.
      var PLO_SND_FILES = {
        deal: 'data:audio/mpeg;base64,SUQzBAAAAAAAI1RTU0UAAAAPAAADTGF2ZjYyLjEyLjEwMgAAAAAAAAAAAAAA//NwwAAAAAAAAAAAAEluZm8AAAAPAAAACAAABZwAPDw8PDw8PDw8PDw8WFhYWFhYWFhYWFhYdHR0dHR0dHR0dHR0dJCQkJCQkJCQkJCQkKysrKysrKysrKysrKzIyMjIyMjIyMjIyMjk5OTk5OTk5OTk5OTk////////////////AAAAAExhdmM2Mi4yOAAAAAAAAAAAAAAAACQC1AAAAAAAAAWcpsoERwAAAAAAAAAAAAAAAAD/82DEAB0TVr4nQUACksiU0ACQAB4BjeDGDMYxwO9//on/+7v/8O7/+jv///8JUlg0Dwypd3f///9Pd3REREREFz8gUFBRBQXF7QOAaAsDxQ4DwUMRERHsgUFDK939EREve/9xQynLPeBQBcBcG4fi73o9wiIlf/oiIfcECiO/y4EVoAh5Z2tttjjjSRRJEEEj/+aAqub5HBqzcPr/82LEGibbLvr7j1ACOEeCtdgWjgSoFwFwvESIkJAiwLyoN48EWEkcDoFg3AsLDyDaODoicXR0RAdEWOCKEUPSwg4hRdiIEQIkXxcIjjpTj8fD8c8XDmORfHBcOiKjzlypYe8XcdF/Fwv8rK4+KR8XKcrHsrLl8vKlyxYeFJcuXlvLeVx7Lynx7yhf5SPiqgAIAAAIiIiIiP/N5tN9//NixA4j28snH4U4Av7/+Ff/jAnE8ZxkHwmjGMxMJwejIxB+D4HonEwyNQiKDcbxoVCUajWNRuNHVXaprClzWSNRp5rGoYx04bFJYuVLDUa2RE6JU41kOZqshznIxp06eYXLFyvKFMoVFiC50VGbmsqFhqXlJcalyo18bS8ry8rLF+VGpT//+NSpSV//8pUeCwNKZwqKaVJkRnHkD//zYsQOI3sG6n2YmAL1PpihGDaP/8MeYmBBv+gdR0lO5YjIYNxiNAwXCIAYAi5ZIuAhgIsgi2RcipFhjRkywWi2DcADKw9cGmiLFgsFosEULXkVLJFhQeWPlqWuRIvkscLpeOEX5Z8sFqWPlvIvLRb+Wf5Y//zhcJQvni8dPT2dP/57/z5+f/52cnM/OBLwmwmxlKr5VqtlQ1Datyv/82DEECK7XrgDz1ACidE6Vxoo2Z8hy+vIchwFHHw9HsRURQihcBcPpUqWLD4QwihFCKEUIodEULo74SR0XiJESIkXjhQuPpcelB8XHo9lihfH2PSw+Hw+L5TKFyhfKSo9Ho9LF/K8oXj7y/lx6VHu3VVY01vVvNVtk530mt6t1b4+lOV/KD4vo2k3VSlXSFTmkyGVM9nXzRRDM4P/82LEFCNq5owBT0gAwnrxmWUSfmg6SpqmzYJBKBK2MzVf0gaTQpvP8DzGIkkX/FfFQaNFRVMUiJGcP0r0AATH7k+5C5N83vLuQppO6f4pPf86Kv+e//P/kqSJES9yZwiS6R1Al3p//9/S/f+//v//Q93STJa/zKz/5n/6plrC1SSk1IgEdOpVR3SYeWqZWRwtKNNzRsPo4U6lhbbj//NixBYlMtqy/49YAPSwFwheosZDVJCYiGJ4BoJoDwl8OeZnB2lpNhxsSVogmiBKiyHSkfNJOoF9HsRz0w5E4V9Pcw8Qp9Q1Y2Ejbh22DZaYduWNT1OVNVH8w63Ov5mYp1zMZ1SeYtFbWuVPj//5bU3Ljm2nzZ2tpzXzQ3s7eqdKVtcJSIs+yhf/Jl4qkImSCkBUGpsM17NcrUNUM//zYsQRGYGeFGXIMAB6quvOf95/9VrkSOmkZanNI7KOVTkQCkaRRz1Vdq3///9q1yJHTSONTmkdlGZUNgq5YKjwV/9R5QdWCo8NSp1GCo8Nfg0MDu/g0o9UeLflTvBWGvwaTEFNRTMuMTAwqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqo=',
        shuffle: 'data:audio/mpeg;base64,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',
        chip: 'data:audio/mpeg;base64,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',
      };
      var PLO_SND = {
        // Play one of the real recorded sounds (data URI). A fresh
        // Audio element each time, so overlapping plays work. Returns
        // false when the file cannot be played (caller falls back).
        playFile: function(name, vol){
          if (this.muted) return true; // muted: handled, no fallback sound
          try {
            var uri = PLO_SND_FILES[name];
            if (!uri) return false;
            var a = new Audio(uri);
            a.volume = (vol == null ? 0.9 : vol);
            var pr = a.play();
            if (pr && pr.catch) pr.catch(function(){});
            return true;
          } catch (e) { return false; }
        },
        ctx: null, reverb: null, _amb: null, _ambOn: false,
        muted: (function(){ try { return localStorage.getItem('ploSoundMuted') === '1'; } catch (e) { return false; } })(),
        ensure: function(){
          if (this.muted) return;
          try {
            if (!this.ctx) {
              this.ctx = new (window.AudioContext || window.webkitAudioContext)();
              // A very short, quiet room reverb — just enough that sounds
              // sit in a space instead of sounding dry and digital.
              this.reverb = this.ctx.createDelay(1);
              this.reverb.delayTime.value = 0.11;
              var fb = this.ctx.createGain(); fb.gain.value = 0.22;
              this.reverb.connect(fb); fb.connect(this.reverb);
              var wet = this.ctx.createGain(); wet.gain.value = 0.18;
              this.reverb.connect(wet); wet.connect(this.ctx.destination);
            }
            if (this.ctx.state === 'suspended') this.ctx.resume();
          } catch (e) {}
        },
        out: function(g, verb){
          if (!this.ctx) return;
          g.connect(this.ctx.destination);
          if (verb && this.reverb) g.connect(this.reverb);
        },
        tone: function(freq, dur, type, vol, delay, slideTo, verb){
          if (this.muted || !this.ctx) return;
          try {
            var t0 = this.ctx.currentTime + (delay || 0);
            var o = this.ctx.createOscillator(), g = this.ctx.createGain();
            o.type = type || 'sine'; o.frequency.setValueAtTime(freq, t0);
            if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, t0 + dur);
            g.gain.setValueAtTime(0.0001, t0);
            g.gain.exponentialRampToValueAtTime(vol || 0.1, t0 + 0.015);
            g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
            o.connect(g); this.out(g, verb);
            o.start(t0); o.stop(t0 + dur + 0.05);
          } catch (e) {}
        },
        noise: function(dur, vol, freq, delay, slideTo, q){
          if (this.muted || !this.ctx) return;
          try {
            var t0 = this.ctx.currentTime + (delay || 0);
            var len = Math.max(1, Math.floor(this.ctx.sampleRate * dur));
            var buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
            var d = buf.getChannelData(0);
            for (var i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
            var src = this.ctx.createBufferSource(); src.buffer = buf;
            var f = this.ctx.createBiquadFilter(); f.type = 'bandpass'; f.frequency.setValueAtTime(freq || 1200, t0); f.Q.value = q || 1.0;
            if (slideTo) f.frequency.exponentialRampToValueAtTime(slideTo, t0 + dur);
            var g = this.ctx.createGain(); g.gain.setValueAtTime(vol || 0.12, t0);
            g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
            src.connect(f); f.connect(g); this.out(g, false);
            src.start(t0);
          } catch (e) {}
        },
        // Room ambience: a barely-there casino room tone (low brown
        // noise + a slow swell). Runs only while you sit at a table, and
        // it is quiet on purpose — you feel the room, you do not hear
        // a loop.
        ambientStart: function(){
          return; // Game sounds off (owner, 2026-11-30): only the turn ding plays.
          if (this.muted || !this.ctx || this._ambOn) return;
          try {
            var ctx = this.ctx;
            var len = ctx.sampleRate * 2;
            var buf = ctx.createBuffer(1, len, ctx.sampleRate);
            var d = buf.getChannelData(0), last = 0;
            for (var i = 0; i < len; i++) {
              var w = Math.random() * 2 - 1;
              last = (last + 0.02 * w) / 1.02;
              d[i] = last * 3.5;
            }
            var src = ctx.createBufferSource(); src.buffer = buf; src.loop = true;
            var f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 320;
            var g = ctx.createGain(); g.gain.value = 0.0;
            g.gain.linearRampToValueAtTime(0.05, ctx.currentTime + 2.5);
            var lfo = ctx.createOscillator(); lfo.frequency.value = 0.07;
            var lg = ctx.createGain(); lg.gain.value = 0.02;
            lfo.connect(lg); lg.connect(g.gain);
            src.connect(f); f.connect(g); g.connect(ctx.destination);
            src.start(); lfo.start();
            this._amb = { src: src, lfo: lfo, g: g };
            this._ambOn = true;
          } catch (e) {}
        },
        ambientStop: function(){
          if (!this._amb) return;
          try {
            var a = this._amb, ctx = this.ctx;
            a.g.gain.linearRampToValueAtTime(0.0, ctx.currentTime + 0.6);
            (function(s, l){ setTimeout(function(){ try { s.stop(); l.stop(); } catch (e) {} }, 700); })(a.src, a.lfo);
          } catch (e) {}
          this._amb = null; this._ambOn = false;
        },
        // A real card deal on felt (recorded sound). Falls back to
        // the soft synth swish if the file cannot be played.
        // The recorded file is ONE card only (0.15s, cut from a longer
        // 4-card recording that sounded muddy when played 3x). The
        // sound matches the number of cards dealt: deal(3) for the
        // flop plays three card sounds, deal(1) for the turn/river
        // plays one — so the sound always matches what lands on the
        // table. Cards land ~120ms apart, like a real quick deal.
        // The recording alone is dry (plain HTML audio, no room), so
        // each card is layered with a warm low thud (the card landing
        // on felt) and a soft swish, both with room reverb — the card
        // sounds alive, not flat.
        deal: function(n){
          return; // Game sounds off (owner, 2026-11-30): only the turn ding plays.
          var self = this;
          var count = Math.max(1, Math.min(5, n || 1));
          for (var i = 0; i < count; i++) {
            (function(k){
              setTimeout(function(){
                if (self.playFile('deal', 0.9)) {
                  self.tone(75, 0.22, 'sine', 0.12, 0.02, 50, true);
                  self.noise(0.10, 0.03, 1400, 0, 700, 1.0);
                  return;
                }
                self.noise(0.14, 0.055, 800, 0, 350, 0.7);
                self.tone(90, 0.16, 'sine', 0.06, 0.08, 55, true);
              }, k * 120);
            })(i);
          }
        },
        // A real deck riffle-shuffle (recorded sound).
        shuffle: function(){
          return; // Game sounds off (owner, 2026-11-30): only the turn ding plays.
          if (this.playFile('shuffle', 0.85)) return;
          this.noise(0.3, 0.07, 1200, 0, 500, 0.8);
        },
        // Real clay chips: a short woody clack, never a sine ping. A few
        // of them, slightly spread, so a stack sounds like a stack.
        // Chips: a soft woody clack, never a jingle. (The recorded coin
        // purse jingle sounded like a bell and the user disliked it, so
        // the file is no longer played here — the synth clack only.)
        chip: function(){
          return; // Game sounds off (owner, 2026-11-30): only the turn ding plays.
          var n = 2 + Math.floor(Math.random() * 2);
          for (var i = 0; i < n; i++) {
            var f = 900 + Math.random() * 700;
            this.noise(0.045, 0.10, f, i * 0.045, 0, 2.2);
          }
          this.tone(140, 0.06, 'sine', 0.05, 0.02, 90);
        },
        click: function(){ this.noise(0.04, 0.07, 1600, 0, 0, 2.0); },
        // Turn alert: a clear, soft "ding" — one clean note, warm and
        // easy to notice on a phone speaker. (The wooden tap was too
        // quiet to notice, so the turn now gets a real ding. This is a
        // single soft note with reverb — not the two-note bell that was
        // removed.)
        turn: function(){
          this.tone(880, 0.35, 'triangle', 0.14, 0, 0, true);
        },
        // Folding: the cards slide away, then a soft muted thud.
        fold: function(){
          return; // Game sounds off (owner, 2026-11-30): only the turn ding plays.
          this.noise(0.22, 0.09, 1600, 0, 400, 0.9);
          this.tone(110, 0.16, 'sine', 0.08, 0.05, 65);
        },
        // A bet is just chips being pushed in — no coin ping.
        bet: function(){
          return; // Game sounds off (owner, 2026-11-30): only the turn ding plays.
          this.chip();
          this.noise(0.14, 0.07, 1200, 0.10, 500, 1.0);
        },
        // Showdown: the hands are turned over — a soft fan of cards,
        // then quiet. No drumroll, no arpeggio.
        drumroll: function(){
          return; // Game sounds off (owner, 2026-11-30): only the turn ding plays.
          for (var i = 0; i < 3; i++) this.noise(0.12, 0.06, 1400 - i * 300, i * 0.09, 500, 0.8);
        },
        // The reveal: a real card turning over (recorded sound).
        reveal: function(){
          return; // Game sounds off (owner, 2026-11-30): only the turn ding plays.
          if (this.playFile('deal', 0.7)) return;
          this.noise(0.16, 0.06, 900, 0, 350, 0.7);
        },
        // Winning: restrained and warm — a low, soft major chord that
        // swells slowly, plus chips sliding toward the winner. No
        // fanfare, no sparkles.
        win: function(){
          return; // Game sounds off (owner, 2026-11-30): only the turn ding plays.
          var self = this;
          [174, 220, 262].forEach(function(f, i){
            self.tone(f, 1.1, 'triangle', 0.045, 0.05 + i * 0.02, 0, true);
          });
          for (var i = 0; i < 4; i++) {
            var f = 900 + Math.random() * 700;
            self.noise(0.045, 0.09, f, 0.25 + i * 0.09, 0, 2.2);
          }
          self.tone(130, 0.5, 'sine', 0.06, 0.3, 90);
        },
        toggle: function(){
          this.muted = !this.muted;
          try { localStorage.setItem('ploSoundMuted', this.muted ? '1' : '0'); } catch (e) {}
          if (this.muted) this.ambientStop();
          if (!this.muted) { this.ensure(); this.click(); }
          pkSoundLabel();
        }
      };
      function pkSoundLabel(){
        var b = document.getElementById('pokerSoundBtn');
        if (b) b.textContent = PLO_SND.muted ? '🔇 صدا' : '🔊 صدا';
      }
      function pkConfetti(tbl){
        var colors = ['#e9bd45', '#f6d878', '#1fd06a', '#ffffff', '#ff9d9d'];
        for (var i = 0; i < 16; i++) {
          var p = document.createElement('div');
          p.className = 'plo-confetti';
          p.style.left = (4 + Math.random() * 92) + '%';
          p.style.background = colors[i % colors.length];
          p.style.animationDelay = (Math.random() * 0.5) + 's';
          tbl.appendChild(p);
          (function(el){ setTimeout(function(){ if (el.parentNode) el.parentNode.removeChild(el); }, 3200); })(p);
        }
      }
      // Circular turn timer: drain the ring on the turn player's seat.
      function pkTickTimer(){
        var tt = document.querySelector('.turn-timer');
        if (!tt || !PKO.table || PKO.table.turn < 0 || !PKO._turnDeadline) return;
        var total = PKO._turnTotal || 30000;
        var left = Math.max(0, PKO._turnDeadline - Date.now());
        var frac = total > 0 ? left / total : 0;
        var ring = tt.querySelector('.turn-ring');
        var secs = tt.querySelector('.turn-secs');
        if (ring) ring.style.strokeDashoffset = (84.8 * (1 - frac)).toFixed(1);
        var s = Math.ceil(left / 1000);
        if (secs) secs.textContent = s;
        tt.classList.toggle('low', s <= 10 && s > 5);
        tt.classList.toggle('crit', s <= 5);
      }
      if (!window._pkTimerStarted) { window._pkTimerStarted = true; setInterval(pkTickTimer, 200); }
      // Count a balance up from one value to another (a win being added).
      // Casino style: it climbs in front of the player's eyes. `prefix`
      // is '+' for the big win ticker; the seat stack has no prefix.
      function pkCountUp(el, from, to, dur, prefix){
        var start = null;
        function step(ts){
          if (!start) start = ts;
          var p = Math.min(1, (ts - start) / dur);
          el.textContent = (prefix || '') + fmtUsd(Math.round(from + (to - from) * p));
          if (p < 1) requestAnimationFrame(step);
        }
        requestAnimationFrame(step);
      }
      // Win celebration, casino style: no rain — the won amount climbs
      // in big glowing digits above the winner's seat, and the winner's
      // stack counts up with it, so the balance is seen rising in front
      // of their eyes. Removed after a few seconds; never covers cards
      // (it floats above the seat, and the hand is already over). Each
      // winner gets their own ticker, at THEIR OWN seat: the seat index
      // in the result is absolute, but the seats on screen are rotated
      // so that I sit at the bottom, so convert to the display seat
      // first — otherwise the amount lands on the wrong person.
      function pkWinCelebration(winners){
        var seats = document.getElementById('ploSeats');
        if (!seats) return;
        var mySeat = PKO.table ? PKO.table.mySeat : -1;
        winners.forEach(function(w){
          var disp = mySeat >= 0 ? (w.seat - mySeat + 6) % 6 : w.seat;
          var pos = PLO_SEAT_POS[disp];
          if (!pos) return;
          var f = document.createElement('div');
          f.className = 'plo-win-amount';
          f.textContent = '+$0.00';
          f.style.left = pos.left;
          f.style.top = pos.top;
          seats.appendChild(f);
          pkCountUp(f, 0, w.amount, 1800, '+$');
          (function(el){ setTimeout(function(){ if (el.parentNode) el.parentNode.removeChild(el); }, 4000); })(f);
        });
      }
      document.addEventListener('pointerdown', function(){ PLO_SND.ensure(); });

      function pkStatus(html){ $("pokerStatus").innerHTML = html; }
      function pkCoins(n){
        PKO.coins = n;
        $("pokerCoinsShow").textContent = faNum(n);
        var bb = $("pokerBalanceShow"); if (bb) bb.textContent = fmtUsd(n);
        if (typeof balance !== 'undefined') { balance = n; if (typeof renderBalance === 'function') renderBalance(); }
      }
      function pkSend(obj){
        if (PKO.ws && PKO.ws.readyState === 1) { PKO.ws.send(JSON.stringify(obj)); return true; }
        var now = Date.now();
        if (!PKO._wsWarnAt || now - PKO._wsWarnAt > 3000) { PKO._wsWarnAt = now; toast('اتصال به سرور قطع است؛ صبر کن وصل شود…'); }
        // An action that could not be sent because the socket is down:
        // try to reconnect right away instead of waiting for the timer.
        if (obj && obj.type === 'action') pkConnect();
        return false;
      }
      // Show the buy-in sheet. A tap that opens it must not also close it:
      // on mobile the same tap's click can land on the sheet's backdrop the
      // moment it appears, so show it after the click has finished, and
      // ignore backdrop taps for a moment after it opens.
      function pkShowBuyModal(){
        PKO._buyShownAt = Date.now();
        setTimeout(function(){
          var bar = $("pokerBuyModal");
          if (bar) bar.classList.remove('hidden');
        }, 80);
      }

      function pkConnect(){
        if (PKO.ws && (PKO.ws.readyState === 0 || PKO.ws.readyState === 1)) return;
        var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
        var ws = new WebSocket(proto + location.host + '/ws');
        PKO.ws = ws;
        ws.onopen = function(){
          var tg = (window.Telegram && window.Telegram.WebApp) ? window.Telegram.WebApp : null;
          if (tg) { try { tg.ready(); tg.expand(); } catch (e) {} }
          var initData = tg ? tg.initData : '';
          PKO.initData = initData;
          if (initData) pkSend({ type: 'auth', initData: initData });
          else pkSend({ type: 'auth', guestName: 'مهمان' });
        };
        ws.onmessage = function(ev){
          var m;
          try { m = JSON.parse(ev.data); } catch (e) { return; }
          if (m.type === 'authed') {
            PKO.authed = true; PKO.userId = m.userId; PKO.name = m.name;
            pkCoins(m.coins);
            var aeb = document.getElementById('adminEntryBtn');
            if (aeb) aeb.classList.toggle('hidden', !m.isAdmin);
            if (m.isAdmin) {
              var ai = document.getElementById('adminIdentity');
              if (ai) ai.textContent = 'ادمین: ' + (m.name || '');
              var ais = document.getElementById('adminIdentitySub');
              if (ais) ais.textContent = m.userId || '';
            }
            if (m.banned) pkStatus('حساب شما مسدود شده است؛ نمی‌توانی وارد میز شوی.');
            pkStatus(m.guest
              ? 'حالت تست (مهمان): ' + m.name + ' — برای بازی واقعی از مینی‌اپ تلگرام باز کن.'
              : 'وصل شدی، ' + m.name + ' — یک میز را انتخاب کن.');
            pkSend({ type: 'list_tables' });
            // Reconnect: re-join the table we were on, so the server marks
            // us online again and live updates resume.
            if (PKO.table && PKO.table.tableId && document.getElementById('view-poker').classList.contains('on')) {
              pkSend({ type: 'join', tableId: PKO.table.tableId });
            }
          } else if (m.type === 'auth_error') {
            pkStatus('ورود ناموفق: ' + m.error);
          } else if (m.type === 'lobby') {
            PKO.tables = m.tables || [];
            pkRenderLobby();
          } else if (m.type === 'table_state') {
            PKO.table = m.table;
            // Turn timer: (re)start the local countdown when a fresh turn
            // begins (new turn seat, or more time left than we have now).
            if (m.table && m.table.turn >= 0) {
              var localLeft = PKO._turnDeadline ? PKO._turnDeadline - Date.now() : 0;
              if (PKO._turnSeat !== m.table.turn || (m.table.turnMsLeft || 0) > localLeft + 500) {
                PKO._turnSeat = m.table.turn;
                PKO._turnDeadline = Date.now() + (m.table.turnMsLeft || 0);
                PKO._turnTotal = (m.table.turnSeconds || 30) * 1000;
              }
            } else if (m.table && m.table.turn < 0) {
              PKO._turnSeat = -1;
            }
            if (typeof m.coins === 'number') pkCoins(m.coins);
            pkRenderTable();
          } else if (m.type === 'coins') {
            pkCoins(m.coins);
          } else if (m.type === 'error') {
            toast(m.error);
            pkStatus(m.error);
          }
        };
        ws.onclose = function(){
          PKO.ws = null; PKO.authed = false;
          pkStatus('اتصال به سرور قطع شد؛ در حال تلاش دوباره…');
          if (PKO.reconnectTimer) clearTimeout(PKO.reconnectTimer);
          PKO.reconnectTimer = setTimeout(function(){
            if (document.getElementById('view-poker').classList.contains('on')) pkConnect();
          }, 1000);
        };
      }

      function pkRenderLobby(){
        var list = $("pokerTableList");
        list.innerHTML = '';
        if (!PKO.tables.length) {
          list.innerHTML = '<p class="stack-line">هنوز میزی نیست.</p>';
          return;
        }
        PKO.tables.forEach(function(t){
          var row = document.createElement('div');
          row.className = 'plo-lobby-row';
          var stateFa = t.stage === 'idle' ? 'در انتظار بازیکن' : 'در حال بازی';
          row.innerHTML = '<div><div class="nm">' + t.name + ' · PLO5</div>' +
            '<div class="meta">بلایند ' + t.stakes + ' · ' + faNum(t.seats) + ' از ' + faNum(t.maxSeats) + ' نفر · ' + stateFa + '</div></div>' +
            '<div class="spacer"></div>';
          var btn = document.createElement('button');
          btn.className = 'btn gold'; btn.type = 'button'; btn.textContent = 'ورود به میز';
          btn.addEventListener('click', function(){
            PLO_SND.ensure(); PLO_SND.click();
            PKO.table = null;
            $("pokerLobby").classList.add('hidden');
            $("pokerTableWrap").classList.remove('hidden');
            document.body.classList.add('plo-full');
            pkSend({ type: 'join', tableId: t.id });
            pkStatus('وارد ' + t.name + ' شدی — یک صندلی خالی را انتخاب کن و با چیپ وارد شو.');
          });
          row.appendChild(btn);
          list.appendChild(row);
        });
      }

      // A seat's inner content only changes when one of these changes —
      // so the seat element is rebuilt only then, and reused otherwise.
      // Reusing the node is what lets the card/seat transitions actually
      // run (a rebuilt node has no "before" state to animate from).
      function pkSeatSig(seat, t, mySeat, winSeatSet, revealedHand, resultKey){
        if (seat.empty) return 'empty:' + (mySeat < 0 ? 'sit' : 'vacant');
        var holeKey = seat.hole ? seat.hole.map(function(c){ return c.s + '-' + c.r; }).join(',') : '';
        var laKey = seat.lastAction ? seat.lastAction.type + ':' + (seat.lastAction.amount || 0) : '';
        var hintKey = '';
        if (seat.seat === mySeat && seat.hole && seat.hole.length === 5 && !seat.folded) hintKey = pkHandHint(seat.hole, t.board) || '';
        return [
          's' + seat.seat,
          'n' + (seat.seat === mySeat ? 'me' : seat.name),
          'av' + (seat.avatar || ''),
          'dc' + (seat.disconnected ? 1 : 0),
          'st' + seat.stack,
          'h' + holeKey, 'hc' + (seat.holeCount || 0),
          'la' + laKey,
          'f' + (seat.folded ? 1 : 0),
          'dl' + (seat.dealer ? 1 : 0),
          'w' + (winSeatSet[seat.seat] ? 1 : 0),
          'tn' + (seat.turn ? 1 : 0),
          'rh' + (revealedHand[seat.seat] || ''),
          'hh' + hintKey,
          'rk' + resultKey
        ].join('|');
      }
      // Hokm-style pick-up: point a card at the winner's seat so the
      // .collect animation flies it there (clamped so it never shoots
      // off-screen). Called with the winner's seat element.
      function pkCollectTo(cardEl, winSeatEl){
        if (!cardEl) return;
        var r = cardEl.getBoundingClientRect();
        var w = winSeatEl ? winSeatEl.getBoundingClientRect() : null;
        var dx = 0, dy = 0;
        if (w) {
          dx = (w.left + w.width / 2) - (r.left + r.width / 2);
          dy = (w.top + w.height / 2) - (r.top + r.height / 2);
          var m = Math.sqrt(dx * dx + dy * dy), max = 170;
          if (m > max) { dx = dx * max / m; dy = dy * max / m; }
        }
        cardEl.style.setProperty('--cx', Math.round(dx) + 'px');
        cardEl.style.setProperty('--cy', Math.round(dy) + 'px');
        cardEl.classList.add('collect');
      }
      // Everything that decides how a seat's cards look, in one string.
      // The cards row is rebuilt ONLY when this changes — so an
      // opponent's card backs are not destroyed and recreated every
      // time the seat's stack/action/turn changes (that churn is what
      // made them flicker in and out). The rest of the seat still
      // rebuilds on the full signature.
      function pkCardsKey(seat, t, winCardSet){
        var holeKey = seat.hole ? seat.hole.map(function(c){ return c.s + '-' + c.r; }).join(',') : '';
        var winKey = '';
        if (seat.hole) seat.hole.forEach(function(c){ if (winCardSet[c.s + '-' + c.r]) winKey += c.s + '-' + c.r + ','; });
        var dim = t.stage === 'showdown' && !(t.lastResult && t.lastResult.byFold) ? '1' : '0';
        return 'h' + holeKey + '|hc' + (seat.holeCount || 0) + '|w' + winKey + '|d' + dim + '|st' + t.stage;
      }
      function pkRenderTable(){
        var t = PKO.table;
        if (!t) return;
        var prev = PKO.prev || { tableId: -1, stage: '', boardLen: 0, pot: 0, myTurn: false, myHole: 0, bets: [], stacks: [] };
        var mySeat = t.mySeat;
        if (mySeat >= 0) { PLO_SND.ensure(); PLO_SND.ambientStart(); }
        else { PLO_SND.ambientStop(); }
        var boardLen = t.board.filter(function(c){ return !!c; }).length;
        var myHole = (mySeat >= 0 && t.seats[mySeat] && t.seats[mySeat].hole) ? t.seats[mySeat].hole.length : 0;
        var iWon = !!(t.lastResult && t.lastResult.winners && t.lastResult.winners.some(function(w){ return w.seat === mySeat; }));
        // At showdown, ONLY the cards that made the winning hand(s) glow:
        // the scoring cards (a pair is 2, two pair is 4, trips is 3, a
        // flush / full house / straight is all 5) — never the kickers, and
        // never all the cards. ONLY the winner's cards glow — never any
        // other player's, even if they hold a pair or a made hand. In a
        // split pot every winner's cards glow (the server sends scoring
        // for each winner, and all of them land in this set).
        var winCardSet = {};
        if (t.stage === 'showdown' && t.lastResult && t.lastResult.winners) {
          t.lastResult.winners.forEach(function(w){
            var hl = w.scoring || w.hand;
            if (hl) hl.forEach(function(c){ winCardSet[c.s + '-' + c.r] = true; });
          });
        }
        // At showdown, the hand each revealed player made (so everyone can
        // see why each hand won or lost, not just the winner's cards).
        var revealedHand = {};
        if (t.stage === 'showdown' && t.lastResult && t.lastResult.revealed) {
          t.lastResult.revealed.forEach(function(r){ revealedHand[r.seat] = r.handEn || r.handFa; });
        }
        // Sounds + visuals driven by what actually changed since the last state.
        if (prev.tableId === t.tableId) {
          if (boardLen > prev.boardLen) PLO_SND.deal(boardLen - prev.boardLen);
          if (myHole > prev.myHole && myHole > 0) PLO_SND.deal(myHole - prev.myHole);
          if (t.pot > prev.pot) PLO_SND.chip();
          // Turn ding: ONLY on my own turn — never for another
          // player's turn. Each player hears the ding only when it
          // is their turn, so the ding is always a "your turn" alert.
          // (A double ding so it is unmistakable.)
          if (t.turn >= 0 && t.turn !== prev.turn && t.myAction) {
            PLO_SND.turn();
            setTimeout(function(){ PLO_SND.turn(); }, 140);
          }
          if (t.stage === 'showdown' && prev.stage !== 'showdown') {
            // Showdown sounds, tight to the visual: the cards are revealed
            // now, so the reveal sound plays now (not 600ms late), and
            // the win sound follows quickly after.
            PLO_SND.drumroll();
            setTimeout(function(){ PLO_SND.reveal(); }, 150);
            // A win sound for the winner — whoever it is, not silence.
            // (It used to play only when I won; when the bot or another
            // player won, the win was silent.)
            if (t.lastResult && t.lastResult.winners && t.lastResult.winners.length) setTimeout(function(){ PLO_SND.win(); }, 700);
          }
        }
        PKO.prev = { tableId: t.tableId, stage: t.stage, boardLen: boardLen, pot: t.pot,
          myTurn: !!t.myAction, myHole: myHole, turn: t.turn,
          bets: t.seats.map(function(s){ return s.bet || 0; }),
          stacks: t.seats.map(function(s){ return s.stack || 0; }) };
        $("pokerPot").textContent = fmtUsd(t.pot);
        var stLbl = $("pokerStakesLabel");
        if (stLbl) stLbl.textContent = 'PLO5 · ' + t.stakes + ' · 6MAX';
        var potEl = document.querySelector('.plo-pot');
        if (potEl) potEl.classList.toggle('hot', prev.tableId === t.tableId && t.pot > prev.pot);
        // A different table (or the first render): drop the cached
        // seat/board nodes so they are rebuilt for this table.
        if (PKO._seatTableId !== t.tableId) {
          PKO._seatTableId = t.tableId;
          PKO._seatEls = {};
          var _b = $("pokerBoard"), _w = $("ploSeats");
          if (_b) _b.innerHTML = '';
          if (_w) _w.innerHTML = '';
        }
        // Board: the 5 slots are reused in place (keyed by card), so a
        // table_state does not destroy and recreate every card — that
        // rebuild is what made the table feel stiff and laggy, and it
        // killed the card transitions (a new node has no "before" state
        // to animate from). Only a slot whose card changed is rebuilt;
        // win/dim classes are updated in place.
        var board = $("pokerBoard");
        var boardIsFresh = prev.tableId !== t.tableId;
        var winSeatEl = null;
        if (t.collecting && t.lastResult && t.lastResult.winners && t.lastResult.winners.length) {
          var wSeat = t.lastResult.winners[0].seat;
          winSeatEl = (PKO._seatEls && PKO._seatEls[wSeat]) || null;
        }
        for (var i = 0; i < 5; i++) {
          var bkey = t.board[i] ? (t.board[i].s + '-' + t.board[i].r) : 'empty';
          var existing = board.children[i];
          var rebuilt = false;
          if (!existing || existing._bkey !== bkey) {
            var fresh;
            if (t.board[i]) {
              fresh = cardEl(t.board[i]);
            } else {
              fresh = document.createElement('div');
              fresh.className = 'pcard'; fresh.style.background = 'rgba(0,0,0,.22)';
              fresh.style.boxShadow = 'inset 0 0 0 2px rgba(255,255,255,.18)';
            }
            fresh._bkey = bkey;
            if (existing) board.replaceChild(fresh, existing);
            else board.appendChild(fresh);
            existing = fresh;
            rebuilt = true;
            if (t.board[i] && (boardIsFresh || i >= prev.boardLen)) {
              existing.classList.add('dealt');
              // Stagger the deal like a real dealer: each new card
              // lands a beat after the previous one (Hokm flyIn feel).
              existing.style.animationDelay = ((i - Math.max(0, prev.boardLen)) * 80) + 'ms';
            }
          }
          var bWin = t.board[i] && winCardSet[t.board[i].s + '-' + t.board[i].r];
          var bDim = t.board[i] && t.stage === 'showdown' && !(t.lastResult && t.lastResult.byFold) && !bWin;
          existing.classList.toggle('win-card', !!bWin);
          existing.classList.toggle('dim', !!bDim);
          if (!rebuilt) existing.classList.remove('dealt');
          // Pick-up: when the server says the hand is being collected,
          // fly this card toward the winner's seat and fade it out.
          if (t.collecting && t.board[i]) pkCollectTo(existing, winSeatEl);
          else existing.classList.remove('collect');
        }
        while (board.children.length > 5) board.removeChild(board.lastChild);
        // Seats around the oval; my seat is always at the bottom.
        // Seat elements are reused in place (keyed by seat index) and
        // their inner content is rebuilt only when its signature
        // changed — so a table_state no longer destroys and recreates
        // every seat. Position and classes are updated every render.
        var wrap = $("ploSeats");
        PKO._seatEls = PKO._seatEls || {};
        var winSeatSet = {};
        if (t.lastResult && t.lastResult.winners) t.lastResult.winners.forEach(function(w){ winSeatSet[w.seat] = true; });
        // Everything about the last result that can change a seat's
        // cards (which cards glow, which dim) in one string.
        var resultKey = '';
        if (t.lastResult) {
          resultKey = 'stg' + t.stage + '|bf' + (t.lastResult.byFold ? 1 : 0) + '|w' +
            (t.lastResult.winners || []).map(function(w){
              var hl = w.scoring || w.hand || [];
              return w.seat + ':' + hl.map(function(c){ return c.s + '-' + c.r; }).join(',');
            }).join(';');
        }
        t.seats.forEach(function(seat){
          var disp = mySeat >= 0 ? (seat.seat - mySeat + 6) % 6 : seat.seat;
          var pos = PLO_SEAT_POS[disp];
          var sig = pkSeatSig(seat, t, mySeat, winSeatSet, revealedHand, resultKey);
          var el = PKO._seatEls[seat.seat];
          if (!el) {
            el = document.createElement('div');
            PKO._seatEls[seat.seat] = el;
          }
          el.className = 'oseat' + (seat.seat === mySeat ? ' me' : '') + (seat.folded ? ' folded' : '') + (seat.turn ? ' turn' : '') + (winSeatSet[seat.seat] ? ' winner' : '') + (disp === 4 || disp === 5 ? ' side-l' : '') + (disp === 1 || disp === 2 ? ' side-r' : '');
          el.style.left = pos.left;
          el.style.top = pos.top;
          if (el._sig !== sig) {
            // Keep the cards row: it is rebuilt only when the hole
            // state changes (pkCardsKey below), not on every signature
            // change — destroying and recreating the card backs on
            // every stack/action/turn change made them flicker.
            var keptCards = el.querySelector('.cards');
            if (keptCards) keptCards.remove();
            el.innerHTML = '';
            if (seat.empty) {
              if (mySeat < 0) {
                var sit = document.createElement('button');
                sit.className = 'btn gold sit-btn'; sit.type = 'button'; sit.textContent = 'SIT';
                sit.addEventListener('click', function(){
                  PLO_SND.ensure(); PLO_SND.click();
                  PKO.pendingSeat = seat.seat;
                  pkShowBuyModal();
                  pkStatus('صندلی ' + faNum(seat.seat + 1) + ' را انتخاب کردی — حالا مبلغ ورود را بزن ($0.10 تا $2.00).');
                  toast('مبلغ ورود را انتخاب کن');
                });
                el.appendChild(sit);
              } else {
                var em = document.createElement('div');
                em.className = 'oinfo'; em.textContent = 'خالی';
                el.appendChild(em);
              }
            } else {
              if (seat.seat === mySeat && seat.hole && seat.hole.length === 5 && !seat.folded) {
                var hint = document.createElement('div');
                hint.className = 'hand-hint';
                hint.textContent = pkHandHint(seat.hole, t.board) || '';
                el.appendChild(hint);
              }
              // The seat pill is deliberately minimal — just the name and the
              // stack. The bet lives as chips in front of the seat (like a
              // real table), the turn is the gold border + the timer ring,
              // and a fold is the dimmed seat. With 6 players at the table
              // that keeps the felt readable instead of crowded.
              var info = document.createElement('div');
              info.className = 'oinfo';
              var avHtml = seat.avatar ? '<img class="oavatar" src="' + seat.avatar + '" alt="">' : '';
              var dotHtml = '<span class="on-dot ' + (seat.disconnected ? 'off' : 'on') + '" title="' + (seat.disconnected ? 'آفلاین' : 'آنلاین') + '"></span>';
              info.innerHTML = avHtml + dotHtml + '<b>' + (seat.seat === mySeat ? 'تو' : seat.name) + '</b>' +
                (seat.disconnected ? ' <span class="disc">· قطع</span>' : '') +
                '<br><span class="stack-val">' + fmtUsd(seat.stack) + '</span>';
              el.appendChild(info);
              // The player's last action this street, as a small badge under
              // their name — so everyone at the table can see at a glance
              // who folded, who checked, and who bet how much.
              if (seat.lastAction && seat.inHand) {
                var la = seat.lastAction;
                var act = document.createElement('div');
                var actTxt = '', actCls = 'oact';
                if (la.type === 'fold') { actTxt = 'فولد'; actCls += ' fold'; }
                else if (la.type === 'check') { actTxt = 'چک'; actCls += ' check'; }
                else if (la.type === 'call') { actTxt = 'کال ' + fmtUsd(la.amount || 0); actCls += ' call'; }
                else if (la.type === 'bet') { actTxt = 'شرط ' + fmtUsd(la.amount || 0); actCls += ' bet'; }
                else if (la.type === 'raise') { actTxt = 'ریز ' + fmtUsd(la.amount || 0); actCls += ' bet'; }
                else if (la.type === 'allin') { actTxt = 'آل‌این ' + fmtUsd(la.amount || 0); actCls += ' allin'; }
                if (actTxt) { act.className = actCls; act.textContent = actTxt; el.appendChild(act); }
              }
              // At a fresh showdown, a winner's stack counts up from what it
              // was to what it is now — long and glowing, so the won amount
              // is seen being added to the balance, casino style.
              if (t.stage === 'showdown' && prev.stage !== 'showdown' && prev.tableId === t.tableId && prev.stacks) {
                var prevStack = prev.stacks[seat.seat] || 0;
                if (seat.stack > prevStack) {
                  var sv = info.querySelector('.stack-val');
                  if (sv) {
                    sv.classList.add('counting');
                    pkCountUp(sv, prevStack, seat.stack, 1800);
                    (function(el){ setTimeout(function(){ el.classList.remove('counting'); }, 2000); })(sv);
                  }
                }
              }
              if (t.stage === 'showdown' && revealedHand[seat.seat] && seat.seat !== mySeat) {
                var sh = document.createElement('div');
                sh.className = 'showdown-hand';
                sh.textContent = revealedHand[seat.seat];
                el.appendChild(sh);
              }
              if (seat.dealer) {
                var d = document.createElement('span');
                d.className = 'dealer'; d.textContent = 'D';
                el.appendChild(d);
              }
              if (winSeatSet[seat.seat]) {
                var cr = document.createElement('span');
                cr.className = 'crown'; cr.textContent = '👑';
                el.appendChild(cr);
              }
              // Circular turn timer above the player whose turn it is.
              if (seat.turn) {
                var tt = document.createElement('div');
                tt.className = 'turn-timer';
                tt.innerHTML = '<svg viewBox="0 0 34 34" width="34" height="34"><circle cx="17" cy="17" r="13.5" fill="rgba(0,0,0,.6)" stroke="rgba(255,255,255,.18)" stroke-width="3"/><circle class="turn-ring" cx="17" cy="17" r="13.5" fill="none" stroke="#2bff88" stroke-width="3" stroke-linecap="round" stroke-dasharray="84.8" stroke-dashoffset="0" transform="rotate(-90 17 17)"/><text class="turn-secs" x="17" y="21" text-anchor="middle">30</text></svg>';
                el.appendChild(tt);
              }
            }
            // Put the kept cards row back at the top of the seat
            // (only for an occupied seat — an empty seat shows no cards).
            if (keptCards && !seat.empty) el.insertBefore(keptCards, el.firstChild);
            el._sig = sig;
          }
          // The cards row: rebuilt ONLY when the hole state changes
          // (pkCardsKey) — never on a stack/action/turn change — so
          // the opponent's backs stay put instead of flickering.
          if (seat.empty) {
            el._cardsKey = null;
          } else {
            var ck = pkCardsKey(seat, t, winCardSet);
            if (el._cardsKey !== ck) {
              el._cardsKey = ck;
              var cardsEl = el.querySelector('.cards');
              if (!cardsEl) { cardsEl = document.createElement('div'); cardsEl.className = 'cards'; el.insertBefore(cardsEl, el.firstChild); }
              cardsEl.innerHTML = '';
              if (seat.hole && seat.hole.length) {
                var freshHole = (seat.seat === mySeat) && prev.tableId === t.tableId && myHole > prev.myHole;
                seat.hole.forEach(function(c, ci){
                  var hc = cardEl(c, { small: true });
                  if (winCardSet[c.s + '-' + c.r]) hc.classList.add('win-card');
                  else if (t.stage === 'showdown' && !(t.lastResult && t.lastResult.byFold)) hc.classList.add('dim');
                  if (freshHole) {
                    hc.classList.add('dealt');
                    hc.style.animationDelay = (ci * 80) + 'ms';
                  }
                  cardsEl.appendChild(hc);
                });
              } else {
                for (var k = 0; k < (seat.holeCount || 0); k++) cardsEl.appendChild(cardBackEl(true));
                if (!seat.holeCount) cardsEl.innerHTML = '<span style="color:rgba(255,255,255,.5); font-size:11px">—</span>';
              }
            }
          }
          if (el.parentNode !== wrap) wrap.appendChild(el);
        });
        // Pick-up (Hokm-style collect): once every seat is in the DOM,
        // fly each hole card toward the winner's seat and fade it out.
        // (Board cards are handled in the board loop above.)
        t.seats.forEach(function(seat){
          var el = PKO._seatEls[seat.seat];
          if (!el) return;
          var hcs = el.querySelectorAll('.cards .pcard');
          for (var k = 0; k < hcs.length; k++) {
            if (t.collecting) pkCollectTo(hcs[k], winSeatEl);
            else hcs[k].classList.remove('collect');
          }
        });
        // Buy-in modal: only after tapping SIT (or via + شارژ چیپ while seated).
        var buyBar = $("pokerBuyModal");
        if (buyBar) buyBar.classList.toggle('hidden', !((mySeat < 0 && PKO.pendingSeat >= 0) || PKO.topupOpen));
        var topupBtn = $("pokerTopupBtn");
        if (topupBtn) topupBtn.classList.toggle('hidden', mySeat < 0);
        // Broke prompt: my stack is below the big blind — top up now
        // or I am stood up from the table after 30 seconds.
        var mySeatObj = mySeat >= 0 ? t.seats[mySeat] : null;
        var brokeBar = $("pokerBroke");
        if (brokeBar) brokeBar.classList.toggle('hidden', !(mySeatObj && mySeatObj.broke));
        if (mySeatObj && mySeatObj.broke) pkStatus('موجودیت تموم شد! شارژ کن تا ادامه بدی، وگرنه از میز خارج می‌شی.');
        // Actions
        var showActions = !!(t.myAction && t.stage !== 'showdown');
        $("pokerActions").classList.toggle('hidden', !showActions);
        var bottomBar = $("pokerBottomBar");
        if (bottomBar) bottomBar.classList.toggle('my-turn', showActions);
        if (!showActions && $("pkRaiseWrap")) $("pkRaiseWrap").classList.add('hidden');
        // The bottom status always shows the live player count at the table.
        var seatedN = t.seats.filter(function(s){ return !s.empty; }).length;
        var countTxt = ' · ' + faNum(seatedN) + ' بازیکن سر میز';
        if (showActions) {
          var toCall = t.myAction.toCall;
          $("pkCall").textContent = toCall > 0 ? 'کال ' + fmtUsd(Math.min(toCall, t.myAction.stack)) : 'چک';
          // Rules: fold is only offered when there is a bet to face — when
          // the call is free, checking is the move (folding for free is not
          // a real option). And check itself is never offered while a bet
          // stands: the button becomes کال then.
          $("pkFold").disabled = toCall === 0;
          pkUpdateRaise(t);
          pkStatus('نوبت توست. ' + (toCall > 0 ? 'برای ماندن باید ' + fmtUsd(toCall) + ' کال کنی تا شرطت بشه ' + fmtUsd(t.currentBet) + '.' : 'می‌توانی چک کنی یا شرط ببندی.') + countTxt + '.');
        } else if (t.stage !== 'idle') {
          pkStatus('مرحله: ' + (PLO_STAGE_FA[t.stage] || t.stage) +
            (t.turn >= 0 && t.seats[t.turn] && !t.seats[t.turn].empty ? ' · نوبت ' + (t.seats[t.turn].seat === mySeat ? 'تو' : t.seats[t.turn].name) : '') + countTxt + '.');
        }
        if (t.lastResult) {
          $("pokerResult").textContent = t.lastResult.text;
        } else if (t.stage === 'idle') {
          $("pokerResult").textContent = '';
          pkStatus(seatedN >= 2
            ? 'دست بعد چند ثانیه دیگر شروع می‌شود.' + countTxt + '.'
            : (seatedN === 1
              ? '۱ بازیکن سر میز است — با نشستن ۱ نفر دیگر دست شروع می‌شود.'
              : 'میز خالی است — برای شروع بازی بنشین.'));
        }
        // Win celebration: gold glow + confetti, only on a fresh showdown win.
        // The won amount climbs in big digits above each winner's seat.
        var tbl = document.getElementById('ploTable');
        if (tbl) {
          if (t.stage === 'showdown' && prev.stage !== 'showdown' && t.lastResult && t.lastResult.winners && t.lastResult.winners.length) {
            pkWinCelebration(t.lastResult.winners);
            if (iWon) {
              tbl.classList.add('win');
              pkConfetti(tbl);
            }
          } else if (t.stage !== 'showdown') {
            tbl.classList.remove('win');
          }
        }
      }

      // Custom raise slider: min = the table's minimum raise, max = the
      // whole stack (all-in). Three buttons only: fold, check/call, bet.
      function pkUpdateRaise(t){
        var wrap = $("pkRaiseWrap"), range = $("pkRaiseRange"), btn = $("pkRaiseBtn");
        if (!wrap || !range || !btn) return;
        var a = t.myAction; if (!a) { wrap.classList.add('hidden'); btn.disabled = true; btn.textContent = 'شرط'; return; }
        var minTo = (a.minRaiseTo != null ? a.minRaiseTo : a.potRaiseTo);
        var maxTo = (a.maxBet != null ? a.maxBet : a.potRaiseTo);
        if (!maxTo || maxTo <= t.currentBet) { wrap.classList.add('hidden'); btn.disabled = true; btn.textContent = 'شرط'; return; }
        wrap.classList.remove('hidden');
        range.min = minTo; range.max = maxTo; range.step = 1;
        // A new decision point (new turn, new street, or a new bet to face)
        // starts at the minimum raise, so a leftover all-in from the last
        // turn can never be bet by a stray tap. While the same decision is
        // open, the slider keeps the player's own value.
        var key = t.tableId + ':' + t.turn + ':' + t.stage + ':' + t.currentBet + ':' + t.pot;
        var v = parseInt(range.value, 10);
        if (PKO._raiseKey !== key) { PKO._raiseKey = key; v = minTo; range.value = v; }
        else if (!v || v < minTo || v > maxTo) { v = minTo; range.value = v; }
        btn.textContent = (a.toCall > 0 ? 'ریز تا ' : 'شرط ') + fmtUsd(v);
        btn.disabled = v <= t.currentBet;
      }

      function pkBuy(amount){
        if (!PKO.table) { toast('اول وارد یک میز شو'); return; }
        PLO_SND.ensure(); PLO_SND.chip();
        var t = PKO.table;
        PKO.topupOpen = false;
        if (t.mySeat >= 0) {
          pkSend({ type: 'topup', tableId: t.tableId, amount: amount });
        } else {
          // Sit only on the seat the player tapped. No auto-assign: if
          // no seat was chosen, tell them to tap one instead of silently
          // putting them on the first empty seat.
          if (PKO.pendingSeat < 0) { toast('اول یک صندلی را انتخاب کن'); return; }
          var seat = PKO.pendingSeat;
          pkSend({ type: 'sit', tableId: t.tableId, seat: seat, buyin: amount });
          PKO.pendingSeat = -1;
        }
        var m = $("pokerBuyModal"); if (m) m.classList.add('hidden');
      }
      $("pokerBuy10").addEventListener('click', function(){ pkBuy(10); });
      $("pokerBuy50").addEventListener('click', function(){ pkBuy(50); });
      $("pokerBuy200").addEventListener('click', function(){ pkBuy(200); });
      $("pokerBuyCancel").addEventListener('click', function(){
        PLO_SND.ensure(); PLO_SND.click();
        PKO.pendingSeat = -1; PKO.topupOpen = false;
        var m = $("pokerBuyModal"); if (m) m.classList.add('hidden');
      });
      $("pokerBuyModal").addEventListener('click', function(e){
        if (e.target === this) {
          if (PKO._buyShownAt && Date.now() - PKO._buyShownAt < 300) return;
          PKO.pendingSeat = -1; PKO.topupOpen = false;
          this.classList.add('hidden');
        }
      });
      $("pokerTopupBtn").addEventListener('click', function(){
        PKO.topupOpen = !PKO.topupOpen;
        PLO_SND.ensure(); PLO_SND.click();
        if (PKO.topupOpen) pkShowBuyModal();
        else { var bar = $("pokerBuyModal"); if (bar) bar.classList.add('hidden'); }
        if (PKO.topupOpen) pkStatus('مبلغ شارژ را انتخاب کن ($0.10 تا $2.00).');
      });
      $("pokerBrokeTopupBtn").addEventListener('click', function(){
        PKO.topupOpen = true;
        PLO_SND.ensure(); PLO_SND.click();
        pkShowBuyModal();
        pkStatus('مبلغ شارژ را انتخاب کن ($0.10 تا $2.00).');
      });
      $("pokerLeaveBtn").addEventListener('click', function(){
        if (!PKO.table) return;
        PLO_SND.ensure(); PLO_SND.click(); PLO_SND.ambientStop();
        pkSend({ type: 'leave', tableId: PKO.table.tableId });
        PKO.table = null;
        PKO.pendingSeat = -1; PKO.topupOpen = false;
        var lm = $("pokerBuyModal"); if (lm) lm.classList.add('hidden');
        $("pokerTableWrap").classList.add('hidden');
        document.body.classList.remove('plo-full');
        $("pokerLobby").classList.remove('hidden');
        pkSend({ type: 'list_tables' });
      });
      $("pokerBackLobbyBtn").addEventListener('click', function(){
        PLO_SND.ensure(); PLO_SND.click(); PLO_SND.ambientStop();
        if (PKO.table && PKO.table.mySeat >= 0) {
          pkSend({ type: 'leave', tableId: PKO.table.tableId });
        }
        PKO.table = null;
        PKO.pendingSeat = -1; PKO.topupOpen = false;
        var lm2 = $("pokerBuyModal"); if (lm2) lm2.classList.add('hidden');
        $("pokerTableWrap").classList.add('hidden');
        document.body.classList.remove('plo-full');
        $("pokerLobby").classList.remove('hidden');
        pkSend({ type: 'list_tables' });
      });
      $("pokerRefreshBtn").addEventListener('click', function(){ PLO_SND.ensure(); PLO_SND.click(); pkSend({ type: 'list_tables' }); });
      $("pkFold").addEventListener('click', function(){ if (PKO.table) { PLO_SND.ensure(); PLO_SND.fold(); pkSend({ type: 'action', tableId: PKO.table.tableId, action: 'fold' }); } });
      $("pkCall").addEventListener('click', function(){ if (PKO.table) { PLO_SND.ensure(); PLO_SND.chip(); pkSend({ type: 'action', tableId: PKO.table.tableId, action: 'call' }); } });
      var pkRange = $("pkRaiseRange");
      if (pkRange) pkRange.addEventListener('input', function(){
        var t = PKO.table; if (!t || !t.myAction) return;
        var v = parseInt(pkRange.value, 10) || 0;
        $("pkRaiseBtn").textContent = (t.myAction.toCall > 0 ? 'ریز تا ' : 'شرط ') + fmtUsd(v);
      });
      $("pkRaiseBtn").addEventListener('click', function(){
        var t = PKO.table; if (!t || !t.myAction) return;
        var v = parseInt($("pkRaiseRange").value, 10);
        PLO_SND.ensure(); PLO_SND.bet();
        pkSend({ type: 'action', tableId: t.tableId, action: 'raise', amount: v });
      });
      $("pkAllinBtn").addEventListener('click', function(){
        var t = PKO.table; if (!t || !t.myAction) return;
        var maxTo = (t.myAction.maxBet != null ? t.myAction.maxBet : t.myAction.potRaiseTo);
        var range = $("pkRaiseRange"); if (!range) return;
        range.value = maxTo;
        $("pkRaiseBtn").textContent = (t.myAction.toCall > 0 ? 'ریز تا ' : 'شرط ') + fmtUsd(maxTo);
        PLO_SND.ensure(); PLO_SND.click();
      });
      $("pokerSoundBtn").addEventListener('click', function(){ PLO_SND.toggle(); });
      pkSoundLabel();
      // Connect as soon as the Mini App opens, not only when entering the
      // poker view: the admin button in the Profile view depends on the
      // 'authed' message, and without this it never arrived for users who
      // opened Profile first.
      pkConnect();

      // Build stamp: the server replaces __APP_VERSION__ in the served HTML
      // with the git commit (or a start timestamp when git is unavailable),
      // so the lobby shows exactly which build is live — no more guessing
      // whether a redeploy took. If the page was opened as a static file
      // the placeholder survives unreplaced, so the line stays empty.
      (function(){
        var vEl = document.getElementById('ploVer');
        if (!vEl) return;
        var v = vEl.getAttribute('data-ver') || '';
        if (v && v.indexOf('__APP_VERSION__') !== 0) vEl.textContent = 'نسخه ' + v;
      })();

      // Enter the poker view: connect and show the lobby.
      (function(){
        var _showView = showView;
        showView = function(name){
          _showView(name);
          var av = document.getElementById('view-admin');
          if (av) av.classList.remove('on');
          if (name === 'bonus' && typeof wheelStatus === 'function') wheelStatus();
          if (name === 'poker') {
            $("pokerTableWrap").classList.add('hidden');
            document.body.classList.remove('plo-full');
            $("pokerLobby").classList.remove('hidden');
            pkConnect();
            pkSend({ type: 'list_tables' });
          }
        };
      })();

      /* ================= ADMIN DASHBOARD (server-verified) =================
         The entry button is only shown when the server says this user is an
         admin (authed.isAdmin). Every admin call re-sends initData and the
         server re-verifies it + TELEGRAM_ADMIN_IDS. Destructive actions
         (subtract, ban) ask for confirmation first. */
      function pkShowAdmin(){
        showView('games');
        document.querySelectorAll('.view').forEach(function(v){ v.classList.remove('on'); });
        $('view-admin').classList.add('on');
        window.scrollTo({ top: 0 });
        admLoadStats();
        admLoadLog();
      }
      var adminEntryBtn = document.getElementById('adminEntryBtn');
      if (adminEntryBtn) adminEntryBtn.addEventListener('click', pkShowAdmin);
      function admApi(path, method, body){
        return fetch(path, {
          method: method,
          headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': PKO.initData || '' },
          body: body ? JSON.stringify(body) : undefined,
        }).then(function(r){
          return r.json().then(function(j){ return { ok: r.ok, status: r.status, json: j }; });
        }).catch(function(e){ return { ok: false, status: 0, json: { error: String(e) } }; });
      }
      function admLoadStats(){
        admApi('/api/admin/stats', 'GET').then(function(r){
          if (!r.ok) { $('adminStatus').textContent = 'خطا در گرفتن آمار: ' + (r.json.error || r.status); return; }
          $('admStatUsers').textContent = faNum(r.json.totalUsers);
          $('admStatOnline').textContent = faNum(r.json.onlineNow);
          $('admStatCoins').textContent = fmtUsd(r.json.coinsInCirculation);
          $('admStatBanned').textContent = faNum(r.json.bannedCount);
        });
      }
      var ADM_ACT_FA = { add_coins: 'افزودن دلار', subtract_coins: 'کم‌کردن دلار', ban: 'بن', unban: 'رفع بن' };
      function admLoadLog(){
        admApi('/api/admin/log', 'GET').then(function(r){
          var list = $('admLogList');
          if (!r.ok || !r.json.entries || !r.json.entries.length) {
            list.innerHTML = '<p class="stack-line">هنوز اقدامی ثبت نشده است.</p>';
            return;
          }
          list.innerHTML = '';
          r.json.entries.forEach(function(e){
            var row = document.createElement('div');
            row.className = 'adm-log-row';
            var actFa = ADM_ACT_FA[e.action] || e.action;
            var actCls = (e.action === 'ban' || e.action === 'subtract_coins') ? 'act-ban' : 'act-coins';
            var detail = e.amount != null ? (' · ' + faNum(e.amount) + ' $') : '';
            if (e.reason) detail += ' · ' + e.reason;
            row.innerHTML = '<span class="' + actCls + '">' + actFa + '</span>' +
              ' · کاربر <b>' + e.tgId + '</b>' + detail +
              '<br><span class="when">ادمین ' + (e.admin || '—') + ' · ' + new Date(e.at).toLocaleString('fa-IR') + '</span>';
            list.appendChild(row);
          });
        });
      }
      function admTgId(){ return $('admTgId').value.trim(); }
      function admAmount(){ return Math.round(Number($('admAmount').value) * 100); } // the admin types dollars; the server stores cents
      function admRenderUser(j){
        $('admUserCard').classList.remove('hidden');
        $('admUId').textContent = j.tgId + ' (' + j.userId + ')';
        $('admUCoins').textContent = fmtUsd(j.coins);
        $('admUStatus').textContent = j.banned ? 'بن‌شده' + (j.ban && j.ban.reason ? ' · ' + j.ban.reason : '') : 'فعال';
        $('admUSeat').textContent = (j.seated && j.seated.length)
          ? j.seated.map(function(s){ return s.table + ' · صندلی ' + faNum(s.seat + 1) + ' · ' + fmtUsd(s.stack); }).join('، ')
          : 'سر میز نیست';
        $('admResult').textContent = '';
      }
      $('admLookupBtn').addEventListener('click', function(){
        admApi('/api/admin/user?tgId=' + encodeURIComponent(admTgId()), 'GET').then(function(r){
          if (!r.ok) { $('adminStatus').textContent = 'خطا: ' + (r.json.error || r.status); return; }
          admRenderUser(r.json);
          $('adminStatus').textContent = 'کاربر پیدا شد.';
        });
      });
      $('admAddBtn').addEventListener('click', function(){
        admApi('/api/admin/coins', 'POST', { tgId: admTgId(), amount: admAmount() }).then(function(r){
          if (!r.ok) { $('adminStatus').textContent = 'خطا: ' + (r.json.error || r.status); return; }
          $('adminStatus').textContent = 'انجام شد؛ موجودی جدید کاربر: ' + fmtUsd(r.json.coins) + '.';
          admLoadStats(); admLoadLog(); admRenderUser({ tgId: r.json.tgId, userId: r.json.userId, coins: r.json.coins, banned: false, seated: [] });
        });
      });
      $('admSubBtn').addEventListener('click', function(){
        var amt = admAmount();
        if (!confirm('مطمئن هستی ' + fmtUsd(amt) + ' از کاربر ' + admTgId() + ' کم شود؟')) return;
        admApi('/api/admin/coins', 'POST', { tgId: admTgId(), amount: -amt }).then(function(r){
          if (!r.ok) { $('adminStatus').textContent = 'خطا: ' + (r.json.error || r.status); return; }
          $('adminStatus').textContent = 'انجام شد؛ موجودی جدید کاربر: ' + fmtUsd(r.json.coins) + '.';
          admLoadStats(); admLoadLog();
        });
      });
      $('admBanBtn').addEventListener('click', function(){
        if (!confirm('مطمئن هستی کاربر ' + admTgId() + ' بن شود؟ او فوراً از میزها بیرون انداخته می‌شود و دیگر نمی‌تواند بازی کند.')) return;
        admApi('/api/admin/ban', 'POST', { tgId: admTgId(), reason: $('admReason').value.trim() || 'بن توسط ادمین' }).then(function(r){
          if (!r.ok) { $('adminStatus').textContent = 'خطا: ' + (r.json.error || r.status); return; }
          $('adminStatus').textContent = 'کاربر ' + admTgId() + ' بن شد.';
          admLoadStats(); admLoadLog();
        });
      });
      $('admUnbanBtn').addEventListener('click', function(){
        if (!confirm('رفع بن کاربر ' + admTgId() + ' انجام شود؟')) return;
        admApi('/api/admin/unban', 'POST', { tgId: admTgId() }).then(function(r){
          if (!r.ok) { $('adminStatus').textContent = 'خطا: ' + (r.json.error || r.status); return; }
          $('adminStatus').textContent = 'بن کاربر ' + admTgId() + ' رفع شد.';
          admLoadStats(); admLoadLog();
        });
      });
      $('admRefreshBtn').addEventListener('click', function(){ admLoadStats(); admLoadLog(); });
