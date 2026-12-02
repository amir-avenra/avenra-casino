      "use strict";
      /* ================= PENALTY SHOOTOUT (online 1v1, server-authoritative) =================
         Two players, 5 penalties each, simultaneous choice (15s). Shot zone
         === dive zone -> save, otherwise goal. Sudden death on a tie,
         early finish when the trailing player cannot catch up. Winner
         takes the whole pot. A temporary bot fills in for testing.

         This client only renders what the server sends. The picture of the
         kick itself (run-up, ball flight, the keeper's dive, net, crowd,
         sounds) is played by PenScene (penalty-scene.js) from the server's
         result + a seed, so both players see the identical kick. While a
         kick is playing, the next server state is held back and applied
         the moment the animation ends. */
      var PK = {
        match: null, lobby: null, queued: false, queueStake: 0,
        scene: null, busy: false, matchId: null, seenKick: -1, _lastKickKey: '',
        _timerInt: null, _wsHooked: null, _myZone: null, _tensionAt: -1,
        _timeouts: [], _prevPhase: '', _resultShown: false, _bannerTo: null,
      };
      var PEN_ZONE_FA = ['بالا چپ', 'بالا وسط', 'بالا راست', 'پایین چپ', 'پایین وسط', 'پایین راست'];

      function penEl(id) { return document.getElementById(id); }
      function penSnd(fn) { // call a PLO_SND method safely (no throw if the sound engine is missing)
        try {
          if (typeof PLO_SND === 'undefined' || !PLO_SND[fn]) return;
          PLO_SND[fn].apply(PLO_SND, Array.prototype.slice.call(arguments, 1));
        } catch (e) {}
      }
      function penLater(fn, ms) { var id = setTimeout(fn, ms); PK._timeouts.push(id); return id; }
      function penClearLater() { PK._timeouts.forEach(clearTimeout); PK._timeouts = []; }

      // Hook the shared poker WebSocket once (it may reconnect, so hook
      // again when a new socket appears).
      function penHookWs() {
        var ws = (typeof PKO !== 'undefined') ? PKO.ws : null;
        if (!ws || PK._wsHooked === ws) return;
        PK._wsHooked = ws;
        ws.addEventListener('message', function (ev) {
          var m;
          try { m = JSON.parse(ev.data); } catch (e) { return; }
          if (m.type === 'penalty_state') {
            if (typeof m.coins === 'number') penCoins(m.coins);
            penOnState(m.match);
          } else if (m.type === 'penalty_lobby') {
            PK.lobby = m.lobbies || [];
            penRenderLobbyInfo();
          } else if (m.type === 'penalty_queued') {
            PK.queued = true;
            if (!PK.match) penShowLobby();
            penRenderLobby();
          }
        });
      }

      function penCoins(n) {
        var c = penEl('penCoins');
        if (c) c.textContent = fmtUsd(n);
        if (typeof pkCoins === 'function') pkCoins(n);
      }
      function penSend(obj) { return (typeof pkSend === 'function') ? pkSend(obj) : false; }

      function penJoin(stake) {
        penHookWs();
        penSnd('ensure');
        if (!penSend({ type: 'penalty_join', stake: stake })) {
          toast('اتصال به سرور قطع است؛ صبر کن وصل شود…');
          return;
        }
        PK.queued = true; PK.queueStake = stake;
        penRenderLobby();
      }

      function penChoose(zone) {
        var m = PK.match;
        if (!m || m.phase !== 'choosing' || PK.busy) return;
        penSnd('ensure');
        if (!penSend({ type: 'penalty_choose', zone: zone })) { toast('اتصال قطع است'); return; }
        PK._myZone = zone;
        penSnd('click');
        penSnd('haptic', 'select');
        penMarkZones(m);
        // No lean on choose: leaning the keeper toward the picked zone
        // telegraphs the dive before the kick. He stays neutral until
        // the dive itself; the zone button + chip already show the pick.
        penRenderChip(m);
      }

      function penLeave() {
        if (PK.match && PK.match.phase !== 'finished') penSend({ type: 'penalty_leave' });
        penResetMatchUi();
        PK.match = null; PK.matchId = null; PK.queued = false;
        penShowLobby();
      }

      function penResetMatchUi() {
        penClearLater();
        penStopTimer();
        PK.busy = false; PK._myZone = null; PK._resultShown = false; PK._prevPhase = ''; PK.seenKick = -1; PK._lastKickKey = '';
        var r = penEl('penResult'); if (r) r.classList.add('hidden');
        var b = penEl('penBanner'); if (b) b.classList.remove('show');
        if (PK.scene) { PK.scene.reset(); }
        penSnd('penCrowdStop');
      }

      /* ---------- scene bootstrap ---------- */
      function penEnsureScene() {
        if (PK.scene || typeof PenScene === 'undefined') return PK.scene;
        var cv = penEl('penCanvas');
        if (!cv) return null;
        PK.scene = PenScene.create(cv, { onEvent: penSceneEvent });
        PK.scene.start();
        var ro = null;
        var layout = function () { penLayoutZones(); };
        if (window.ResizeObserver) { ro = new ResizeObserver(layout); ro.observe(cv); }
        window.addEventListener('resize', layout);
        return PK.scene;
      }
      // Put the 6 tap targets exactly over the goal as drawn on the canvas.
      function penLayoutZones() {
        var sc = PK.scene, grid = penEl('penZoneGrid');
        if (!sc || !grid || !sc.W) return;
        var g = sc.goalRect();
        grid.style.left = g.x + 'px'; grid.style.top = g.y + 'px';
        grid.style.width = g.w + 'px'; grid.style.height = g.h + 'px';
      }

      /* ---------- scene events -> sounds / banner ---------- */
      function penSceneEvent(name, d) {
        var m = PK.match, lk = m && m.lastKick;
        var me = m ? m.myIdx : -1;
        var iShoot = lk && lk.shooter === me;
        if (name === 'step') { penSnd('penFootstep', -0.1, 0.5); penLater(function () { penSnd('penFootstep', 0.05, 0.65); }, 120); }
        else if (name === 'strike') {
          penSnd('penKick', d.power || 1); penSnd('penGasp');
          penSnd('penCrowdLevel', 0.3, 0.1);
          penSnd('haptic', 'medium');
        }
        else if (name === 'net') { penSnd('penNet', d.pan || 0); }
        else if (name === 'post') { penSnd('penPost'); penSnd('haptic', 'heavy'); }
        else if (name === 'glove') { penSnd('penGlove'); penSnd('haptic', 'heavy'); }
        else if (name === 'land') { penSnd('penBodyFall'); }
        else if (name === 'roll') { penSnd('penRoll'); }
        else if (name === 'result') { penOnResult(d); }
        else if (name === 'end') { penOnAnimEnd(); }
      }

      function penOnResult(d) {
        var m = PK.match, lk = m && m.lastKick;
        if (!lk) return;
        var me = m.myIdx, iShoot = lk.shooter === me;
        var sc = PK.scene && PK.scene.anim;
        var wood = sc && sc.wood;
        if (lk.goal) {
          penSnd(iShoot ? 'penCheer' : 'penGroan', iShoot);
          if (!iShoot) penLater(function () { penSnd('penCheer', false); }, 150);
          penBanner(wood ? 'wood' : 'goal', wood ? (wood === 'post' ? 'تیرک… و گل!' : 'تیرِ افقی… و گل!') : '⚽ گل!', (m.players[lk.shooter] ? m.players[lk.shooter].name : '') + ' گل زد');
          penSnd('haptic', iShoot ? 'win' : 'warn');
        } else {
          penSnd(iShoot ? 'penGroan' : 'penCheer', !iShoot);
          penBanner('save', '🧤 گرفت!', (m.players[lk.keeper] ? m.players[lk.keeper].name : '') + ' توپ را مهار کرد');
          penSnd('haptic', iShoot ? 'warn' : 'win');
        }
        // the scoreboard moves at the moment of the result, not before
        penRenderHud(m, false, true);
      }

      function penBanner(kind, title, sub) {
        var b = penEl('penBanner'); if (!b) return;
        clearTimeout(PK._bannerTo);
        b.className = 'pen-banner ' + kind;
        b.innerHTML = title + '<small>' + sub + '</small>';
        void b.offsetWidth;
        b.classList.add('show');
        PK._bannerTo = setTimeout(function () { b.classList.remove('show'); }, 2300);
      }

      function penOnAnimEnd() {
        PK.busy = false;
        var m = PK.match;
        if (!m) return;
        penRender(m);
      }

      /* ---------- state intake ---------- */
      // Identity of one kick, so the animation also fires when the server
      // does not send kickNo (old server): a new lastKick still means a
      // new kick. kickNo is the primary trigger; the key is the fallback.
      function penKickKey(lk) {
        return (lk.shooter || 0) + ':' + (lk.shotZone || 0) + ':' + (lk.diveZone || 0) + ':' + (lk.goal ? 1 : 0) + ':' + (lk.round || 0) + ':' + (lk.suddenDeath ? 1 : 0);
      }
      function penOnState(m) {
        if (!m) { return; }
        m._recv = Date.now();
        penEnsureScene();
        var fresh = !PK.match || PK.matchId !== m.matchId;
        if (fresh) {
          penResetMatchUi();
          PK.matchId = m.matchId;
          PK.seenKick = m.kickNo || 0;       // joining mid-match: no replay of old kicks
          PK._lastKickKey = m.lastKick ? penKickKey(m.lastKick) : '';
          PK.queued = false;
          penSnd('ensure'); penSnd('penCrowdStart'); penSnd('penCrowdLevel', 0.5, 1.2);
          penLater(function () { penSnd('penWhistle', 2); }, 300);
        }
        PK.match = m;
        var kn = m.kickNo || 0;
        var key = m.lastKick ? penKickKey(m.lastKick) : '';
        if (m.lastKick && (kn > PK.seenKick || (key && key !== PK._lastKickKey))) {
          PK.seenKick = Math.max(PK.seenKick, kn);
          PK._lastKickKey = key;
          penStartKick(m);
        } else if (!PK.busy) {
          penRender(m);
        }
      }

      function penStartKick(m) {
        var lk = m.lastKick, sc = PK.scene;
        if (!sc) { PK.busy = false; penRender(m); return; }
        if (sc.isBusy()) { sc.reset(); }
        PK.busy = true;
        penShowGame();
        penStopTimer();
        penHideZones(true);
        penRenderHud(m, true, false);     // scoreboard still shows the score BEFORE this kick
        var iShoot = lk.shooter === m.myIdx;
        var chip = penEl('penChip');
        if (chip) { chip.innerHTML = iShoot ? 'شوت زده شد…' : 'توپ در راه است…'; chip.classList.remove('off'); }
        var role = penEl('penRole'); if (role) role.textContent = '';
        var hint = penEl('penHint'); if (hint) hint.textContent = '';
        var timer = penEl('penTimer'); if (timer) timer.classList.add('hidden');
        penSnd('penCrowdLevel', 0.18, 0.3);
        penSnd('penWhistle', 1);
        penLayoutZones();
        sc.setLean(-1);
        sc.play({ shotZone: lk.shotZone, diveZone: lk.diveZone, goal: !!lk.goal, shooter: lk.shooter }, { seed: (m.matchId || 'm') + ':' + (m.kickNo || 0) });
        if (typeof sc.kickVideo === 'function') sc.kickVideo();
      }

      /* ---------- plain (non animated) render ---------- */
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
        var lobby = penEl('penLobby'), pitch = penEl('penPitch');
        var bar = document.querySelector('#view-penalty .pen-bar');
        var top = document.querySelector('#view-penalty .pen-top .pen-score');
        if (lobby) lobby.classList.remove('hidden');
        if (pitch) pitch.classList.add('hidden');
        if (bar) bar.classList.add('hidden');
        if (top) top.classList.add('hidden');
        penStopTimer();
        penRenderLobby();
      }
      function penShowGame() {
        var lobby = penEl('penLobby'), pitch = penEl('penPitch');
        var bar = document.querySelector('#view-penalty .pen-bar');
        var top = document.querySelector('#view-penalty .pen-top .pen-score');
        if (lobby) lobby.classList.add('hidden');
        if (pitch) pitch.classList.remove('hidden');
        if (bar) bar.classList.remove('hidden');
        if (top) top.classList.remove('hidden');
        var sc = penEnsureScene();
        if (sc) { sc.resize(); penLayoutZones(); }
      }
      function penRenderLobby() {
        var q = penEl('penQueue'), stakes = penEl('penStakes');
        if (!q || !stakes) return;
        q.classList.toggle('hidden', !PK.queued);
        stakes.classList.toggle('hidden', PK.queued);
        penRenderLobbyInfo();
      }

      function penHideZones(off) {
        var g = penEl('penZoneGrid'); if (g) g.classList.toggle('off', !!off);
      }

      // scoreboard: names, dots per kick, goals. hideLast = the kick that is
      // being animated is not shown yet.
      function penRenderHud(m, hideLast, bump) {
        var hist = (m.history || []).slice();
        var lk = m.lastKick;
        if (hideLast && hist.length) hist.pop();
        var shown = hist.length;
        for (var i = 0; i < 2; i++) {
          var el = penEl(i ? 'penP1' : 'penP0'); if (!el) continue;
          var p = m.players[i] || {};
          var mine = hist.filter(function (h) { return h.shooter === i; });
          var goals = (m.history && m.history.length) ? mine.filter(function (h) { return h.goal; }).length : (p.goals || 0);
          var nameEl = el.querySelector('.pen-pname');
          var nm = (p.name || '—') + (i === m.myIdx ? ' (تو)' : '');
          if (nameEl.textContent !== nm) nameEl.textContent = nm;
          var gEl = el.querySelector('.pen-pgoals');
          var txt = String(goals);
          if (gEl.textContent !== txt) {
            var up = bump && gEl.textContent !== '' ;
            gEl.textContent = txt;
            if (up) { gEl.classList.remove('bump'); void gEl.offsetWidth; gEl.classList.add('bump'); setTimeout(function (g) { g.classList.remove('bump'); }.bind(null, gEl), 600); }
          }
          // dots
          var slots = Math.max(5, mine.length + ((m.suddenDeath || mine.length >= 5) && m.phase !== 'finished' ? 1 : 0));
          var dots = el.querySelector('.pen-dots');
          var html = '';
          for (var s = 0; s < slots; s++) {
            var h = mine[s], cls = 'pen-dot';
            if (h) cls += h.goal ? ' g' : ' s';
            else if (m.phase !== 'finished' && !hideLast && m.kicker === i && s === mine.length) cls += ' cur';
            else if (hideLast && lk && lk.shooter === i && s === mine.length) cls += ' cur';
            if (h && bump && s === mine.length - 1 && lk && lk.shooter === i) cls += ' pop';
            html += '<span class="' + cls + '"></span>';
          }
          if (dots.getAttribute('data-h') !== html) { dots.innerHTML = html; dots.setAttribute('data-h', html); }
          var shooting = hideLast && lk ? lk.shooter === i : m.kicker === i;
          el.classList.toggle('shooting', shooting && m.phase !== 'finished');
        }
        var round = penEl('penRound');
        if (round) {
          var rn = (hideLast && lk) ? lk.round : m.round;
          var sd = (hideLast && lk) ? lk.suddenDeath : m.suddenDeath;
          round.textContent = (m.phase === 'finished' && !hideLast) ? 'پایان بازی'
            : (sd ? 'مرگ ناگهانی — دور ' + faNum(rn - 5) : 'دور ' + faNum(rn) + ' از ۵');
        }
        var pot = penEl('penPot');
        if (pot) pot.textContent = 'پات ' + fmtUsd(m.pot);
      }

      function penMarkZones(m) {
        var choosing = m.phase === 'choosing' && !PK.busy;
        var mine = choosing ? (m.myChoice != null ? m.myChoice : PK._myZone) : null;
        var shooter = m.myRole === 'shooter';
        document.querySelectorAll('#penZoneGrid .pen-zone').forEach(function (b) {
          var z = Number(b.getAttribute('data-zone'));
          b.disabled = !choosing;
          b.classList.toggle('sel', choosing && mine === z);
          b.classList.toggle('shooter', shooter);
          var ball = b.querySelector('b'); if (ball) ball.textContent = shooter ? '⚽' : '🧤';
        });
      }

      function penRenderChip(m) {
        var chip = penEl('penChip'); if (!chip) return;
        if (m.phase !== 'choosing' || PK.busy) { chip.classList.add('off'); return; }
        var shooter = m.myRole === 'shooter';
        var opp = m.chosen && m.myIdx >= 0 ? m.chosen[1 - m.myIdx] : false;
        var mine = m.myChoice != null ? m.myChoice : PK._myZone;
        var txt = shooter ? '<span class="you">نوبت شوت توست</span>' : '<span class="you">تو دروازه‌بانی</span>';
        if (mine != null) txt = (shooter ? 'شوت: ' : 'پرش: ') + '<span class="ok">' + PEN_ZONE_FA[mine] + '</span>';
        txt += opp ? ' · <span class="ok">حریف انتخاب کرد ✓</span>' : ' · حریف در حال انتخاب…';
        chip.innerHTML = txt; chip.classList.remove('off');
      }

      function penRender(m) {
        if (!m) { penShowLobby(); return; }
        penHookWs();
        penShowGame();
        var me = m.myIdx;
        penRenderHud(m, false, false);
        var role = penEl('penRole'), hint = penEl('penHint'), timer = penEl('penTimer');
        var sc = PK.scene;
        if (m.phase === 'choosing') {
          var isShooter = m.myRole === 'shooter';
          if (role) role.innerHTML = isShooter
            ? '<span class="you">نوبت شوت توست</span> — کجا می‌زنی؟'
            : '<span class="you">تو دروازه‌بانی</span> — کجا می‌پری؟';
          if (hint) hint.textContent = 'روی یکی از ۶ ناحیه‌ی دروازه بزن؛ تا پایان وقت می‌توانی نظرت را عوض کنی.';
          if (timer) timer.classList.remove('hidden');
          penHideZones(false);
          if (PK._prevPhase !== 'choosing') {
            PK._myZone = null;
            if (sc) { sc.reset(); sc.setLean(-1); }
            penSnd('penCrowdLevel', 0.55, 0.8);
            if (PK._prevPhase === 'resolving' || PK._prevPhase === 'animated') penSnd('penWhistle', 1);
          }
          if (m.myChoice != null) PK._myZone = m.myChoice;
          penStartTimer(m);
        } else {
          penStopTimer();
          if (timer) timer.classList.add('hidden');
          penHideZones(true);
          if (m.phase === 'resolving') { if (role) role.textContent = '…'; if (hint) hint.textContent = ''; }
        }
        penMarkZones(m);
        penRenderChip(m);
        if (m.phase === 'finished') penShowFinish(m);
        PK._prevPhase = m.phase;
      }

      function penShowFinish(m) {
        if (PK._resultShown) return;
        PK._resultShown = true;
        var me = m.myIdx, won = m.winner === me;
        var role = penEl('penRole'), hint = penEl('penHint');
        if (role) role.textContent = '';
        if (hint) hint.textContent = '';
        var chip = penEl('penChip'); if (chip) chip.classList.add('off');
        var p0 = m.players[0] || {}, p1 = m.players[1] || {};
        var g0 = (m.history || []).filter(function (h) { return h.shooter === 0 && h.goal; }).length;
        var g1 = (m.history || []).filter(function (h) { return h.shooter === 1 && h.goal; }).length;
        penLater(function () {
          var card = document.querySelector('#penResult .pen-result-card');
          if (card) card.className = 'pen-result-card ' + (m.winner < 0 ? '' : (won ? 'win' : 'lose'));
          penEl('penResultIco').textContent = m.winner < 0 ? '🤝' : (won ? '🏆' : '😔');
          penEl('penResultTitle').textContent = m.winner < 0 ? 'بازی تمام شد' : (won ? 'بردی!' : 'باختی');
          penEl('penResultScore').textContent = '\u2066' + (me === 1 ? g1 + ' - ' + g0 : g0 + ' - ' + g1) + '\u2069';
          penEl('penResultMoney').textContent = won ? '+' + fmtUsd(m.pot) + ' به حسابت اضافه شد' : (m.winner >= 0 ? ((m.players[m.winner] || {}).name || '') + ' پات را برد' : '');
          penEl('penResult').classList.remove('hidden');
          penSnd('penCrowdLevel', won ? 1.0 : 0.3, 0.5);
          penSnd('penResult', won);
          if (won && PK.scene) { PK.scene.confetti(90); PK.scene.camFlash(14); }
          penSnd('haptic', won ? 'win' : 'warn');
        }, 700);
      }

      /* ---------- timer (local countdown from the server's remaining ms) ---------- */
      function penStartTimer(m) {
        var total = m.chooseMs || 15000;
        var left = m.chooseMsLeft != null ? m.chooseMsLeft : total;
        var deadline = (m._recv || Date.now()) + left;
        penStopTimer();
        PK._tensionAt = -1;
        var fill = penEl('penTimerFill'), txt = penEl('penTimerTxt');
        var tick = function () {
          var ms = Math.max(0, deadline - Date.now());
          var s = Math.ceil(ms / 1000);
          if (txt) txt.textContent = faNum(s);
          if (fill) {
            fill.style.width = Math.max(0, Math.min(100, ms / total * 100)) + '%';
            fill.classList.toggle('low', ms < 10000 && ms >= 5000);
            fill.classList.toggle('crit', ms < 5000);
          }
          if (ms > 0 && ms < 4200 && s !== PK._tensionAt) {          // heartbeat each second at the end
            PK._tensionAt = s;
            penSnd('penTension');
            penSnd('penCrowdLevel', 0.3, 0.4);
          }
          if (ms <= 0) penStopTimer();
        };
        tick();
        PK._timerInt = setInterval(tick, 200);
      }
      function penStopTimer() {
        if (PK._timerInt) { clearInterval(PK._timerInt); PK._timerInt = null; }
      }

      /* ---------- wiring (runs once, when the penalty view is first shown) ---------- */
      function penSoundLabel() {
        var b = penEl('penSoundBtn');
        var muted = (typeof PLO_SND !== 'undefined' && PLO_SND.cfg) ? PLO_SND.cfg.mute : false;
        if (b) b.textContent = muted ? '🔇' : '🔊';
      }
      function penInit() {
        if (penInit._done) return;
        penInit._done = true;
        document.querySelectorAll('#penZoneGrid .pen-zone').forEach(function (btn) {
          btn.addEventListener('click', function () { penChoose(Number(btn.getAttribute('data-zone'))); });
        });
        document.querySelectorAll('#penStakes .pen-stake').forEach(function (btn) {
          btn.addEventListener('click', function () { penJoin(Number(btn.getAttribute('data-stake'))); });
        });
        var cancel = penEl('penCancelQueue');
        if (cancel) cancel.addEventListener('click', function () {
          penSend({ type: 'penalty_leave_queue' });
          PK.queued = false;
          penRenderLobby();
        });
        var snd = penEl('penSoundBtn');
        if (snd) snd.addEventListener('click', function () {
          if (typeof PLO_SND !== 'undefined' && PLO_SND.toggle) PLO_SND.toggle();
          penSoundLabel();
        });
        penSoundLabel();
        var back = penEl('penBackBtn');
        if (back) back.addEventListener('click', function () {
          if (PK.match && PK.match.phase !== 'finished') {
            if (!confirm('از بازی خارج می‌شوی و حریف برنده می‌شود. مطمئنی؟')) return;
          }
          penLeave();
          showView('games');
        });
        var again = penEl('penRematch');
        if (again) again.addEventListener('click', function () {
          var stake = PK.match ? PK.match.stake : 0;
          penResetMatchUi();
          PK.match = null; PK.matchId = null;
          penShowLobby();
          if (stake) penJoin(stake);
        });
        var toLobby = penEl('penToLobby');
        if (toLobby) toLobby.addEventListener('click', function () {
          penResetMatchUi(); PK.match = null; PK.matchId = null; PK.queued = false;
          penShowLobby();
        });
        penHookWs();
        penSend({ type: 'penalty_lobby' });
      }

      // Enter / leave the penalty view. (Wraps the poker client's showView
      // wrapper, which wraps the original.)
      (function () {
        var _showView = showView;
        showView = function (name) {
          var leaving = PK._active && name !== 'penalty';
          _showView(name);
          if (name === 'penalty') {
            PK._active = true;
            penInit();
            penHookWs();
            penSend({ type: 'penalty_lobby' });
            penEnsureScene();
            if (PK.match) { penSnd('penCrowdStart'); penRender(PK.match); } else penShowLobby();
            penSoundLabel();
          } else if (leaving) {
            PK._active = false;
            penSnd('penCrowdStop');
            penStopTimer();
          }
        };
      })();
