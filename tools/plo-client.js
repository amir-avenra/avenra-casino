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
        { left: '86%', top: '61%' },
        { left: '86%', top: '24%' },
        { left: '50%', top: '-2%' },
        { left: '14%', top: '24%' },
        { left: '14%', top: '61%' },
      ];
      // Where each seat's bet chips sit: 40% of the way from the seat
      // toward the table centre, so the chips read as "in front of" the
      // player (like a real table) instead of text under their name.
      var PLO_BET_POS = [
        { left: '50%', top: '68.6%' },
        { left: '71.6%', top: '54.2%' },
        { left: '71.6%', top: '32%' },
        { left: '50%', top: '16.4%' },
        { left: '28.4%', top: '32%' },
        { left: '28.4%', top: '54.2%' },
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
          // Preflop: no board yet, and PLO lets you use exactly 2 hole
          // cards in the final hand — so the only made hand you can have
          // is a pair, even if you hold two pairs or trips in hand.
          var counts = {};
          hole.forEach(function(c){ counts[c.r] = (counts[c.r] || 0) + 1; });
          var hasPair = Object.keys(counts).some(function(r){ return counts[r] >= 2; });
          return hasPair ? 'Pair' : '';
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
      var PLO_SND = {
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
        // A card landing softly on felt: a gentle low swish, then a
        // soft muted thud. Warm and quiet — never a sharp, dry snap.
        deal: function(){
          this.noise(0.14, 0.055, 800, 0, 350, 0.7);
          this.tone(90, 0.16, 'sine', 0.06, 0.08, 55, true);
        },
        // Real clay chips: a short woody clack, never a sine ping. A few
        // of them, slightly spread, so a stack sounds like a stack.
        chip: function(){
          var n = 2 + Math.floor(Math.random() * 2);
          for (var i = 0; i < n; i++) {
            var f = 900 + Math.random() * 700;
            this.noise(0.045, 0.10, f, i * 0.045, 0, 2.2);
          }
          this.tone(140, 0.06, 'sine', 0.05, 0.02, 90);
        },
        click: function(){ this.noise(0.04, 0.07, 1600, 0, 0, 2.0); },
        // Your turn: a soft wooden tap on the felt, like the dealer
        // nudging you — one low tock, quiet, no chime.
        turn: function(){
          this.noise(0.05, 0.09, 800, 0, 0, 1.6);
          this.tone(180, 0.12, 'sine', 0.07, 0, 120);
        },
        // Folding: the cards slide away, then a soft muted thud.
        fold: function(){
          this.noise(0.22, 0.09, 1600, 0, 400, 0.9);
          this.tone(110, 0.16, 'sine', 0.08, 0.05, 65);
        },
        // A bet is just chips being pushed in — no coin ping.
        bet: function(){
          this.chip();
          this.noise(0.14, 0.07, 1200, 0.10, 500, 1.0);
        },
        // Showdown: the hands are turned over — a soft fan of cards,
        // then quiet. No drumroll, no arpeggio.
        drumroll: function(){
          for (var i = 0; i < 3; i++) this.noise(0.12, 0.06, 1400 - i * 300, i * 0.09, 500, 0.8);
        },
        // The reveal: one soft card swish, nothing more.
        reveal: function(){
          this.noise(0.16, 0.06, 900, 0, 350, 0.7);
        },
        // Winning: restrained and warm — a low, soft major chord that
        // swells slowly, plus chips sliding toward the winner. No
        // fanfare, no sparkles.
        win: function(){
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
          }, 3000);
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
        // never all the cards. A fold win highlights nothing: no hand
        // caused it, the winner's hole cards are just revealed.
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
          if (boardLen > prev.boardLen) PLO_SND.deal();
          if (myHole > prev.myHole && myHole > 0) PLO_SND.deal();
          if (t.pot > prev.pot) PLO_SND.chip();
          if (t.myAction && !prev.myTurn) PLO_SND.turn();
          if (t.stage === 'showdown' && prev.stage !== 'showdown') {
            PLO_SND.drumroll();
            setTimeout(function(){ PLO_SND.reveal(); }, 600);
            if (iWon) setTimeout(function(){ PLO_SND.win(); }, 1150);
          }
        }
        PKO.prev = { tableId: t.tableId, stage: t.stage, boardLen: boardLen, pot: t.pot,
          myTurn: !!t.myAction, myHole: myHole,
          bets: t.seats.map(function(s){ return s.bet || 0; }),
          stacks: t.seats.map(function(s){ return s.stack || 0; }) };
        $("pokerPot").textContent = fmtUsd(t.pot);
        var stLbl = $("pokerStakesLabel");
        if (stLbl) stLbl.textContent = 'PLO5 · ' + t.stakes + ' · 6MAX';
        var potEl = document.querySelector('.plo-pot');
        if (potEl) potEl.classList.toggle('hot', prev.tableId === t.tableId && t.pot > prev.pot);
        // Board
        var board = $("pokerBoard");
        board.innerHTML = '';
        for (var i = 0; i < 5; i++) {
          if (t.board[i]) {
            var bc = cardEl(t.board[i]);
            if (winCardSet[t.board[i].s + '-' + t.board[i].r]) bc.classList.add('win-card');
            else if (t.stage === 'showdown' && !(t.lastResult && t.lastResult.byFold)) bc.classList.add('dim');
            if (i >= prev.boardLen) bc.classList.add('dealt');
            board.appendChild(bc);
          } else {
            var ph = document.createElement('div');
            ph.className = 'pcard'; ph.style.background = 'rgba(0,0,0,.22)';
            ph.style.boxShadow = 'inset 0 0 0 2px rgba(255,255,255,.18)';
            board.appendChild(ph);
          }
        }
        // Seats around the oval; my seat is always at the bottom.
        var wrap = $("ploSeats");
        wrap.innerHTML = '';
        var winSeatSet = {};
        if (t.lastResult && t.lastResult.winners) t.lastResult.winners.forEach(function(w){ winSeatSet[w.seat] = true; });
        t.seats.forEach(function(seat){
          var disp = mySeat >= 0 ? (seat.seat - mySeat + 6) % 6 : seat.seat;
          var pos = PLO_SEAT_POS[disp];
          var el = document.createElement('div');
          el.className = 'oseat' + (seat.seat === mySeat ? ' me' : '') + (seat.folded ? ' folded' : '') + (seat.turn ? ' turn' : '') + (winSeatSet[seat.seat] ? ' winner' : '');
          el.style.left = pos.left;
          el.style.top = pos.top;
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
            var cards = document.createElement('div');
            cards.className = 'cards';
            if (seat.hole && seat.hole.length) {
              var freshHole = (seat.seat === mySeat) && prev.tableId === t.tableId && myHole > prev.myHole;
              seat.hole.forEach(function(c){
                var hc = cardEl(c, { small: true });
                if (winCardSet[c.s + '-' + c.r]) hc.classList.add('win-card');
                else if (t.stage === 'showdown' && !(t.lastResult && t.lastResult.byFold)) hc.classList.add('dim');
                if (freshHole) hc.classList.add('dealt');
                cards.appendChild(hc);
              });
            } else {
              for (var k = 0; k < (seat.holeCount || 0); k++) cards.appendChild(cardBackEl(true));
              if (!seat.holeCount) cards.innerHTML = '<span style="color:rgba(255,255,255,.5); font-size:11px">—</span>';
            }
            el.appendChild(cards);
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
              tt.innerHTML = '<svg viewBox="0 0 34 34" width="34" height="34"><circle cx="17" cy="17" r="13.5" fill="rgba(0,0,0,.6)" stroke="rgba(255,255,255,.18)" stroke-width="3"/><circle class="turn-ring" cx="17" cy="17" r="13.5" fill="none" stroke="#00d9ff" stroke-width="3" stroke-linecap="round" stroke-dasharray="84.8" stroke-dashoffset="0" transform="rotate(-90 17 17)"/><text class="turn-secs" x="17" y="21" text-anchor="middle">30</text></svg>';
              el.appendChild(tt);
            }
            // The bet as chips in front of the seat (only while a bet
            // stands) — a small gold pill between the seat and the board.
            if (seat.bet > 0) {
              var betGrew = prev.tableId === t.tableId && prev.bets && (prev.bets[seat.seat] || 0) < seat.bet;
              var bpos = PLO_BET_POS[disp];
              if (bpos) {
                var ob = document.createElement('div');
                ob.className = 'obet' + (betGrew ? ' pop' : '');
                ob.style.left = bpos.left; ob.style.top = bpos.top;
                ob.textContent = fmtUsd(seat.bet);
                wrap.appendChild(ob);
              }
            }
          }
          wrap.appendChild(el);
        });
        // Buy-in modal: only after tapping SIT (or via + شارژ چیپ while seated).
        var buyBar = $("pokerBuyModal");
        if (buyBar) buyBar.classList.toggle('hidden', !((mySeat < 0 && PKO.pendingSeat >= 0) || PKO.topupOpen));
        var topupBtn = $("pokerTopupBtn");
        if (topupBtn) topupBtn.classList.toggle('hidden', mySeat < 0);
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
          var seat = PKO.pendingSeat >= 0 ? PKO.pendingSeat : (t.seats.find(function(s){ return s.empty; }) || {}).seat;
          if (seat == null) { toast('صندلی خالی نیست'); return; }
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
