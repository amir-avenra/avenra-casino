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
      var PEN_DIVE_ROT = [-35, 0, 35, -65, 0, 65]; // degrees per zone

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
          k.classList.remove('diving');
          k.classList.add('idle');
          k.style.setProperty('--dx', '0px');
          k.style.setProperty('--dy', '0px');
          k.style.setProperty('--rot', '0deg');
        }
        var b = penBallEl();
        if (b) { b.style.left = '50%'; b.style.top = '82%'; b.style.transform = 'translate(-50%,-50%) scale(1)'; b.style.opacity = '1'; }
        var net = penEl('penNet');
        if (net) net.classList.remove('ripple');
      }

      // Dive the keeper to a zone (offsets computed from the goal box so
      // it lands on the rim of that zone on any screen size).
      function penDiveKeeper(zone) {
        var k = penKeeperEl();
        var goal = penEl('penGoal');
        if (!k || !goal) return;
        var gr = goal.getBoundingClientRect();
        var pos = PEN_ZONE_POS[zone];
        // Keeper's resting centre (fraction of the goal box).
        var cx = 0.5, cy = 0.56;
        var dx = (pos[0] - cx) * gr.width;
        var dy = (pos[1] - cy) * gr.height;
        k.classList.remove('idle');
        k.classList.add('diving');
        k.style.setProperty('--dx', Math.round(dx) + 'px');
        k.style.setProperty('--dy', Math.round(dy) + 'px');
        k.style.setProperty('--rot', PEN_DIVE_ROT[zone] + 'deg');
      }

      // Fly the ball from the penalty spot to the target zone along a
      // bezier arc (higher for an air shot, flatter for a ground shot).
      // A goal ripples the net; a save stops the ball at the keeper.
      function penPlayKick(lk) {
        var pitch = penEl('penPitch');
        var ball = penBallEl();
        var shooter = penEl('penShooter');
        if (!pitch || !ball) return;
        if (shooter) {
          shooter.classList.remove('kicking');
          void shooter.offsetWidth; // restart the animation
          shooter.classList.add('kicking');
        }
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

      function penKickResult(lk) {
        var b = penEl('penBanner');
        var net = penEl('penNet');
        if (lk.goal) {
          if (net) { net.classList.remove('ripple'); void net.offsetWidth; net.classList.add('ripple'); }
          if (b) {
            b.className = 'pen-banner show goal';
            b.innerHTML = '⚽ گل!' + '<small>' + (PK.match && PK.match.players[lk.shooter] ? PK.match.players[lk.shooter].name : '') + ' گل زد</small>';
            setTimeout(function () { b.classList.remove('show'); }, 2200);
          }
        } else {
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
