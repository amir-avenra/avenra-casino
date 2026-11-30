      "use strict";
      /* ================= PENALTY SHOOTOUT (online 1v1, server-authoritative) =================
         Two players, 5 penalties each, simultaneous choice (15s). Shot zone
         === dive zone -> save, otherwise goal. Sudden death on a tie,
         early finish when the trailing player cannot catch up. Winner
         takes the whole pot. A temporary bot fills in for testing.
         This client only renders what the server sends and plays the
         ball + keeper animations — it never decides the result. */
      var PK = {
        match: null, lobby: null, queued: false,
        _lastKickKey: '', _timerInt: null, _ballRaf: null, _wsHooked: null,
      };
      var PEN_ZONE_FA = ['بالا چپ', 'بالا وسط', 'بالا راست', 'پایین چپ', 'پایین وسط', 'پایین راست'];
      var PEN_ZONE_POS = [ // fractions of the goal box (x, y)
        [1 / 6, 1 / 4], [3 / 6, 1 / 4], [5 / 6, 1 / 4],
        [1 / 6, 3 / 4], [3 / 6, 3 / 4], [5 / 6, 3 / 4],
      ];
      var PEN_DIVE_ROT = [-70, 0, 70, -82, 0, 82]; // degrees per zone: side dives go near-horizontal so the keeper clearly covers the corner

      /* ---------- penalty sounds (Web Audio, synthesized) ----------
         The game had no sound at all, which made it feel flat. These
         are built from the same engine as the poker sounds, but they
         are penalty-specific: a kick thump, a crowd roar on goal, a
         glove thud + crowd "ooh" on a save, and a referee whistle.
         They share the poker mute flag (localStorage ploSoundMuted),
         so the 🔊 button silences them too. */
      var PEN_SND = {
        ctx: null, master: null, muted: false,
        init: function(){
          try { this.muted = localStorage.getItem('ploSoundMuted') === '1'; } catch (e) { this.muted = false; }
        },
        ensure: function(){
          if (this.muted) return false;
          try {
            if (!this.ctx) {
              var AC = window.AudioContext || window.webkitAudioContext;
              if (!AC) return false;
              this.ctx = new AC();
              this.master = this.ctx.createGain();
              this.master.gain.value = 0.9;
              this.master.connect(this.ctx.destination);
            }
            if (this.ctx.state === 'suspended') this.ctx.resume();
            return true;
          } catch (e) { return false; }
        },
        tone: function(freq, dur, type, vol, delay, slideTo){
          if (!this.ensure()) return;
          var t0 = this.ctx.currentTime + (delay || 0);
          var o = this.ctx.createOscillator(), g = this.ctx.createGain();
          o.type = type || 'sine'; o.frequency.setValueAtTime(freq, t0);
          if (slideTo) o.frequency.exponentialRampToValueAtTime(Math.max(20, slideTo), t0 + dur);
          g.gain.setValueAtTime(0, t0);
          g.gain.linearRampToValueAtTime(vol || 0.2, t0 + 0.012);
          g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
          o.connect(g); g.connect(this.master);
          o.start(t0); o.stop(t0 + dur + 0.05);
        },
        noise: function(dur, vol, freq, delay, slideTo, q){
          if (!this.ensure()) return;
          var t0 = this.ctx.currentTime + (delay || 0);
          var len = Math.max(1, Math.floor(this.ctx.sampleRate * dur));
          var buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
          var d = buf.getChannelData(0);
          for (var i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
          var src = this.ctx.createBufferSource(); src.buffer = buf;
          var f = this.ctx.createBiquadFilter(); f.type = 'bandpass';
          f.frequency.setValueAtTime(freq || 1000, t0);
          if (slideTo) f.frequency.exponentialRampToValueAtTime(Math.max(40, slideTo), t0 + dur);
          f.Q.value = q || 1;
          var g = this.ctx.createGain();
          g.gain.setValueAtTime(0, t0);
          g.gain.linearRampToValueAtTime(vol || 0.2, t0 + 0.05);
          g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
          src.connect(f); f.connect(g); g.connect(this.master);
          src.start(t0); src.stop(t0 + dur + 0.05);
        },
        // The ball being struck: a low thump + the snap of the boot.
        kick: function(){
          this.tone(75, 0.2, 'sine', 0.55, 0, 38);
          this.noise(0.09, 0.28, 1100, 0, 500, 1);
        },
        // A goal: the crowd erupts (layered noise swell) + a whistle.
        cheer: function(){
          this.noise(2.0, 0.4, 1200, 0, 750, 0.8);
          this.noise(2.0, 0.28, 2600, 0.06, 1700, 0.8);
          this.noise(1.6, 0.22, 520, 0.1, 380, 0.8);
          this.tone(2350, 0.5, 'square', 0.07, 0.15, 2150);
          this.tone(2350, 0.5, 'square', 0.07, 0.7, 2150);
        },
        // A save: the glove thud + the crowd's "ooh" falling away.
        save: function(){
          this.tone(130, 0.16, 'sine', 0.45, 0, 60);
          this.noise(0.1, 0.25, 800, 0, 400, 1);
          this.noise(1.0, 0.26, 950, 0.08, 480, 1);
        },
        // Referee whistle: n short blasts (default 2 for kick-off).
        whistle: function(n){
          n = n || 2;
          for (var i = 0; i < n; i++) this.tone(2350, 0.32, 'square', 0.1, i * 0.45, 2200);
        },
      };
      PEN_SND.init();

      function penEl(id) { return document.getElementById(id); }

      // Hook the shared poker WebSocket once (it may reconnect, so hook
      // again when a new socket appears). Penalty messages are handled
      // here; poker messages are handled by the poker client.
      function penHookWs() {
        var ws = (typeof PKO !== 'undefined') ? PKO.ws : null;
        if (!ws || PK._wsHooked === ws) return;
        PK._wsHooked = ws;
        ws.addEventListener('message', function (ev) {
          var m;
          try { m = JSON.parse(ev.data); } catch (e) { return; }
          if (m.type === 'penalty_state') {
            PK.match = m.match;
            if (typeof m.coins === 'number') penCoins(m.coins);
            penRender();
          } else if (m.type === 'penalty_lobby') {
            PK.lobby = m.lobbies || [];
            penRenderLobbyInfo();
          } else if (m.type === 'penalty_queued') {
            PK.queued = true;
            penRenderLobby();
          }
        });
      }

      function penCoins(n) {
        var c = penEl('penCoins');
        if (c) c.textContent = fmtUsd(n);
        if (typeof pkCoins === 'function') pkCoins(n);
      }

      function penSend(obj) {
        if (typeof pkSend === 'function') return pkSend(obj);
        return false;
      }

      function penJoin(stake) {
        penHookWs();
        if (!penSend({ type: 'penalty_join', stake: stake })) {
          toast('اتصال به سرور قطع است؛ صبر کن وصل شود…');
        }
      }

      function penChoose(zone) {
        if (!PK.match || PK.match.phase !== 'choosing') return;
        penSend({ type: 'penalty_choose', zone: zone });
      }

      function penLeave() {
        if (PK.match && PK.match.phase !== 'finished') penSend({ type: 'penalty_leave' });
        PK.match = null;
        PK.queued = false;
        penShowLobby();
      }

      // ---- rendering ----
      function penRenderLobbyInfo() {
        var info = penEl('penLobbyInfo');
        if (!info || !PK.lobby) return;
        var parts = PK.lobby.map(function (l) {
          var w = l.waiting ? ' · ' + faNum(l.waiting) + ' نفر در صف' : '';
          var p = l.playing ? ' · ' + faNum(l.playing) + ' بازی در جریان' : '';
          return fmtUsd(l.stake) + w + p;
        });
        info.textContent = parts.join('  |  ');
      }

      function penShowLobby() {
        var lobby = penEl('penLobby');
        var pitch = penEl('penPitch');
        var bar = document.querySelector('#view-penalty .pen-bar');
        if (lobby) lobby.classList.remove('hidden');
        if (pitch) pitch.classList.add('hidden');
        if (bar) bar.classList.add('hidden');
        penStopTimer();
        penRenderLobby();
      }

      function penShowGame() {
        var lobby = penEl('penLobby');
        var pitch = penEl('penPitch');
        var bar = document.querySelector('#view-penalty .pen-bar');
        if (lobby) lobby.classList.add('hidden');
        if (pitch) pitch.classList.remove('hidden');
        if (bar) bar.classList.remove('hidden');
      }

      function penRenderLobby() {
        var q = penEl('penQueue');
        var stakes = penEl('penStakes');
        if (!q || !stakes) return;
        q.classList.toggle('hidden', !PK.queued);
        stakes.classList.toggle('hidden', PK.queued);
        penRenderLobbyInfo();
      }

      function penRender() {
        var m = PK.match;
        if (!m) { penShowLobby(); return; }
        penHookWs();
        penShowGame();
        var me = m.myIdx;
        var p0 = m.players[0] || {};
        var p1 = m.players[1] || {};
        var n0 = penEl('penP0'), n1 = penEl('penP1');
        if (n0) {
          n0.querySelector('.pen-pname').textContent = p0.name || '—';
          n0.querySelector('.pen-pgoals').textContent = faNum(p0.goals || 0);
          n0.classList.toggle('shooting', m.kicker === 0 && m.phase !== 'finished');
        }
        if (n1) {
          n1.querySelector('.pen-pname').textContent = p1.name || '—';
          n1.querySelector('.pen-pgoals').textContent = faNum(p1.goals || 0);
          n1.classList.toggle('shooting', m.kicker === 1 && m.phase !== 'finished');
        }
        var round = penEl('penRound');
        if (round) {
          round.textContent = m.phase === 'finished'
            ? 'پایان بازی'
            : (m.suddenDeath ? 'مرگ ناگهانی — دور ' + faNum(m.round - 5) : 'دور ' + faNum(m.round) + ' از ۵');
        }
        var pot = penEl('penPot');
        if (pot) pot.textContent = 'پات ' + fmtUsd(m.pot);
        var role = penEl('penRole');
        var hint = penEl('penHint');
        var timer = penEl('penTimer');
        if (m.phase === 'choosing') {
          var isShooter = m.myRole === 'shooter';
          if (role) role.innerHTML = isShooter
            ? '<span class="you">نوبت شوت توست</span> — کجا می‌زنی؟'
            : '<span class="you">تو دروازه‌بانی</span> — کجا می‌پری؟';
          if (hint) hint.textContent = 'روی یکی از ۶ ناحیه‌ی دروازه بزن؛ می‌توانی تا پایان وقت نظرت را عوض کنی.';
          if (timer) timer.classList.remove('hidden');
          penStartTimer(m);
        } else {
          penStopTimer();
          if (timer) timer.classList.add('hidden');
          if (m.phase === 'finished') {
            var won = m.winner === me;
            if (role) role.innerHTML = m.winner < 0 ? 'بازی تمام شد.' : (won ? '🏆 <span class="you">بردی!</span> ' + fmtUsd(m.pot) + ' گرفتی.' : 'باختی — ' + (m.players[m.winner] ? m.players[m.winner].name : '') + ' برد.');
            if (hint) hint.textContent = 'برای بازی دوباره، به لابی برگرد و یک ورودی انتخاب کن.';
          } else if (m.phase === 'resolving') {
            if (role) role.textContent = '…';
          }
        }
        // Zone buttons: enabled only while choosing; mark my pick.
        document.querySelectorAll('#penZoneGrid .pen-zone').forEach(function (b) {
          var z = Number(b.getAttribute('data-zone'));
          b.disabled = m.phase !== 'choosing';
          b.classList.toggle('sel', m.phase === 'choosing' && m.myChoice === z);
          b.classList.remove('shot', 'dive');
        });
        // A new kick result arrived: play the ball + dive animation.
        var lk = m.lastKick;
        var key = lk ? (lk.round + ':' + lk.shooter + ':' + lk.shotZone + ':' + lk.diveZone + ':' + (lk.goal ? 'g' : 's')) : '';
        if (lk && key !== PK._lastKickKey) {
          PK._lastKickKey = key;
          penPlayKick(lk);
        }
        // Whistle: kick-off when a match starts, full-time when it ends.
        var prevPhase = PK._prevPhase || '';
        if (m.phase === 'choosing' && prevPhase !== 'choosing' && prevPhase !== 'resolving') PEN_SND.whistle(2);
        if (m.phase === 'finished' && prevPhase !== 'finished') {
          PEN_SND.whistle(3);
          if (m.winner === me) PEN_SND.cheer();
        }
        PK._prevPhase = m.phase;
        if (m.phase === 'finished') penShowWinBanner(m);
        // Reset the scene for a fresh kick (keeper back to centre, ball
        // back to the spot) once the previous animation has played.
        if (m.phase === 'choosing') penResetScene();
      }

      function penShowWinBanner(m) {
        var b = penEl('penBanner');
        if (!b) return;
        var won = m.winner === m.myIdx;
        b.className = 'pen-banner show win';
        b.innerHTML = (won ? '🏆 بردی!' : 'پایان بازی') + '<small>' + (m.players[m.winner] ? m.players[m.winner].name : '') + ' ' + fmtUsd(m.pot) + ' را برد</small>';
        setTimeout(function () { b.classList.remove('show'); }, 5000);
      }

      // ---- timer (local countdown from the server's remaining ms) ----
      function penStartTimer(m) {
        var total = m.chooseMs || 15000;
        var left = m.chooseMsLeft != null ? m.chooseMsLeft : total;
        var deadline = Date.now() + left;
        penStopTimer();
        var fill = penEl('penTimerFill');
        var txt = penEl('penTimerTxt');
        var tick = function () {
          var ms = Math.max(0, deadline - Date.now());
          var s = Math.ceil(ms / 1000);
          if (txt) txt.textContent = faNum(s);
          if (fill) {
            var pct = Math.max(0, Math.min(100, ms / total * 100));
            fill.style.width = pct + '%';
            fill.classList.toggle('low', ms < 10000 && ms >= 5000);
            fill.classList.toggle('crit', ms < 5000);
          }
          if (ms <= 0) penStopTimer();
        };
        tick();
        PK._timerInt = setInterval(tick, 200);
      }

      function penStopTimer() {
        if (PK._timerInt) { clearInterval(PK._timerInt); PK._timerInt = null; }
      }

      // ---- scene: keeper dive + ball flight ----
      function penKeeperEl() { return penEl('penKeeper'); }
      function penBallEl() { return penEl('penBall'); }

      function penResetScene() {
        var k = penKeeperEl();
        if (k) {
          // Stop the dive sprite if it is still running.
          if (PK._diveTimer) { clearInterval(PK._diveTimer); PK._diveTimer = null; }
          k.classList.remove('diving', 'caught');
          k.classList.add('idle');
          // Clear any dive animation state so the keeper is back at
          // rest (the idle sway keyframes drive the transform now).
          // The ready pose fades back in by CSS (.diving removed);
          // reset the sprite to its first frame for the next dive.
          k.style.animation = '';
          k.style.transform = 'translate(-50%,-50%) translate(0px,0px) rotate(0deg)';
          var di = k.querySelector('img.pen-k-dive');
          if (di) di.src = PEN_DIVE_FRAMES[0];
        }
        var b = penBallEl();
        if (b) { b.classList.remove('caught'); b.style.left = '50%'; b.style.top = '85%'; b.style.transform = 'translate(-50%,-50%) scale(1)'; b.style.opacity = '1'; }
        var net = penEl('penNet');
        if (net) net.classList.remove('ripple');
      }

      // The dive sprite: 7 real frames of a goalkeeper diving,
      // taken from a generated dive video (Cup Mania style) and
      // chroma-keyed. Each frame is cropped to the keeper, so the
      // keeper stays centred in the frame and only his POSE changes
      // — the container's arc (penDive) provides the travel to the
      // zone. d01 crouch -> d02/d03 diagonal -> d04/d05 horizontal
      // -> d06/d07 fully stretched. For a right dive the sprite is
      // flipped (CSS .flip), so one set of frames serves both sides.
      var PEN_DIVE_FRAMES = ['penalty-dive/d01.png','penalty-dive/d02.png','penalty-dive/d03.png','penalty-dive/d04.png','penalty-dive/d05.png','penalty-dive/d06.png','penalty-dive/d07.png'];
      var PEN_DIVE_FRAME_MS = 80;
      // Dive the keeper to a zone, Cup Mania style (studied from the
      // real game on YouTube): he PUSHES OFF and JUMPS — both feet
      // leave the ground — body going upright -> diagonal (30-45 deg)
      // -> almost horizontal, arms reaching for the ball, legs
      // trailing. The pose really changes mid-flight: the sprite
      // cycles through 7 real dive frames (see PEN_DIVE_FRAMES),
      // so it is a moving keeper, not a static figure being slid
      // sideways. The target is read from the zone BUTTON's real
      // position (the same source the ball flies to), so the keeper
      // and the ball can never disagree about where a zone is. On a
      // goal he lands flat on the ground at the zone and stays there
      // for a beat; on a save he catches it and the ball comes back
      // to the shooter.
      function penDiveKeeper(zone) {
        var k = penKeeperEl();
        var goal = penEl('penGoal');
        if (!k || !goal) return;
        var gr = goal.getBoundingClientRect();
        var btn = document.querySelector('#penZoneGrid .pen-zone[data-zone="' + zone + '"]');
        var tx, ty;
        if (btn) {
          var br = btn.getBoundingClientRect();
          tx = (br.left + br.width / 2 - gr.left) / gr.width;
          ty = (br.top + br.height / 2 - gr.top) / gr.height;
        } else {
          var pos = PEN_ZONE_POS[zone] || [0.5, 0.5];
          tx = pos[0]; ty = pos[1];
        }
        // Keeper's resting centre (fraction of the goal box). He
        // stands on the goal line: top 82% of the goal box.
        var cx = 0.5, cy = 0.82;
        var dx = Math.round((tx - cx) * gr.width);
        var dy = Math.round((ty - cy) * gr.height);
        // Pose: side dives play the dive sprite (7 real frames,
        // flipped for right dives); centre dives keep the ready
        // pose and jump. Top corners get a steep diagonal
        // (30-45 deg, like the real dive); bottom corners stay
        // near-horizontal.
        var diveImg = k.querySelector('img.pen-k-dive');
        var rot = 0;
        // Stop any sprite still running from a previous kick.
        if (PK._diveTimer) { clearInterval(PK._diveTimer); PK._diveTimer = null; }
        if (diveImg) {
          if (zone === 0 || zone === 3) {
            diveImg.classList.remove('flip');
            rot = zone === 0 ? -38 : 12;
            diveImg.src = PEN_DIVE_FRAMES[0];
            var fi = 0;
            PK._diveTimer = setInterval(function() {
              fi++;
              if (fi >= PEN_DIVE_FRAMES.length) { clearInterval(PK._diveTimer); PK._diveTimer = null; return; }
              diveImg.src = PEN_DIVE_FRAMES[fi];
            }, PEN_DIVE_FRAME_MS);
          } else if (zone === 2 || zone === 5) {
            diveImg.classList.add('flip');
            rot = zone === 2 ? 38 : -12;
            diveImg.src = PEN_DIVE_FRAMES[0];
            var fj = 0;
            PK._diveTimer = setInterval(function() {
              fj++;
              if (fj >= PEN_DIVE_FRAMES.length) { clearInterval(PK._diveTimer); PK._diveTimer = null; return; }
              diveImg.src = PEN_DIVE_FRAMES[fj];
            }, PEN_DIVE_FRAME_MS);
          } else {
            rot = 0;
          }
        }
        k.classList.remove('idle', 'caught');
        k.classList.add('diving');
        k.style.setProperty('--dx', dx + 'px');
        k.style.setProperty('--dy', dy + 'px');
        k.style.setProperty('--rot', rot + 'deg');
        // Restart the keyframe if it just played.
        k.style.animation = 'none'; void k.offsetWidth; k.style.animation = '';
      }

      // Fly the ball from the penalty spot to the target zone along a
      // bezier arc (higher for an air shot, flatter for a ground shot).
      // A goal ripples the net; a save stops the ball at the keeper.
      function penPlayKick(lk) {
        var pitch = penEl('penPitch');
        var ball = penBallEl();
        if (!pitch || !ball) return;
        PEN_SND.kick();
        penDiveKeeper(lk.diveZone);
        var zoneBtn = document.querySelector('#penZoneGrid .pen-zone[data-zone="' + lk.shotZone + '"]');
        var spot = penEl('penSpot');
        if (!zoneBtn || !spot) return;
        var pr = pitch.getBoundingClientRect();
        var sr = spot.getBoundingClientRect();
        var zr = zoneBtn.getBoundingClientRect();
        var sx = sr.left + sr.width / 2 - pr.left;
        var sy = sr.top + sr.height / 2 - pr.top;
        var ex = zr.left + zr.width / 2 - pr.left;
        var ey = zr.top + zr.height / 2 - pr.top;
        var top = lk.shotZone < 3;
        var arc = top ? 150 : 55; // air shots arc high, ground shots stay low
        var cx = (sx + ex) / 2;
        var cy = Math.min(sy, ey) - arc;
        var dur = 620;
        var t0 = null;
        if (PK._ballRaf) cancelAnimationFrame(PK._ballRaf);
        // Mark the zones so the eye can follow shot vs dive.
        document.querySelectorAll('#penZoneGrid .pen-zone').forEach(function (b) {
          var z = Number(b.getAttribute('data-zone'));
          b.classList.toggle('shot', z === lk.shotZone);
          b.classList.toggle('dive', z === lk.diveZone);
        });
        var step = function (t) {
          if (t0 == null) t0 = t;
          var p = Math.min(1, (t - t0) / dur);
          var e = 1 - Math.pow(1 - p, 2); // ease-out: fast off the foot, slow into the goal
          var x = (1 - e) * (1 - e) * sx + 2 * (1 - e) * e * cx + e * e * ex;
          var y = (1 - e) * (1 - e) * sy + 2 * (1 - e) * e * cy + e * e * ey;
          var scale = 1 - 0.22 * e;
          ball.style.left = x + 'px';
          ball.style.top = y + 'px';
          ball.style.transform = 'translate(-50%,-50%) scale(' + scale.toFixed(3) + ')';
          if (p < 1) {
            PK._ballRaf = requestAnimationFrame(step);
          } else {
            PK._ballRaf = null;
            penKickResult(lk);
          }
        };
        PK._ballRaf = requestAnimationFrame(step);
      }

      // On a save the keeper catches the ball and throws it back to
      // the shooter: the ball flies from the keeper's gloves back to
      // the penalty spot (bottom centre), with a small arc, and rests
      // there. (In the real Evoplay game the ball just disappears
      // behind a "NO GOAL" banner — the owner asked for the return
      // throw instead, so we do it for real.)
      function penReturnBall() {
        var ball = penBallEl();
        var pitch = penEl('penPitch');
        if (!ball || !pitch) return;
        if (PK._returnRaf) cancelAnimationFrame(PK._returnRaf);
        var pr = pitch.getBoundingClientRect();
        var br = ball.getBoundingClientRect();
        var sx = br.left + br.width / 2 - pr.left;
        var sy = br.top + br.height / 2 - pr.top;
        var ex = pr.width * 0.5;
        var ey = pr.height * 0.85;
        var t0 = null, dur = 650;
        var step = function (ts) {
          if (!t0) t0 = ts;
          var p = Math.min(1, (ts - t0) / dur);
          var e = 1 - Math.pow(1 - p, 2);
          var x = sx + (ex - sx) * e;
          var y = sy + (ey - sy) * e - Math.sin(p * Math.PI) * 42;
          ball.style.left = x + 'px';
          ball.style.top = y + 'px';
          ball.style.transform = 'translate(-50%,-50%) scale(' + (0.78 + 0.22 * p) + ')';
          if (p < 1) { PK._returnRaf = requestAnimationFrame(step); }
          else { PK._returnRaf = null; }
        };
        PK._returnRaf = requestAnimationFrame(step);
      }

      function penKickResult(lk) {
        var b = penEl('penBanner');
        var net = penEl('penNet');
        var keeper = penKeeperEl();
        var goal = penEl('penGoal');
        if (lk.goal) {
          // GOAL: the ball goes into the net and stays there; the goal
          // flashes green and the crowd cheers.
          PEN_SND.cheer();
          if (net) { net.classList.remove('ripple'); void net.offsetWidth; net.classList.add('ripple'); }
          if (goal) { goal.classList.remove('goal-flash'); void goal.offsetWidth; goal.classList.add('goal-flash'); }
          if (b) {
            b.className = 'pen-banner show goal';
            b.innerHTML = '⚽ گل!' + '<small>' + (PK.match && PK.match.players[lk.shooter] ? PK.match.players[lk.shooter].name : '') + ' گل زد</small>';
            setTimeout(function () { b.classList.remove('show'); }, 2200);
          }
        } else {
          // SAVE: the keeper guessed right — he catches the ball at
          // his gloves (blue glow) and throws it back to the shooter.
          PEN_SND.save();
          if (keeper) keeper.classList.add('caught');
          setTimeout(penReturnBall, 220);
          if (b) {
            b.className = 'pen-banner show save';
            b.innerHTML = '🧤 گرفته شد!' + '<small>' + (PK.match && PK.match.players[lk.keeper] ? PK.match.players[lk.keeper].name : '') + ' توپ را گرفت</small>';
            setTimeout(function () { b.classList.remove('show'); }, 2200);
          }
        }
      }

      // ---- wiring (runs once, when the penalty view is first shown) ----
      function penInit() {
        if (penInit._done) return;
        penInit._done = true;
        // Living stadium video: muted autoplay usually starts on its
        // own; if the WebView blocks it, start it on the first tap
        // anywhere in the penalty view. The still image behind it is
        // the fallback, so the scene never goes black.
        var vid = penEl('penVideo');
        if (vid) {
          var tryPlay = function () { var p = vid.play(); if (p && p.catch) p.catch(function () {}); };
          tryPlay();
          document.getElementById('view-penalty').addEventListener('pointerdown', tryPlay, { once: true });
        }
        document.querySelectorAll('#penZoneGrid .pen-zone').forEach(function (btn) {
          btn.addEventListener('click', function () {
            penChoose(Number(btn.getAttribute('data-zone')));
          });
        });
        document.querySelectorAll('#penStakes .pen-stake').forEach(function (btn) {
          btn.addEventListener('click', function () {
            penJoin(Number(btn.getAttribute('data-stake')));
          });
        });
        var cancel = penEl('penCancelQueue');
        if (cancel) cancel.addEventListener('click', function () {
          penSend({ type: 'penalty_leave_queue' });
          PK.queued = false;
          penRenderLobby();
        });
        // Sound toggle (shares the poker mute flag).
      function penSoundLabel(){
        var b = penEl('penSoundBtn');
        if (b) b.textContent = (typeof PLO_SND !== 'undefined' && PLO_SND.muted) || PEN_SND.muted ? '🔇' : '🔊';
      }
      penSoundLabel();
      var sndBtn = penEl('penSoundBtn');
      if (sndBtn) sndBtn.addEventListener('click', function(){
        if (typeof PLO_SND !== 'undefined' && PLO_SND.toggle) PLO_SND.toggle();
        else {
          PEN_SND.muted = !PEN_SND.muted;
          try { localStorage.setItem('ploSoundMuted', PEN_SND.muted ? '1' : '0'); } catch (e) {}
        }
        PEN_SND.muted = (typeof PLO_SND !== 'undefined') ? PLO_SND.muted : PEN_SND.muted;
        penSoundLabel();
      });
      var back = penEl('penBackBtn');
        if (back) back.addEventListener('click', function () {
          if (PK.match && PK.match.phase !== 'finished') {
            if (!confirm('از بازی خارج می‌شوی و حریف برنده می‌شود. مطمئنی؟')) return;
          }
          penLeave();
          showView('games');
        });
        penHookWs();
        penSend({ type: 'penalty_lobby' });
      }

      // Enter the penalty view: init and refresh the lobby. (Wraps the
      // poker client's showView wrapper, which wraps the original.)
      (function () {
        var _showView = showView;
        showView = function (name) {
          _showView(name);
          if (name === 'penalty') {
            penInit();
            penHookWs();
            penSend({ type: 'penalty_lobby' });
            penRender();
          }
        };
      })();
