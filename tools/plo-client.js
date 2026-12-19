      "use strict";
      /* ================= POKER ONLINE (Texas Hold'em, real players, server-authoritative) =================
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
        // Connection heartbeat: hbLast = time of the last received message.
        // A silent drop (VPN / tunnel cut) never fires onclose, so the
        // heartbeat is the only thing that notices it.
        hbTimer: null, hbLast: 0, hbDead: false, wasDown: false,
        _connectTimer: null, _actionSent: false,
      };
      // Seat positions around the oval (display seats, me always at the
      // bottom). The "me" seat sits at 79%, not 85%: its column (cards +
      // hint + avatar + name/stack + action pill, ~190px) extends ~95px
      // below its centre, and at 85% the stack text and the action pill
      // slid under the bottom action bar on phones (Amir's screenshot
      // 2026-12-10: "$0.45" sliced, action pill hidden). At 79% the
      // whole seat stays inside the stage, with the bet pill (58%)
      // still clear above the cards. The LOWER side seats (disp 1 and 5) sit at 89%/11% and 72% —
      // stuck to the rim and lower than the old 86%/14% at 67%: with the old
      // spot their hole cards (top of the seat column) overlapped the board's
      // outer cards by ~8px at showdown, worse with the win lift. The new
      // spot leaves ~25px clear of the board (16px even with the lift), and
      // the bet pills (PLO_BET_POS disp 1/5) moved down with them.
      var PLO_SEAT_POS = [
        { left: '50%', top: '79%' },
        { left: '89%', top: '72%' },
        { left: '86%', top: '24%' },
        { left: '50%', top: '4%' },
        { left: '14%', top: '24%' },
        { left: '11%', top: '72%' },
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
        // Texas Hold'em: best 5 cards from the 2 hole cards + the board
        // (3 flop / 4 turn / 5 river) — any combination, no forced 2+3.
        if (!hole || hole.length !== 2 || !board || board.length < 3) return null;
        var all = hole.concat(board), n = all.length, best = null;
        for (var a=0;a<n-4;a++) for (var b=a+1;b<n-3;b++)
          for (var c=b+1;c<n-2;c++) for (var d=c+1;d<n-1;d++) for (var e=d+1;e<n;e++){
            var sc = pkEval5([all[a],all[b],all[c],all[d],all[e]]);
            if (!best || pkCmpScore(sc,best) > 0) best = sc;
          }
        return best;
      }
      // Hand-strength hint under my own cards: just the English category
      // name ("Straight", "Two Pair", ...). High card shows nothing.
      var HAND_EN = ['High Card', 'Pair', 'Two Pair', 'Three of a Kind',
        'Straight', 'Flush', 'Full House', 'Four of a Kind', 'Straight Flush'];
      function pkHandHint(hole, board){
        if (!hole || hole.length !== 2) return '';
        if (!board || board.length === 0) {
          // Preflop (Texas Hold'em): 2 hole cards — a pocket pair is a
          // Pair, anything else shows nothing yet.
          return hole[0].r === hole[1].r ? 'Pair' : '';
        }
        var sc = pkBestHand(hole, board);
        if (!sc || sc[0] < 1) return '';
        if (sc[0] === 8 && sc[1] === 14) return 'Royal Flush';
        return HAND_EN[sc[0]];
      }


      /* ================= v2 CLIENT: settings, helpers, effects ================= */
      var PLO_BET_POS = [
        { left: '50%', top: '58%' }, { left: '70%', top: '68%' }, { left: '67%', top: '27%' },
        { left: '50%', top: '21%' }, { left: '33%', top: '27%' }, { left: '30%', top: '68%' },
      ];
      var PLO_STREETS = ['preflop', 'flop', 'turn', 'river'];
      var PLO_ACT_FA = { fold: 'فولد', check: 'چک', call: 'کال', bet: 'شرط', raise: 'ریز', allin: 'آل‌این' };

      var PLO_UI = (function(){
        var K = 'ploUiCfg2', D = { felt: 'green', back: 'navy', four: false, hints: true }, c = {}, k;
        for (k in D) c[k] = D[k];
        try { var j = JSON.parse(localStorage.getItem(K) || 'null'); if (j) for (k in D) if (typeof j[k] === typeof D[k]) c[k] = j[k]; } catch (e) {}
        return {
          cfg: c,
          save: function(){ try { localStorage.setItem(K, JSON.stringify(c)); } catch (e) {} },
          apply: function(){
            var t = document.getElementById('ploTable'); if (!t) return;
            t.setAttribute('data-felt', c.felt); t.setAttribute('data-cardback', c.back); t.classList.toggle('fc', !!c.four);
          },
        };
      })();

      function pkUsd(c){ return '\u2066' + fmtUsd(c) + '\u2069'; }
      function pkEsc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(ch){ return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]; }); }
      function pkBB(t){ var m = /\/\$?([\d.]+)\s*$/.exec((t && t.stakes) || ''); return m ? Math.max(1, Math.round(parseFloat(m[1]) * 100)) : 2; }
      function pkDisp(seatIdx, mySeat){ return mySeat >= 0 ? (seatIdx - mySeat + 6) % 6 : seatIdx; }
      function pkPan(disp){ var pos = PLO_SEAT_POS[disp]; return pos ? Math.max(-0.85, Math.min(0.85, (parseFloat(pos.left) - 50) / 50 * 0.9)) : 0; }
      function pkHue(name){ var h = 0, s = String(name || '?'); for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360; return h; }
      function pkSoundLabel(){
        var b = document.getElementById('pokerSoundBtn'); if (!b) return;
        b.textContent = PLO_SND.muted ? '🔇' : '🔊';
        b.classList.toggle('off', !!PLO_SND.muted);
      }

      /* ---------- cards (flip-capable) ---------- */
      /* Card faces are drawn, not typed: the four suits are SVG shapes from
         ONE shared sprite, so a heart is the same heart on every phone (the
         old text glyphs ♠♥♦♣ came from whatever font the device had, which
         made them uneven and collide with the index). Pips follow the real
         playing-card layouts; the lower half is turned upside down like a
         printed card. */
      var PK_SPRITE_DONE = false;
      function pkSprite(){
        if (PK_SPRITE_DONE || !document.body) return;
        PK_SPRITE_DONE = true;
        var d = document.createElement('div');
        d.setAttribute('aria-hidden', 'true');
        d.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden';
        d.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="0" height="0" focusable="false"><defs>' +
          '<symbol id="pks-h" viewBox="0 0 100 100"><path d="M50 94C46 90 4 60 4 32 4 15 17 5 30 5c9 0 16 5 20 13 4-8 11-13 20-13 13 0 26 10 26 27 0 28-42 58-46 62z"/></symbol>' +
          '<symbol id="pks-d" viewBox="0 0 100 100"><path d="M50 3C60 22 76 38 88 50 76 62 60 78 50 97 40 78 24 62 12 50 24 38 40 22 50 3z"/></symbol>' +
          '<symbol id="pks-s" viewBox="0 0 100 100"><path d="M50 3C54 22 96 42 96 64c0 15-11 25-24 25-9 0-17-4-21-12 1 9 5 15 13 19H36c8-4 12-10 13-19-4 8-12 12-21 12C15 89 4 79 4 64 4 42 46 22 50 3z"/></symbol>' +
          '<symbol id="pks-c" viewBox="0 0 100 100"><circle cx="50" cy="27" r="23"/><circle cx="25" cy="63" r="23"/><circle cx="75" cy="63" r="23"/><path d="M50 40L30 62h40zM49 55c0 18-4 31-14 41h30C55 86 51 73 51 55z"/></symbol>' +
          '<symbol id="pkc-k" viewBox="0 0 46 50"><rect x="39.6" y="20" width="1.8" height="30" fill="#e0a93a" stroke="#7a5a14" stroke-width=".4"/><circle cx="40.5" cy="19" r="2.4" fill="#e0a93a" stroke="#7a5a14" stroke-width=".4"/><path d="M5 50L8 34Q23 26 38 34L41 50z" fill="currentColor"/><path d="M12 33Q23 42 34 33L33 38Q23 47 13 38z" fill="#fff" stroke="currentColor" stroke-width=".5"/><ellipse cx="23" cy="19" rx="7" ry="8.5" fill="#f2cfa8" stroke="#3a2a1a" stroke-width=".5"/><path d="M15.6 19Q15.6 33 23 34Q30.4 33 30.4 19Q28 26.5 23 26.5Q18 26.5 15.6 19z" fill="#5b4a38"/><path d="M19 24.2Q23 22.6 27 24.2Q23 26 19 24.2z" fill="#5b4a38"/><circle cx="20" cy="17.6" r=".95" fill="#2a1a10"/><circle cx="26" cy="17.6" r=".95" fill="#2a1a10"/><path d="M23 18.6v3" stroke="#a77" stroke-width=".5" fill="none"/><path d="M14.4 12L15.4 3.5 19.4 7.6 23 1.6 26.6 7.6 30.6 3.5 31.6 12z" fill="#e0a93a" stroke="#7a5a14" stroke-width=".5" stroke-linejoin="round"/><rect x="14.4" y="10.4" width="17.2" height="3.2" fill="#e0a93a" stroke="#7a5a14" stroke-width=".5"/><circle cx="19" cy="12" r=".8" fill="currentColor"/><circle cx="23" cy="12" r=".8" fill="currentColor"/><circle cx="27" cy="12" r=".8" fill="currentColor"/></symbol><symbol id="pkc-q" viewBox="0 0 46 50"><path d="M5 50L9 36Q23 29 37 36L41 50z" fill="currentColor"/><path d="M11.5 20Q10.5 6 23 6.5 35.5 6 34.5 20L36.6 37Q30.5 35.5 30 28L16 28Q15.5 35.5 9.4 37z" fill="#3b2a1c"/><ellipse cx="23" cy="20" rx="6.4" ry="8" fill="#f2cfa8" stroke="#3a2a1a" stroke-width=".5"/><path d="M16.6 17Q23 11.5 29.4 17Q23 14.8 16.6 17z" fill="#3b2a1c"/><circle cx="20.2" cy="19" r=".9" fill="#2a1a10"/><circle cx="25.8" cy="19" r=".9" fill="#2a1a10"/><path d="M21.2 24.2Q23 25.4 24.8 24.2" stroke="#b44" stroke-width=".7" fill="none" stroke-linecap="round"/><path d="M15 11L16 4.6 19.6 8.2 23 2.8 26.4 8.2 30 4.6 31 11z" fill="#e0a93a" stroke="#7a5a14" stroke-width=".5" stroke-linejoin="round"/><rect x="15" y="9.6" width="16" height="2.8" fill="#e0a93a" stroke="#7a5a14" stroke-width=".5"/><circle cx="23" cy="11" r=".8" fill="currentColor"/><path d="M14 36Q23 44 32 36" stroke="#e0a93a" stroke-width="1.6" fill="none"/><circle cx="23" cy="41" r="1.7" fill="#e0a93a" stroke="#7a5a14" stroke-width=".4"/><g transform="translate(37 40)"><circle cx="0" cy="-2.6" r="1.9" fill="#fff" stroke="#555" stroke-width=".3"/><circle cx="2.5" cy="-.8" r="1.9" fill="#fff" stroke="#555" stroke-width=".3"/><circle cx="1.5" cy="2" r="1.9" fill="#fff" stroke="#555" stroke-width=".3"/><circle cx="-1.5" cy="2" r="1.9" fill="#fff" stroke="#555" stroke-width=".3"/><circle cx="-2.5" cy="-.8" r="1.9" fill="#fff" stroke="#555" stroke-width=".3"/><circle r="1.3" fill="#e0a93a"/></g></symbol><symbol id="pkc-j" viewBox="0 0 46 50"><line x1="5" y1="12" x2="5" y2="50" stroke="#8a8f98" stroke-width="1.5"/><path d="M5 12L1 16.5 1 24 5 20z" fill="#e0a93a" stroke="#7a5a14" stroke-width=".4"/><path d="M5 50L9 35Q23 28 37 35L41 50z" fill="currentColor"/><path d="M16.4 32.6L23 41 29.6 32.6" stroke="#fff" stroke-width="2.4" fill="none" stroke-linejoin="round"/><path d="M14.4 15Q11.6 25 15.6 30L17 18zM31.6 15Q34.4 25 30.4 30L29 18z" fill="#7a4a22"/><ellipse cx="23" cy="20.4" rx="6.3" ry="7.6" fill="#f2cfa8" stroke="#3a2a1a" stroke-width=".5"/><circle cx="20.2" cy="19.4" r=".9" fill="#2a1a10"/><circle cx="25.8" cy="19.4" r=".9" fill="#2a1a10"/><path d="M21.2 24.6Q23 25.8 24.8 24.6" stroke="#a44" stroke-width=".7" fill="none" stroke-linecap="round"/><path d="M30 9.5Q42 1 41.5 14Q39 7.6 33.4 11z" fill="#e0a93a" stroke="#7a5a14" stroke-width=".5" stroke-linejoin="round"/><path d="M12.6 15.6Q13 4.4 23.6 5Q33.4 5.4 33.4 15.6Q23 11.6 12.6 15.6z" fill="currentColor"/><path d="M12.8 14.4Q23 10.6 33.2 14.4" stroke="#e0a93a" stroke-width="1.5" fill="none"/></symbol>' +
          '</defs></svg>';
        document.body.appendChild(d);
      }
      function pkSu(k){ return '<svg viewBox="0 0 100 100" focusable="false"><use href="#pks-' + k + '"/></svg>'; }
      /* [column 0|1|2, vertical position as % of the card height] */
      var PK_PIPS = {
        2:  [[1,20],[1,80]],
        3:  [[1,20],[1,50],[1,80]],
        4:  [[0,20],[2,20],[0,80],[2,80]],
        5:  [[0,20],[2,20],[1,50],[0,80],[2,80]],
        6:  [[0,20],[2,20],[0,50],[2,50],[0,80],[2,80]],
        7:  [[0,20],[2,20],[1,35],[0,50],[2,50],[0,80],[2,80]],
        8:  [[0,20],[2,20],[1,35],[0,50],[2,50],[1,65],[0,80],[2,80]],
        9:  [[0,20],[2,20],[0,40],[2,40],[1,50],[0,60],[2,60],[0,80],[2,80]],
        10: [[0,20],[2,20],[1,30],[0,40],[2,40],[0,60],[2,60],[1,70],[0,80],[2,80]]
      };
      var PK_COL = [35, 50, 65];
      function pkCardEl(c, o){
        o = o || {};
        pkSprite();
        var d = document.createElement('div');
        d.className = 'pk-card s-' + c.s + (o.down ? ' down' : '');
        var r = rankTxt(c.r), su = pkSu(c.s), mid = '';
        var ix = '<div class="ix' + (r === '10' ? ' r10' : '') + '"><b>' + r + '</b>' + su + '</div>';
        if (c.r >= 11 && c.r <= 13) {
          var cid = c.r === 13 ? 'k' : c.r === 12 ? 'q' : 'j';
          mid = '<div class="court"><svg viewBox="0 0 46 100" focusable="false" aria-hidden="true">' +
            '<use href="#pkc-' + cid + '" x="0" y="0" width="46" height="50"/>' +
            '<use href="#pkc-' + cid + '" x="0" y="50" width="46" height="50" transform="rotate(180 23 75)"/>' +
            '<path d="M0 50H46" stroke="currentColor" stroke-width=".6" opacity=".35"/>' +
            '<use href="#pks-' + c.s + '" x="3" y="3" width="7" height="7"/>' +
            '<use href="#pks-' + c.s + '" x="3" y="3" width="7" height="7" transform="rotate(180 23 50)"/></svg></div>';
        } else if (c.r === 14) {
          mid = '<span class="p ace" style="left:50%;top:50%">' + su + '</span>';
        } else {
          (PK_PIPS[c.r] || []).forEach(function(p){
            mid += '<span class="p' + (p[1] > 50 ? ' dn' : '') + '" style="left:' + PK_COL[p[0]] + '%;top:' + p[1] + '%">' + su + '</span>';
          });
        }
        d.innerHTML = '<div class="in"><div class="face">' + ix + '<div class="mid">' + mid + '</div>' +
          '<span class="big">' + su + '</span>' + ix.replace('class="ix', 'class="ix b') + '</div><div class="bk"></div></div>';
        return d;
      }
      function pkBackEl(){
        var d = document.createElement('div');
        d.className = 'pk-card down';
        d.innerHTML = '<div class="in"><div class="face"></div><div class="bk"></div></div>';
        return d;
      }
      function pkFlipUp(el, delay, pan){
        setTimeout(function(){ el.classList.remove('down'); PLO_SND.cardFlip(pan); }, delay || 30);
      }

      /* ---------- chips ---------- */
      var PK_DENOMS = [500, 100, 25, 5, 1];
      function pkChipsEl(amount, maxCols){
        var wrap = document.createElement('span'); wrap.className = 'chipstack';
        var rem = amount, cols = 0;
        PK_DENOMS.forEach(function(dn){
          var n = Math.floor(rem / dn); rem -= n * dn;
          if (n > 0 && cols < (maxCols || 3)) {
            cols++;
            var col = document.createElement('span'); col.className = 'chipcol';
            for (var i = 0; i < Math.min(n, 6); i++) { var ch = document.createElement('span'); ch.className = 'chip c' + dn; col.appendChild(ch); }
            wrap.appendChild(col);
          }
        });
        if (!wrap.children.length && amount > 0) { var c1 = document.createElement('span'); c1.className = 'chipcol'; c1.innerHTML = '<span class="chip c1"></span>'; wrap.appendChild(c1); }
        return wrap;
      }
      function pkTablePx(pos){
        var tb = $("ploTable"); if (!tb) return { x: 0, y: 0 };
        return { x: parseFloat(pos.left) / 100 * tb.clientWidth, y: parseFloat(pos.top) / 100 * tb.clientHeight };
      }
      function pkElPx(el){
        var tb = $("ploTable"); if (!tb || !el) return { x: 0, y: 0 };
        var a = el.getBoundingClientRect(), b = tb.getBoundingClientRect();
        return { x: a.left - b.left + a.width / 2, y: a.top - b.top + a.height / 2 };
      }
      function pkAnim(el, frames, opts, done){
        if (!el.animate) { if (done) done(); return; }
        var a = el.animate(frames, opts);
        a.onfinish = function(){ if (done) done(); };
        a.oncancel = function(){ if (done) done(); };
      }
      // Chips sliding from one point to another over the felt.
      function pkFlyChips(from, to, amount, delay){
        var fx = $("ploFx"); if (!fx || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        var n = Math.max(2, Math.min(6, 2 + Math.round(Math.log(1 + amount / 2) )));
        var dn = amount >= 500 ? 500 : amount >= 100 ? 100 : amount >= 25 ? 25 : amount >= 5 ? 5 : 1;
        for (var i = 0; i < n; i++) (function(i){
          var el = document.createElement('div'); el.className = 'fly-chip';
          el.innerHTML = '<span class="chip c' + dn + '"></span>';
          el.style.left = (from.x - 8) + 'px'; el.style.top = (from.y - 4) + 'px';
          fx.appendChild(el);
          var dx = to.x - from.x + (Math.random() - .5) * 14, dy = to.y - from.y + (Math.random() - .5) * 10;
          pkAnim(el, [
            { transform: 'translate(0,0) scale(.8)', opacity: 0 },
            { transform: 'translate(' + (dx * .15) + 'px,' + (dy * .15 - 12) + 'px) scale(1.1)', opacity: 1, offset: .15 },
            { transform: 'translate(' + dx + 'px,' + dy + 'px) scale(1)', opacity: 1, offset: .88 },
            { transform: 'translate(' + dx + 'px,' + dy + 'px) scale(1)', opacity: 0 },
          ], { duration: 620 + i * 40, delay: (delay || 0) + i * 55, easing: 'cubic-bezier(.3,.7,.3,1)', fill: 'backwards' }, function(){ if (el.parentNode) el.parentNode.removeChild(el); });
        })(i);
      }
      // A little card sliding from the deck to a seat (visual part of the deal).
      function pkFlyCard(to, delay){
        var fx = $("ploFx"), deck = $("ploDeck"); if (!fx || !deck || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        var from = pkElPx(deck);
        var el = document.createElement('div'); el.className = 'fly-card';
        el.style.left = (from.x - 10) + 'px'; el.style.top = (from.y - 14) + 'px';
        fx.appendChild(el);
        var dx = to.x - from.x, dy = to.y - from.y, rot = (Math.random() - .5) * 50;
        pkAnim(el, [
          { transform: 'translate(0,0) rotate(0deg) scale(1)', opacity: 1 },
          { transform: 'translate(' + dx + 'px,' + dy + 'px) rotate(' + rot + 'deg) scale(.8)', opacity: 1, offset: .85 },
          { transform: 'translate(' + dx + 'px,' + dy + 'px) rotate(' + rot + 'deg) scale(.8)', opacity: 0 },
        ], { duration: 380, delay: delay || 0, easing: 'cubic-bezier(.25,.8,.3,1)', fill: 'backwards' }, function(){ if (el.parentNode) el.parentNode.removeChild(el); });
      }
      // A card that lands on the board slides in from the deck.
      function pkSlideFromDeck(el, delay){
        var deck = $("ploDeck"); if (!deck || !el.animate || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        var a = pkElPx(deck), b = pkElPx(el);
        pkAnim(el, [
          { transform: 'translate(' + (a.x - b.x) + 'px,' + (a.y - b.y) + 'px) scale(.45) rotate(-18deg)', opacity: 0 },
          { transform: 'none', opacity: 1 },
        ], { duration: 420, delay: delay || 0, easing: 'cubic-bezier(.25,.8,.35,1.1)', fill: 'backwards' });
      }
      // Floating action label over a seat ("CALL $0.04").
      function pkPop(disp, text, cls){
        var fx = $("ploFx"), pos = PLO_SEAT_POS[disp]; if (!fx || !pos) return;
        var p = pkTablePx(pos), el = document.createElement('div');
        el.className = 'pk-pop ' + (cls || ''); el.textContent = text;
        el.style.left = p.x + 'px'; el.style.top = (p.y - (disp === 0 ? 40 : 6)) + 'px';
        fx.appendChild(el);
        setTimeout(function(){ if (el.parentNode) el.parentNode.removeChild(el); }, 1800);
      }

      function pkConfetti(tbl){
        var colors = ['#e9bd45', '#f6d878', '#1fd06a', '#ffffff', '#ff9d9d', '#7ef3ff'];
        for (var i = 0; i < 26; i++) {
          var p = document.createElement('div');
          p.className = 'plo-confetti';
          p.style.left = (4 + Math.random() * 92) + '%';
          p.style.background = colors[i % colors.length];
          p.style.animationDelay = (Math.random() * 0.6) + 's';
          tbl.appendChild(p);
          (function(el){ setTimeout(function(){ if (el.parentNode) el.parentNode.removeChild(el); }, 3400); })(p);
        }
      }
      // Circular turn timer: the ring around the turn player's avatar drains,
      // and my own last 5 seconds tick (with a haptic buzz).
      var PK_RING_C = 163.36;
      function pkTickTimer(){
        var tt = document.querySelector('.turn-timer');
        if (!tt || !PKO.table || PKO.table.turn < 0 || !PKO._turnDeadline) return;
        var total = PKO._turnTotal || 30000;
        var left = Math.max(0, PKO._turnDeadline - Date.now());
        var frac = total > 0 ? left / total : 0;
        var ring = tt.querySelector('.turn-ring');
        var secsEl = tt.parentNode ? tt.parentNode.querySelector('.turn-secs') : null;
        if (ring) ring.style.strokeDashoffset = (PK_RING_C * (1 - frac)).toFixed(1);
        var s = Math.ceil(left / 1000);
        if (secsEl) secsEl.textContent = s;
        tt.classList.toggle('low', s <= 10 && s > 5);
        tt.classList.toggle('crit', s <= 5);
        if (PKO.table.myAction && s <= 5 && s >= 1 && PKO._lastTickSec !== s) { PKO._lastTickSec = s; PLO_SND.tick(s); }
        if (!PKO.table.myAction || s > 5) PKO._lastTickSec = -1;
      }
      if (!window._pkTimerStarted) { window._pkTimerStarted = true; setInterval(pkTickTimer, 200); }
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
      // Each winner gets a climbing "+$x" at THEIR OWN seat (display seat =
      // rotated so I am at the bottom) and the pot's chips slide to them.
      function pkWinCelebration(winners){
        var seats = $("ploSeats"), t = PKO.table;
        if (!seats || !t) return;
        var mySeat = t.mySeat, potPos = pkElPx($("pokerBoard"));
        winners.forEach(function(w, idx){
          var disp = pkDisp(w.seat, mySeat), pos = PLO_SEAT_POS[disp];
          if (!pos) return;
          var f = document.createElement('div');
          f.className = 'plo-win-amount'; f.textContent = '+$0.00';
          f.style.left = pos.left; f.style.top = pos.top;
          seats.appendChild(f);
          pkCountUp(f, 0, w.amount, 1800, '+');
          (function(el){ setTimeout(function(){ if (el.parentNode) el.parentNode.removeChild(el); }, 4000); })(f);
          pkFlyChips({ x: potPos.x, y: potPos.y }, pkTablePx(pos), w.amount, 350 + idx * 150);
        });
      }
      // Card collect at showdown end: when the server sets collecting (0.8s
      // before the board clears), the board cards and the winner's hole cards
      // fly toward the winner's seat and fade, instead of just vanishing.
      // Direction is board centre -> winner's seat (table-relative px),
      // clamped to 170px; --cx/--cy feed the .collect CSS rule.
      function pkCollect(t, mySeat){
        if (!t.collecting || t.stage !== 'showdown' || !t.lastResult || !t.lastResult.winners || !t.lastResult.winners.length) return;
        var board = $("pokerBoard");
        var wSeat = t.lastResult.winners[0].seat;
        var disp = pkDisp(wSeat, mySeat), pos = PLO_SEAT_POS[disp];
        var winEl = PKO._seatEls && PKO._seatEls[wSeat];
        if (!board || !pos || !winEl) return;
        var from = pkElPx(board), to = pkTablePx(pos);
        var dx = to.x - from.x, dy = to.y - from.y;
        if (Math.sqrt(dx * dx + dy * dy) < 1) { dx = 0; dy = 0; }
        // Board cards sweep the FULL distance to the winner (no clamp: the
        // old 170px clamp stopped them mid-air) one after another, each
        // slightly rotated, like a dealer gathering the cards in.
        Array.prototype.forEach.call(board.children, function(c, i){
          if (c.classList && !c.classList.contains('empty')) {
            c.style.setProperty('--cx', dx.toFixed(0) + 'px');
            c.style.setProperty('--cy', dy.toFixed(0) + 'px');
            c.style.setProperty('--cr', ((i - 2) * 4) + 'deg');
            c.style.transitionDelay = (i * 50) + 'ms, ' + (i * 50 + 270) + 'ms';
            c.classList.add('collect');
          }
        });
        // The winner's hole cards are already at their seat: they tuck a
        // little toward the seat centre and fade with the board cards.
        Array.prototype.forEach.call(winEl.querySelectorAll('.ocards .pk-card'), function(c, ci){
          c.style.setProperty('--cx', '0px');
          c.style.setProperty('--cy', '14px');
          c.style.setProperty('--cr', (ci === 0 ? -5 : 5) + 'deg');
          c.style.transitionDelay = '100ms, 370ms';
          c.classList.add('collect');
        });
      }
      function pkBanner(text){
        var b = $("pokerBanner"); if (!b) return;
        clearTimeout(PKO._bannerT);
        if (!text) { b.classList.remove('show'); return; }
        b.textContent = text; b.classList.add('show');
        PKO._bannerT = setTimeout(function(){ b.classList.remove('show'); }, 5200);
      }

      /* ---------- status / money ---------- */
      function pkStatus(html){ $("pokerStatus").innerHTML = html; }
      function pkCoins(n){
        PKO.coins = n;
        $("pokerCoinsShow").textContent = faNum(n);
        var bb = $("pokerBalanceShow"); if (bb) bb.textContent = fmtUsd(n);
        var hb = $("pokerHeroBalance"); if (hb) hb.textContent = fmtUsd(n);
        if (typeof balance !== 'undefined') { balance = n; if (typeof renderBalance === 'function') renderBalance(); }
      }
      function pkSend(obj){
        if (PKO.ws && PKO.ws.readyState === 1) { PKO.ws.send(JSON.stringify(obj)); return true; }
        var now = Date.now();
        if (!PKO._wsWarnAt || now - PKO._wsWarnAt > 3000) { PKO._wsWarnAt = now; toast('اتصال به سرور قطع است؛ صبر کن وصل شود…'); }
        // The socket is down: remember what was lost so it can be replayed
        // after the reconnect instead of silently vanishing. A join sent
        // into a dead socket is what left Amir stuck on an empty table with
        // a dead Leave button (PKO.table stayed null, so no re-join ever
        // fired). 'join' / 'sit' / 'action' are all re-validated by the
        // server, so a stale replay is rejected, never wrongly applied.
        if (obj && obj.type === 'join') { PKO.pendingJoin = obj.tableId; pkConnect(); }
        else if (obj && obj.type === 'sit') { PKO.pendingSit = { obj: obj, at: now }; pkConnect(); }
        else if (obj && obj.type === 'action') { PKO.pendingAction = { obj: obj, at: now }; pkConnect(); }
        return false;
      }
      function pkConn(ok){
        var d = document.getElementById('pokerConnDot'); if (d) d.classList.toggle('off', !ok);
      }
      function pkShowBuyModal(){
        PKO._buyShownAt = Date.now();
        setTimeout(function(){ var bar = $("pokerBuyModal"); if (bar) bar.classList.remove('hidden'); }, 80);
      }

      function pkConnect(){
        if (PKO.ws && (PKO.ws.readyState === 0 || PKO.ws.readyState === 1)) return;
        var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
        var ws = new WebSocket(proto + location.host + '/ws');
        PKO.ws = ws;
        // A connect that hangs (blackholed SYN, dead tunnel) must not wedge
        // the client: pkConnect() refuses to run while a socket is
        // CONNECTING, so kill a socket that stays CONNECTING for > 5 s —
        // closing it runs the onclose -> reconnect path.
        if (PKO._connectTimer) clearTimeout(PKO._connectTimer);
        PKO._connectTimer = setTimeout(function(){
          var w = PKO.ws;
          if (w && w === ws && w.readyState === 0) { try { w.close(); } catch (e) {} }
        }, 5000);
        ws.onopen = function(){
          pkConn(true);
          if (PKO._connectTimer) { clearTimeout(PKO._connectTimer); PKO._connectTimer = null; }
          // Fresh socket: tell the player the moment we are back (only if we
          // were actually down — not on first load). The v6 patch resets
          // PKO._retry here (pkConn(true); PKO._retry = 0).
          PKO.hbLast = Date.now(); PKO.hbDead = false;
          if (PKO.wasDown) { PKO.wasDown = false; toast('اتصال برقرار شد ✓'); }
          // Heartbeat: ping every 2 s. ANY incoming message (table_state,
          // coins, pong…) proves the link is alive. If nothing arrives for
          // > 3 s the link is dead — say so immediately and close the socket
          // ourselves, so the reconnect path runs now instead of waiting for
          // TCP to notice (which can take minutes on a silent drop).
          if (PKO.hbTimer) clearInterval(PKO.hbTimer);
          PKO.hbTimer = setInterval(function(){
            var w = PKO.ws;
            if (!w || w.readyState !== 1) return;
            try { w.send(JSON.stringify({ type: 'ping' })); } catch (e) {}
            if (!PKO.hbDead && Date.now() - (PKO.hbLast || 0) > 3000) {
              PKO.hbDead = true; PKO.wasDown = true;
              pkConn(false);
              pkStatus('اتصال قطع شد؛ در حال تلاش دوباره…');
              try { w.close(); } catch (e) {}
            }
          }, 2000);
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
          // Any message — table_state, coins, pong — proves the link is alive.
          PKO.hbLast = Date.now(); PKO.hbDead = false;
          // Backgammon (online) listens to the same socket; it must never break poker.
          if (typeof window.nardiOnWs === 'function') { try { window.nardiOnWs(m); } catch (e) { console.error('nardi ws', e); } }
          if (typeof window.hokmOnWs === 'function') { try { window.hokmOnWs(m); } catch (e) { console.error('hokm ws', e); } }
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
              ? 'حالت تست (مهمان): ' + pkEsc(m.name) + ' — برای بازی واقعی از مینی‌اپ تلگرام باز کن.'
              : 'وصل شدی، ' + pkEsc(m.name) + ' — یک میز را انتخاب کن.');
            pkSend({ type: 'list_tables' });
            // Re-attach to the table after a reconnect — including when the
            // original join was lost while the socket was down (pendingJoin).
            var jt = PKO.pendingJoin || (PKO.table && PKO.table.tableId);
            if (jt && document.getElementById('view-poker').classList.contains('on')) {
              pkSend({ type: 'join', tableId: jt });
            }
          } else if (m.type === 'auth_error') {
            pkStatus('ورود ناموفق: ' + pkEsc(m.error));
          } else if (m.type === 'lobby') {
            PKO.tables = m.tables || [];
            pkRenderLobby();
          } else if (m.type === 'table_state') {
            PKO.table = m.table;
            PKO.pendingJoin = null;
            // Replay anything the drop swallowed, now that we have fresh
            // state. The turn cannot have advanced past him while it was
            // his turn (it only moves on his action or the 30 s timeout,
            // after which myAction is null and nothing replays), and the
            // server re-validates every replay anyway.
            if (PKO.pendingSit && m.table && m.table.mySeat < 0 && PKO.pendingSit.obj.tableId === m.table.tableId) {
              var ps = PKO.pendingSit; PKO.pendingSit = null;
              var pseat = m.table.seats && m.table.seats[ps.obj.seat];
              if (Date.now() - ps.at < 25000 && pseat && pseat.empty) pkSend(ps.obj);
            } else if (PKO.pendingSit) { PKO.pendingSit = null; }
            if (PKO.pendingAction && m.table && m.table.myAction && PKO.pendingAction.obj.tableId === m.table.tableId) {
              var pa = PKO.pendingAction; PKO.pendingAction = null;
              if (Date.now() - pa.at < 25000) {
                var ma = m.table.myAction, okA = false;
                if (pa.obj.action === 'fold') okA = ma.toCall > 0;
                else if (pa.obj.action === 'call') okA = true;
                else if (pa.obj.action === 'raise') okA = pa.obj.amount >= ma.minRaiseTo && pa.obj.amount <= ma.maxBet;
                if (okA) pkSend(pa.obj);
              }
            } else if (PKO.pendingAction) { PKO.pendingAction = null; }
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
            // "Quick seat": take the first empty chair of the table we just joined.
            if (PKO.autoSit && m.table && m.table.mySeat < 0) {
              var free = m.table.seats.filter(function(s){ return s.empty; })[0];
              PKO.autoSit = false;
              if (free) { PKO.pendingSeat = free.seat; pkShowBuyModal(); pkStatus('صندلی ' + faNum(free.seat + 1) + ' برات انتخاب شد — مبلغ ورود را بزن.'); }
            }
            pkRenderTable();
          } else if (m.type === 'coins') {
            pkCoins(m.coins);
          } else if (m.type === 'error') {
            toast(m.error);
            pkStatus(pkEsc(m.error));
          }
        };
        ws.onclose = function(){
          PKO.ws = null; PKO.authed = false;
          pkConn(false);
          pkStatus('اتصال به سرور قطع شد؛ در حال تلاش دوباره…');
          if (PKO.reconnectTimer) clearTimeout(PKO.reconnectTimer);
          PKO.reconnectTimer = setTimeout(function(){
            if (document.getElementById('view-poker').classList.contains('on')) pkConnect();
          }, 1000);
        };
      }

      /* ---------- lobby ---------- */
      function pkJoinTable(t, autoSit){
        PLO_SND.ensure(); PLO_SND.click();
        PKO.table = null; PKO.prev = null; PKO.autoSit = !!autoSit; PKO.pendingJoin = t.id;
        $("pokerLobby").classList.add('hidden');
        $("pokerTableWrap").classList.remove('hidden');
        document.body.classList.add('plo-full');
        PLO_UI.apply();
        pkSend({ type: 'join', tableId: t.id });
        pkStatus('وارد ' + pkEsc(t.name) + ' شدی — یک صندلی خالی را انتخاب کن و با چیپ وارد شو.');
      }
      function pkRenderLobby(){
        var list = $("pokerTableList");
        list.innerHTML = '';
        var seated = 0;
        if (!PKO.tables.length) {
          list.innerHTML = '<p class="stack-line">هنوز میزی نیست.</p>';
        }
        PKO.tables.forEach(function(t){
          seated += t.seats || 0;
          var row = document.createElement('div');
          row.className = 'plo-lobby-row';
          var live = t.stage !== 'idle';
          var dots = '';
          for (var k = 0; k < (t.maxSeats || 6); k++) {
            var ang = (k * 360 / (t.maxSeats || 6) - 90) * Math.PI / 180;
            dots += '<i class="' + (k < t.seats ? 'on' : '') + '" style="left:' + (50 + 41 * Math.cos(ang)).toFixed(1) + '%;top:' + (50 + 40 * Math.sin(ang)).toFixed(1) + '%"></i>';
          }
          row.innerHTML = '<div class="mini">' + dots + '</div>' +
            '<div class="info"><div class="nm">' + pkEsc(t.name) + ' · Hold\'em</div>' +
            '<div class="meta"><span class="badge">' + pkEsc(t.stakes) + '</span><span class="badge ' + (live ? 'live' : '') + '">' + (live ? 'در حال بازی' : 'در انتظار بازیکن') + '</span>' +
            '<br>' + faNum(t.seats) + ' از ' + faNum(t.maxSeats) + ' نفر</div></div>';
          var btn = document.createElement('button');
          btn.className = 'btn gold'; btn.type = 'button'; btn.textContent = 'ورود به میز';
          btn.addEventListener('click', function(){ pkJoinTable(t, false); });
          row.appendChild(btn);
          list.appendChild(row);
        });
        var oc = $("pokerOnlineCount"); if (oc) oc.textContent = faNum(seated) + ' بازیکن سر میزها';
      }

      /* ---------- table rendering ---------- */
      // A seat's inner content only changes when one of these changes — so the
      // seat element is rebuilt only then, and reused otherwise (that is what
      // lets the card / ring transitions actually run).
      function pkSeatSig(seat, t, mySeat, winSeatSet, revealedHand, resultKey){
        if (seat.empty) return 'empty:' + (mySeat < 0 ? 'sit' : 'vacant');
        var holeKey = seat.hole ? seat.hole.map(function(c){ return c.s + '-' + c.r; }).join(',') : '';
        var laKey = seat.lastAction ? seat.lastAction.type + ':' + (seat.lastAction.amount || 0) : '';
        var hintKey = '';
        if (PLO_UI.cfg.hints && seat.seat === mySeat && seat.hole && seat.hole.length === 2 && !seat.folded) hintKey = pkHandHint(seat.hole, t.board) || '';
        return [
          's' + seat.seat, 'n' + (seat.seat === mySeat ? 'me' : seat.name), 'av' + (seat.avatar || ''),
          'dc' + (seat.disconnected ? 1 : 0), 'st' + seat.stack,
          'h' + holeKey, 'hc' + (seat.holeCount || 0), 'la' + laKey,
          'f' + (seat.folded ? 1 : 0), 'dl' + (seat.dealer ? 1 : 0), 'w' + (winSeatSet[seat.seat] ? 1 : 0),
          'tn' + (seat.turn ? 1 : 0), 'rh' + (revealedHand[seat.seat] || ''), 'hh' + hintKey, 'rk' + resultKey,
        ].join('|');
      }

      // Everything that is heard / seen because of what changed since the last state.
      function pkFx(t, prev, mySeat){
        var S = PLO_SND, bb = pkBB(t);
        if (!prev || prev.tableId !== t.tableId) return;
        var newHand = t.stage === 'preflop' && prev.stage !== 'preflop';
        var potPx = pkElPx($("pokerBoard"));
        var showdownNow = t.stage === 'showdown' && prev.stage !== 'showdown';
        var streetChanged = t.stage !== prev.stage && PLO_STREETS.indexOf(t.stage) > 0;

        // New hand: shuffle, dealer button, cards fly out to every player.
        if (newHand) {
          S.shuffle();
          var pans = [], k = 0;
          t.seats.forEach(function(s){
            if (s.empty || !(s.holeCount > 0)) return;
            var d = pkDisp(s.seat, mySeat), p = pkTablePx(PLO_SEAT_POS[d]);
            pans.push(pkPan(d));
            for (var c = 0; c < 3; c++) pkFlyCard(p, 450 + (k++) * 55);
          });
          setTimeout(function(){ S.dealBurst(Math.min(10, k), pans); }, 450);
          setTimeout(function(){ S.dealerBtn(); }, 450 + k * 55 + 100);
        }

        // Street change: bets are swept into the pot.
        if (streetChanged || showdownNow) {
          var swept = 0;
          prev.bets.forEach(function(b, i){
            if (b > 0) {
              swept += b;
              var pd = pkDisp(i, mySeat);
              pkFlyChips(pkTablePx(PLO_BET_POS[pd]), potPx, b, 120);
            }
          });
          if (swept > 0) setTimeout(function(){ S.chip(3); }, 160);
        }

        // New board cards.
        var boardLen = t.board.filter(function(c){ return !!c; }).length;
        if (boardLen > prev.boardLen) setTimeout(function(){ S.deal(boardLen - prev.boardLen); }, streetChanged ? 380 : 0);

        // Bets placed: chips slide from the seat to its bet spot.
        t.seats.forEach(function(s){
          if (s.empty) return;
          var before = prev.bets[s.seat] || 0;
          if (s.bet > before && !streetChanged) {
            var d = pkDisp(s.seat, mySeat);
            pkFlyChips(pkTablePx(PLO_SEAT_POS[d]), pkTablePx(PLO_BET_POS[d]), s.bet - before, 0);
          }
        });
        if (newHand) setTimeout(function(){ S.chip(2); }, 1300); // blinds

        // The player who just acted: label + sound for their action.
        if (!newHand && prev.turn >= 0 && t.turn !== prev.turn) {
          var as = t.seats[prev.turn];
          if (as && !as.empty && as.lastAction) {
            var la = as.lastAction, d2 = pkDisp(as.seat, mySeat), pan = pkPan(d2), scale = (la.amount || 0) / bb / 6;
            // My own action already popped (with sound) the moment I
            // tapped, in pkOptimisticAction — the server echo arriving
            // a round-trip later would show the same label and play the
            // same sound a second time. Skip it when it is mine and
            // recent (3 s); other players' (bot's) actions still pop.
            var isMine = prev.turn === mySeat;
            var dupOpt = isMine && PKO._optPop && (Date.now() - PKO._optPop.at < 3000);
            if (!dupOpt) {
              var txt = PLO_ACT_FA[la.type] || '';
              if (la.amount) txt += ' ' + pkUsd(la.amount);
              pkPop(d2, txt, la.type === 'raise' ? 'bet' : la.type);
              if (la.type === 'fold') S.fold(pan);
              else if (la.type === 'check') S.check(pan);
              else if (la.type === 'call') S.call(pan);
              else if (la.type === 'bet') S.bet(scale, pan);
              else if (la.type === 'raise') S.raise(scale, pan);
              else if (la.type === 'allin') { S.allin(pan); S.haptic('heavy'); }
            }
          }
        }

        // Turn moved: you get a clear cue; others only a faint tick.
        if (t.turn >= 0 && t.turn !== prev.turn) {
          if (t.myAction) setTimeout(function(){ S.myTurn(); }, 220);
          else setTimeout(function(){ S.turn(); }, 260);
        }

        // Showdown: hands turn over, then the win (or a soft loss) is heard.
        if (showdownNow) {
          var lr = t.lastResult, i = 0;
          if (lr && !lr.byFold && lr.revealed) {
            S.drumroll();
            lr.revealed.forEach(function(r){
              if (r.seat === mySeat) return;
              setTimeout(function(){ S.cardFlip(pkPan(pkDisp(r.seat, mySeat))); }, 160 + (i++) * 140);
            });
          }
          var iWon = !!(lr && lr.winners && lr.winners.some(function(w){ return w.seat === mySeat; }));
          var inHand = mySeat >= 0 && t.seats[mySeat] && t.seats[mySeat].inHand && !t.seats[mySeat].folded;
          var biggest = lr && lr.winners ? lr.winners.reduce(function(a, w){ return Math.max(a, w.amount); }, 0) : 0;
          setTimeout(function(){
            if (iWon) S.win(biggest >= bb * 40);
            else if (inHand && !(lr && lr.byFold)) S.lose();
            else if (lr && lr.winners && lr.winners.length) S.potSlide();
          }, lr && lr.byFold ? 250 : 800);
        }
      }

      function pkRenderTable(){
        var t = PKO.table;
        if (!t) return;
        var prev = PKO.prev || { tableId: -1, stage: '', boardLen: 0, pot: 0, myHole: 0, turn: -1, bets: [], stacks: [] };
        var mySeat = t.mySeat;
        // Table sounds follow seating: they play only while seated, and stop
        // the moment you leave or stand up. musicStop was never called on
        // leave before, so the lounge music played on forever once enabled.
        if (mySeat >= 0) { PLO_SND.ensure(); PLO_SND.ambientStart(); PLO_SND.musicStart(); }
        else { PLO_SND.ambientStop(); PLO_SND.musicStop(); }
        PLO_UI.apply();
        var boardLen = t.board.filter(function(c){ return !!c; }).length;
        var myHole = (mySeat >= 0 && t.seats[mySeat] && t.seats[mySeat].hole) ? t.seats[mySeat].hole.length : 0;
        var iWon = !!(t.lastResult && t.lastResult.winners && t.lastResult.winners.some(function(w){ return w.seat === mySeat; }));
        var samePrev = prev.tableId === t.tableId;
        // At showdown ONLY the cards that made a winning hand glow.
        var winCardSet = {};
        if (t.stage === 'showdown' && t.lastResult && t.lastResult.winners) {
          t.lastResult.winners.forEach(function(w){
            var hl = w.scoring || w.hand;
            if (hl) hl.forEach(function(c){ winCardSet[c.s + '-' + c.r] = true; });
          });
        }
        var revealedHand = {};
        if (t.stage === 'showdown' && t.lastResult && t.lastResult.revealed) {
          t.lastResult.revealed.forEach(function(r){ revealedHand[r.seat] = r.handEn || r.handFa; });
        }
        var freshShowdown = t.stage === 'showdown' && prev.stage !== 'showdown' && samePrev;

        // A different table (or first render): drop cached seat/board nodes.
        if (PKO._seatTableId !== t.tableId) {
          PKO._seatTableId = t.tableId; PKO._seatEls = {}; PKO._betEls = {};
          var _b = $("pokerBoard"), _w = $("ploSeats"), _bt = $("ploBets"), _fx = $("ploFx");
          if (_b) _b.innerHTML = ''; if (_w) _w.innerHTML = ''; if (_bt) _bt.innerHTML = ''; if (_fx) _fx.innerHTML = '';
        }
        // Sounds / flights / labels driven by what changed (needs the DOM geometry).
        pkFx(t, prev, mySeat);

        PKO.prev = { tableId: t.tableId, stage: t.stage, boardLen: boardLen, pot: t.pot, myHole: myHole, turn: t.turn,
          bets: t.seats.map(function(s){ return s.bet || 0; }), stacks: t.seats.map(function(s){ return s.stack || 0; }) };

        // Header + pot.
        $("hudTable").textContent = t.name || 'میز';
        $("pokerStakesLabel").textContent = 'Hold\'em · ' + t.stakes + ' · 6MAX';
        $("pokerPot").textContent = fmtUsd(t.pot);
        var pc = $("pokerPotChips"); pc.innerHTML = '';
        if (t.pot > 0) pc.appendChild(pkChipsEl(t.pot, 2));
        var potEl = document.querySelector('.plo-pot');
        if (potEl) potEl.classList.toggle('hot', samePrev && t.pot > prev.pot);

        // Board: 5 reused slots; a changed slot is rebuilt, flips up and slides in from the deck.
        var board = $("pokerBoard");
        for (var i = 0; i < 5; i++) {
          var bkey = t.board[i] ? (t.board[i].s + '-' + t.board[i].r) : 'empty';
          var existing = board.children[i];
          if (!existing || existing._bkey !== bkey) {
            var fresh;
            if (t.board[i]) {
              var isNew = samePrev && i >= prev.boardLen;
              fresh = pkCardEl(t.board[i], { down: isNew });
            } else {
              fresh = document.createElement('div'); fresh.className = 'pk-card empty';
            }
            fresh._bkey = bkey;
            if (existing) board.replaceChild(fresh, existing); else board.appendChild(fresh);
            if (t.board[i] && samePrev && i >= prev.boardLen) {
              var order = i - Math.max(prev.boardLen, 0), dly = 380 + order * 130;
              pkSlideFromDeck(fresh, dly - 380 > 0 ? dly - 380 : 0);
              pkFlipUp(fresh, dly + 220, 0);
            }
            existing = fresh;
          }
          var bWin = t.board[i] && winCardSet[t.board[i].s + '-' + t.board[i].r];
          var bDim = t.board[i] && t.stage === 'showdown' && !(t.lastResult && t.lastResult.byFold) && !bWin;
          existing.classList.toggle('win-card', !!bWin);
          if (bWin) existing.style.animationDelay = (i * 90) + 'ms'; // cascade: the winning hand ripples left to right
          existing.classList.toggle('dim', !!bDim);
        }
        while (board.children.length > 5) board.removeChild(board.lastChild);

        // Bet chips in front of each seat.
        var betWrap = $("ploBets");
        t.seats.forEach(function(seat){
          var d = pkDisp(seat.seat, mySeat), pos = PLO_BET_POS[d], el = PKO._betEls[seat.seat];
          if (seat.empty || !(seat.bet > 0)) { if (el && el.parentNode) { el.parentNode.removeChild(el); } delete PKO._betEls[seat.seat]; return; }
          if (!el) { el = document.createElement('div'); el.className = 'betspot'; PKO._betEls[seat.seat] = el; betWrap.appendChild(el); }
          el.style.left = pos.left; el.style.top = pos.top;
          if (el._amt !== seat.bet) {
            el._amt = seat.bet; el.innerHTML = '';
            el.appendChild(pkChipsEl(seat.bet, 3));
            var am = document.createElement('div'); am.className = 'amt'; am.textContent = fmtUsd(seat.bet); el.appendChild(am);
          }
        });

        // Seats around the oval; my seat is always at the bottom.
        var wrap = $("ploSeats");
        PKO._seatEls = PKO._seatEls || {};
        var winSeatSet = {};
        if (t.lastResult && t.lastResult.winners) t.lastResult.winners.forEach(function(w){ winSeatSet[w.seat] = true; });
        var resultKey = '';
        if (t.lastResult) {
          resultKey = 'stg' + t.stage + '|bf' + (t.lastResult.byFold ? 1 : 0) + '|w' +
            (t.lastResult.winners || []).map(function(w){
              var hl = w.scoring || w.hand || [];
              return w.seat + ':' + hl.map(function(c){ return c.s + '-' + c.r; }).join(',');
            }).join(';');
        }
        t.seats.forEach(function(seat){
          var disp = pkDisp(seat.seat, mySeat), pos = PLO_SEAT_POS[disp];
          var sig = pkSeatSig(seat, t, mySeat, winSeatSet, revealedHand, resultKey);
          var el = PKO._seatEls[seat.seat];
          if (!el) { el = document.createElement('div'); PKO._seatEls[seat.seat] = el; }
          el.className = 'oseat' + (seat.seat === mySeat ? ' me' : '') + (seat.folded ? ' folded' : '') + (seat.turn ? ' turn' : '') + (winSeatSet[seat.seat] ? ' winner' : '') + (t.stage === 'showdown' ? ' showdown' : '');
          el.style.left = pos.left; el.style.top = pos.top;
          el.style.zIndex = seat.seat === mySeat ? 5 : 3;
          if (el._sig !== sig) {
            el.innerHTML = '';
            if (seat.empty) {
              if (mySeat < 0) {
                var sit = document.createElement('button');
                sit.className = 'sit-btn'; sit.type = 'button'; sit.textContent = 'SIT';
                sit.addEventListener('click', function(ev){
                  if (ev) ev.stopPropagation();
                  PLO_SND.ensure(); PLO_SND.click();
                  PKO.pendingSeat = seat.seat;
                  pkShowBuyModal();
                  pkStatus('صندلی ' + faNum(seat.seat + 1) + ' را انتخاب کردی — حالا مبلغ ورود را بزن ($0.10 تا $2.00).');
                  toast('مبلغ ورود را انتخاب کن');
                });
                el.appendChild(sit);
              } else {
                var em = document.createElement('div'); em.className = 'vacant'; em.textContent = 'خالی'; el.appendChild(em);
              }
            } else {
              var isMe = seat.seat === mySeat;
              // --- cards ---
              var cards = document.createElement('div'); cards.className = 'ocards';
              if (seat.hole && seat.hole.length) {
                var freshHole = isMe && samePrev && myHole > prev.myHole;
                var flipOpp = !isMe && freshShowdown;
                var n = seat.hole.length;
                seat.hole.forEach(function(c, ci){
                  var hc = pkCardEl(c, { down: freshHole || flipOpp });
                  if (isMe) { var tilt = (ci - (n - 1) / 2) * 4; hc.style.transform = 'rotate(' + tilt + 'deg) translateY(' + (Math.abs(ci - (n - 1) / 2) * 1.5) + 'px)'; hc._tilt = hc.style.transform; }
                  if (winCardSet[c.s + '-' + c.r]) { hc.classList.add('win-card'); hc.style.animationDelay = (ci * 90) + 'ms'; } // cascade with the board
                  else if (t.stage === 'showdown' && !(t.lastResult && t.lastResult.byFold)) hc.classList.add('dim');
                  if (freshHole) { hc.classList.add('deal-in'); hc.style.animationDelay = (450 + ci * 70) + 'ms'; pkFlipUp(hc, 1000 + ci * 90, pkPan(disp)); }
                  else if (flipOpp) pkFlipUp(hc, 450 + ci * 90, pkPan(disp));
                  cards.appendChild(hc);
                });
              } else {
                for (var k = 0; k < (seat.holeCount || 0); k++) cards.appendChild(pkBackEl());
                if (!seat.holeCount) cards.style.minHeight = isMe ? '62px' : '34px';
              }
              el.appendChild(cards);
              if (isMe && seat.hole && seat.hole.length === 2 && !seat.folded && PLO_UI.cfg.hints) {
                var hint = document.createElement('div'); hint.className = 'hand-hint';
                hint.textContent = pkHandHint(seat.hole, t.board) || '';
                el.appendChild(hint);
              }
              // --- avatar + name plate ---
              var plate = document.createElement('div'); plate.className = 'oplate';
              var nm = isMe ? 'تو' : seat.name;
              var initial = (String(seat.name || '?').trim().charAt(0) || '?').toUpperCase();
              var avInner = seat.avatar
                ? '<img class="face-img" src="' + pkEsc(seat.avatar) + '" alt="">'
                : '<span class="init" style="background:hsl(' + pkHue(seat.name) + ',55%,38%)">' + pkEsc(initial) + '</span>';
              var timerHtml = seat.turn
                ? '<svg class="turn-timer" viewBox="0 0 58 58"><circle class="track" cx="29" cy="29" r="26" fill="none" stroke-width="4"/><circle class="turn-ring" cx="29" cy="29" r="26" fill="none" stroke-width="4" stroke-linecap="round" stroke-dasharray="163.36" stroke-dashoffset="0" transform="rotate(-90 29 29)"/></svg><span class="turn-secs">30</span>'
                : '';
              plate.innerHTML = '<div class="av">' + avInner + timerHtml + '<span class="on-dot ' + (seat.disconnected ? 'off' : 'on') + '"></span></div>' +
                '<div class="meta"><span class="nm">' + pkEsc(nm) + (seat.disconnected ? ' <span class="disc">· قطع</span>' : '') + '</span><span class="stack-val">' + fmtUsd(seat.stack) + '</span></div>';
              el.appendChild(plate);
              if (seat.lastAction && seat.inHand) {
                var la = seat.lastAction, actTxt = PLO_ACT_FA[la.type] || '', actCls = 'oact ' + (la.type === 'raise' ? 'bet' : la.type);
                if (la.amount && la.type !== 'fold' && la.type !== 'check') actTxt += ' ' + pkUsd(la.amount);
                if (actTxt) { var act = document.createElement('div'); act.className = actCls; act.textContent = actTxt; el.appendChild(act); }
              }
              // A winner's stack counts up from what it was.
              if (freshShowdown && prev.stacks) {
                var prevStack = prev.stacks[seat.seat] || 0;
                if (seat.stack > prevStack) {
                  var sv = plate.querySelector('.stack-val');
                  if (sv) { sv.classList.add('counting'); pkCountUp(sv, prevStack, seat.stack, 1800); (function(e2){ setTimeout(function(){ e2.classList.remove('counting'); }, 2000); })(sv); }
                }
              }
              if (t.stage === 'showdown' && revealedHand[seat.seat] && !isMe) {
                var sh = document.createElement('div'); sh.className = 'showdown-hand'; sh.textContent = revealedHand[seat.seat]; el.appendChild(sh);
              }
              if (seat.dealer) { var dd = document.createElement('span'); dd.className = 'dealer'; dd.textContent = 'D'; plate.appendChild(dd); }
              if (winSeatSet[seat.seat]) { var cr = document.createElement('span'); cr.className = 'crown'; cr.textContent = '👑'; plate.appendChild(cr); }
            }
            el._sig = sig;
          }
          if (el.parentNode !== wrap) wrap.appendChild(el);
        });

        // The status line still showed the join message even after sitting
        // down in a hand — refresh it once seated.
        var stEl = $("pokerStatus");
        if (stEl && mySeat >= 0 && /^وارد /.test(stEl.textContent || '')) {
          pkStatus('سر ' + pkEsc(t.name) + ' نشستی — موجودی میز ' + fmtUsd(t.seats[mySeat].stack) + '.');
        }

        // Buy-in modal / top-up / broke prompt.
        var buyBar = $("pokerBuyModal");
        if (buyBar) buyBar.classList.toggle('hidden', !((mySeat < 0 && PKO.pendingSeat >= 0) || PKO.topupOpen));
        var topupBtn = $("pokerTopupBtn"); if (topupBtn) topupBtn.classList.toggle('hidden', mySeat < 0);
        var mySeatObj = mySeat >= 0 ? t.seats[mySeat] : null;
        var brokeBar = $("pokerBroke");
        if (brokeBar) brokeBar.classList.toggle('hidden', !(mySeatObj && mySeatObj.broke));
        if (mySeatObj && mySeatObj.broke) pkStatus('موجودیت تموم شد! شارژ کن تا ادامه بدی، وگرنه از میز خارج می‌شی.');

        // Action bar.
        var showActions = !!(t.myAction && t.stage !== 'showdown');
        $("pokerActions").classList.toggle('hidden', !showActions);
        // Turn key: identifies THIS turn (hand + street + seat + bet +
        // pot + board). A new turn always changes at least one part — a
        // bet changes the pot/currentBet, a new street changes
        // stage/board, a new hand changes handNo — so the key, not a
        // wasMyTurn boolean, decides whether to scroll. The boolean
        // needed an intermediate not-my-turn render between two of my
        // turns, and the server can go from my turn back to my turn
        // without one (fast bot / coalesced states), so the second turn
        // never scrolled. The key has no such gap.
        var turnKey = showActions ? [(t.handNo || 0), t.stage, t.turn, t.currentBet, t.pot, (t.board || []).length].join(':') : null;
        var isNewTurn = showActions && turnKey !== PKO._turnScrollKey;
        var turnEnded = !showActions && PKO._turnScrollKey != null;
        if (isNewTurn) PKO._turnScrollKey = turnKey;
        if (turnEnded) PKO._turnScrollKey = null;
        var bottomBar = $("pokerBottomBar");
        if (bottomBar) bottomBar.classList.toggle('my-turn', showActions);
        if (!showActions) { $("pkRaiseWrap").classList.add('hidden'); $("pkQuick").classList.add('hidden'); $("pkOdds").classList.add('hidden'); }
        var seatedN = t.seats.filter(function(s){ return !s.empty; }).length;
        var countTxt = ' · ' + faNum(seatedN) + ' بازیکن سر میز';
        if (showActions) {
          // Fresh state: the action was answered — buttons live again.
          PKO._actionSent = false;
          var actBar = $("pokerActions"); if (actBar) actBar.classList.remove('sending');
          $("pkCall").disabled = false;
          var toCall = t.myAction.toCall, callAmt = Math.min(toCall, t.myAction.stack);
          $("pkCall").innerHTML = toCall > 0 ? 'کال<small>' + fmtUsd(callAmt) + '</small>' : 'چک';
          $("pkFold").disabled = toCall === 0;
          pkUpdateRaise(t);
          // Turn just started: bring the whole action bar into view so every
          // button (fold / call / raise, bet sizes, slider) is reachable
          // without manual scrolling. Only once per turn, so it never fights
          // the player if they scroll up to look at the table. 'nearest'
          // scrolls only when the bar is actually off-screen, and by the
          // minimum amount — the old 'end' yanked the viewport down on
          // every one of my turns even when the bar was already visible.
          // A new turn also cancels any pending scroll-back to the table
          // (scheduled when the previous turn ended) — otherwise that
          // scroll-back fires after this scroll and yanks the bar back
          // out of view on back-to-back turns.
          if (isNewTurn) {
            if (PKO._scrollToTableTimer) { clearTimeout(PKO._scrollToTableTimer); PKO._scrollToTableTimer = null; }
            if (PKO._scrollToBarTimer) clearTimeout(PKO._scrollToBarTimer);
            PKO._scrollToBarTimer = setTimeout(function(){
              PKO._scrollToBarTimer = null;
              var act = $("pokerActions");
              if (act && !act.classList.contains('hidden') && act.scrollIntoView) act.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }, 120);
          }
          // Pot odds: what share of the final pot you must put in to call.
          var odds = $("pkOdds");
          if (PLO_UI.cfg.hints) {
            odds.classList.remove('hidden');
            odds.innerHTML = '<span>پات <b>' + fmtUsd(t.pot) + '</b></span>' + (toCall > 0
              ? '<span>برای کال <b>' + fmtUsd(callAmt) + '</b></span><span class="need">شانس لازم <b>' + Math.round(callAmt / (t.pot + callAmt) * 100) + '٪</b></span>'
              : '<span>رایگان چک کن یا شرط ببند</span>');
          } else odds.classList.add('hidden');
          pkStatus('نوبت توست. ' + (toCall > 0 ? 'برای ماندن باید ' + fmtUsd(toCall) + ' کال کنی تا شرطت بشه ' + fmtUsd(t.currentBet) + '.' : 'می‌توانی چک کنی یا شرط ببندی.') + countTxt + '.');
        } else {
          // My turn just ended: glide back to the table (once, minimally)
          // instead of leaving the viewport stranded at the bottom bar
          // while the game goes on above it. This used to sit inside the
          // showActions branch, where turnEnded is always false, so it
          // never fired at all. A pending scroll-to-bar (from a turn
          // that started a moment ago) is cancelled first, so the two
          // scrolls never fight on back-to-back turns.
          if (turnEnded) {
            if (PKO._scrollToBarTimer) { clearTimeout(PKO._scrollToBarTimer); PKO._scrollToBarTimer = null; }
            if (PKO._scrollToTableTimer) clearTimeout(PKO._scrollToTableTimer);
            PKO._scrollToTableTimer = setTimeout(function(){
              PKO._scrollToTableTimer = null;
              var tbl = $("ploTable");
              if (tbl && tbl.scrollIntoView) tbl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }, 300);
          }
          if (t.stage !== 'idle') {
            pkStatus('مرحله: ' + (PLO_STAGE_FA[t.stage] || t.stage) +
              (t.turn >= 0 && t.seats[t.turn] && !t.seats[t.turn].empty ? ' · نوبت ' + (t.seats[t.turn].seat === mySeat ? 'تو' : pkEsc(t.seats[t.turn].name)) : '') + countTxt + '.');
          }
        }
        if (t.lastResult) {
          $("pokerResult").textContent = t.lastResult.text;
        } else if (t.stage === 'idle') {
          $("pokerResult").textContent = '';
          pkStatus(seatedN >= 2
            ? 'دست بعد چند ثانیه دیگر شروع می‌شود.' + countTxt + '.'
            : (seatedN === 1 ? '۱ بازیکن سر میز است — با نشستن ۱ نفر دیگر دست شروع می‌شود.' : 'میز خالی است — برای شروع بازی بنشین.'));
        }
        // Win celebration on a fresh showdown + the banner with the winning hand.
        var tbl = $("ploTable");
        if (tbl) {
          if (freshShowdown && t.lastResult && t.lastResult.winners && t.lastResult.winners.length) {
            pkWinCelebration(t.lastResult.winners);
            var ws = t.lastResult.winners;
            var bn = ws.length > 1 ? '🤝 تقسیم پات · ' + ws.map(function(w){ return w.name; }).join(' و ')
              : '👑 ' + (ws[0].seat === mySeat ? 'تو' : ws[0].name) + (ws[0].handFa && !t.lastResult.byFold ? ' · ' + ws[0].handFa : '') + ' · ' + pkUsd(ws[0].amount);
            pkBanner(bn);
            if (iWon) { tbl.classList.add('win'); pkConfetti(tbl); }
          } else if (t.stage !== 'showdown') {
            tbl.classList.remove('win'); pkBanner('');
          }
        }
        // Card collect at showdown end (server's collecting flag).
        pkCollect(t, mySeat);
      }

      /* ---------- bet slider + quick sizes ---------- */
      function pkQuickTo(t, q){
        var a = t.myAction, minTo = (a.minRaiseTo != null ? a.minRaiseTo : a.potRaiseTo), maxTo = (a.maxBet != null ? a.maxBet : a.potRaiseTo);
        if (q === 'min') return minTo;
        if (q === 'max') return maxTo;
        var v = Math.round(t.currentBet + parseFloat(q) * (a.potRaiseTo - t.currentBet));
        return Math.max(minTo, Math.min(maxTo, v));
      }
      function pkSetRaiseLabel(t, v){
        var a = t.myAction, maxTo = (a.maxBet != null ? a.maxBet : a.potRaiseTo), btn = $("pkRaiseBtn");
        btn.innerHTML = (v >= maxTo ? 'آل‌این' : (a.toCall > 0 ? 'ریز تا' : 'شرط')) + '<small>' + fmtUsd(v) + '</small>';
        btn.disabled = v <= t.currentBet;
        Array.prototype.forEach.call(document.querySelectorAll('#pkQuick button'), function(b){
          b.classList.toggle('sel', pkQuickTo(t, b.getAttribute('data-q')) === v);
        });
      }
      function pkUpdateRaise(t){
        var wrap = $("pkRaiseWrap"), range = $("pkRaiseRange"), btn = $("pkRaiseBtn"), quick = $("pkQuick");
        if (!wrap || !range || !btn) return;
        var a = t.myAction; if (!a) { wrap.classList.add('hidden'); quick.classList.add('hidden'); btn.disabled = true; btn.textContent = 'شرط'; return; }
        var minTo = (a.minRaiseTo != null ? a.minRaiseTo : a.potRaiseTo);
        var maxTo = (a.maxBet != null ? a.maxBet : a.potRaiseTo);
        if (!maxTo || maxTo <= t.currentBet) { wrap.classList.add('hidden'); quick.classList.add('hidden'); btn.disabled = true; btn.textContent = 'شرط'; return; }
        wrap.classList.remove('hidden'); quick.classList.remove('hidden');
        range.min = minTo; range.max = maxTo; range.step = 1;
        // A new decision point starts at the minimum raise, so a leftover
        // all-in from the last turn can never be bet by a stray tap.
        var key = t.tableId + ':' + t.turn + ':' + t.stage + ':' + t.currentBet + ':' + t.pot;
        var v = parseInt(range.value, 10);
        if (PKO._raiseKey !== key) { PKO._raiseKey = key; v = minTo; range.value = v; }
        else if (!v || v < minTo || v > maxTo) { v = minTo; range.value = v; }
        Array.prototype.forEach.call(document.querySelectorAll('#pkQuick button'), function(b){
          var q = b.getAttribute('data-q'), lbl = q === 'min' ? 'حداقل' : q === 'max' ? 'آل‌این' : q === '0.5' ? '½ پات' : q === '0.75' ? '¾ پات' : 'پات';
          b.innerHTML = lbl + '<small>' + fmtUsd(pkQuickTo(t, q)) + '</small>';
        });
        pkSetRaiseLabel(t, v);
      }

      function pkBuy(amount){
        if (!PKO.table) { toast('اول وارد یک میز شو'); return; }
        PLO_SND.ensure();
        var t = PKO.table;
        PKO.topupOpen = false;
        if (t.mySeat >= 0) {
          PLO_SND.chip(4);
          pkSend({ type: 'topup', tableId: t.tableId, amount: amount });
        } else {
          if (PKO.pendingSeat < 0) { toast('اول یک صندلی را انتخاب کن'); return; }
          var seat = PKO.pendingSeat;
          PLO_SND.sit();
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
      function pkExitToLobby(leaveSeat){
        PLO_SND.ensure(); PLO_SND.click(); PLO_SND.ambientStop(); PLO_SND.musicStop();
        if (PKO.table && (leaveSeat || PKO.table.mySeat >= 0)) pkSend({ type: 'leave', tableId: PKO.table.tableId });
        PKO.table = null; PKO.prev = null;
        PKO.pendingSeat = -1; PKO.topupOpen = false; PKO.autoSit = false;
        PKO.pendingJoin = null; PKO.pendingSit = null; PKO.pendingAction = null;
        var lm = $("pokerBuyModal"); if (lm) lm.classList.add('hidden');
        $("pokerTableWrap").classList.add('hidden');
        document.body.classList.remove('plo-full');
        $("pokerLobby").classList.remove('hidden');
        pkSend({ type: 'list_tables' });
      }
      $("pokerLeaveBtn").addEventListener('click', function(){ if (PKO.table) pkExitToLobby(true); });
      $("pokerBackLobbyBtn").addEventListener('click', function(){ pkExitToLobby(false); });
      $("pokerRefreshBtn").addEventListener('click', function(){ PLO_SND.ensure(); PLO_SND.click(); pkSend({ type: 'list_tables' }); });
      $("pokerQuickBtn").addEventListener('click', function(){
        var best = null;
        PKO.tables.forEach(function(t){ if (t.seats < t.maxSeats && (!best || t.seats > best.seats)) best = t; });
        if (!best) { toast('همه میزها پر هستند'); return; }
        pkJoinTable(best, true);
      });

      /* ---------- actions ---------- */
      // The tap must feel instant even though the round-trip goes through
      // the tunnel + VPN: disable the buttons and dim the bar the moment an
      // action is sent, so a second tap can never double-send. The next
      // table_state re-enables them (see pkRenderTable).
      function pkActionSent(){
        PKO._actionSent = true;
        var bar = $("pokerActions"); if (bar) bar.classList.add('sending');
        ['pkFold', 'pkCall', 'pkRaiseBtn'].forEach(function(id){ var b = $(id); if (b) b.disabled = true; });
      }
      // Optimistic action: the moment the player taps, the game reacts
      // locally — the action pill appears on my seat, my chips move into
      // the pot, a fold dims my seat at once, the action bar goes away —
      // instead of waiting for the server's next state (phone → VPN →
      // tunnel → server → bot think 1.5–3.5s), which made every tap feel
      // heavy and slow. The server stays authoritative: its next state
      // re-renders everything through the seat sig (stack / bet / folded /
      // lastAction are all in it), so a rejected action self-corrects
      // within one round trip. Only called when pkSend actually sent.
      function pkOptimisticAction(type, amount){
        var t = PKO.table; if (!t) return;
        var mySeat = t.mySeat; if (mySeat == null || mySeat < 0) return;
        var seat = t.seats[mySeat]; if (!seat) return;
        var el = PKO._seatEls && PKO._seatEls[mySeat]; if (!el) return;
        // 1. My action pill, right now.
        var old = el.querySelector('.oact'); if (old && old.parentNode) old.parentNode.removeChild(old);
        var actTxt = PLO_ACT_FA[type] || '';
        var actCls = 'oact ' + (type === 'raise' ? 'bet' : type);
        if (amount && type !== 'fold' && type !== 'check') actTxt += ' ' + pkUsd(amount);
        if (actTxt) { var act = document.createElement('div'); act.className = actCls; act.textContent = actTxt; el.appendChild(act); }
        // 1b. The floating notification + sound, right now too — not after
        // the server round-trip. The popup used to fire only in pkFx when
        // the turn moved (state B), which needs a full phone→VPN→tunnel→
        // server→phone round trip — so the player's own call/fold
        // notification arrived visibly late, after the tap, even though
        // the pill above was already instant. Fire it on tap; pkFx skips
        // the duplicate for my own action (PKO._optPop, 3 s window).
        // A call with nothing to call is a check on the server.
        var effType = (type === 'call' && !amount) ? 'check' : type;
        var popTxt = PLO_ACT_FA[effType] || '';
        if (amount && effType !== 'fold' && effType !== 'check') popTxt += ' ' + pkUsd(amount);
        if (popTxt) {
          pkPop(0, popTxt, effType === 'raise' ? 'bet' : effType);
          var S2 = PLO_SND, pan2 = pkPan(0), bb2 = pkBB(t), scale2 = (amount || 0) / bb2 / 6;
          if (effType === 'fold') S2.fold(pan2);
          else if (effType === 'check') S2.check(pan2);
          else if (effType === 'call') S2.call(pan2);
          else if (effType === 'bet') S2.bet(scale2, pan2);
          else if (effType === 'raise') S2.raise(scale2, pan2);
          else if (effType === 'allin') { S2.allin(pan2); S2.haptic('heavy'); }
          PKO._optPop = { type: effType, at: Date.now() };
        }
        // 2. Chips move now (call / raise): stack down, pot up, bet pill up.
        // (The bet pill is built exactly like the render loop below does.)
        if (type === 'call' || type === 'raise') {
          var moved = type === 'call' ? Math.min(t.myAction.toCall, seat.stack) : Math.max(0, amount - (seat.bet || 0));
          if (moved > 0) {
            seat.stack -= moved; seat.bet = (seat.bet || 0) + moved; t.pot += moved;
            var sv = el.querySelector('.stack-val'); if (sv) sv.textContent = fmtUsd(seat.stack);
            var potEl = $("pokerPot"); if (potEl) potEl.textContent = fmtUsd(t.pot);
            var betEl = PKO._betEls && PKO._betEls[mySeat];
            if (!betEl) {
              var d = pkDisp(mySeat, mySeat), pos = PLO_BET_POS[d];
              betEl = document.createElement('div'); betEl.className = 'betspot';
              betEl.style.left = pos.left; betEl.style.top = pos.top;
              PKO._betEls[mySeat] = betEl; $("ploBets").appendChild(betEl);
            }
            betEl._amt = seat.bet; betEl.innerHTML = '';
            betEl.appendChild(pkChipsEl(seat.bet, 3));
            var am = document.createElement('div'); am.className = 'amt'; am.textContent = fmtUsd(seat.bet); betEl.appendChild(am);
          }
        }
        // 3. Fold: my seat dims at once (same .folded look the server
        // state will give it), the hand hint clears.
        if (type === 'fold') {
          el.classList.add('folded');
          var hint = el.querySelector('.hand-hint'); if (hint) hint.textContent = '';
        }
        // 4. The action bar is done: hide it now (the next state rebuilds it).
        var bar = $("pokerActions"); if (bar) bar.classList.add('hidden');
        pkStatus('منتظر بقیه…');
      }
      function pkDoFold(){ if (PKO.table && PKO.table.myAction && !$("pkFold").disabled) { PLO_SND.ensure(); PLO_SND.haptic('light'); if (pkSend({ type: 'action', tableId: PKO.table.tableId, action: 'fold' })) pkOptimisticAction('fold', 0); pkActionSent(); } }
      function pkDoCall(){ if (PKO.table && PKO.table.myAction && !$("pkCall").disabled) { PLO_SND.ensure(); PLO_SND.haptic('light'); if (pkSend({ type: 'action', tableId: PKO.table.tableId, action: 'call' })) pkOptimisticAction('call', PKO.table.myAction.toCall); pkActionSent(); } }
      function pkDoRaise(){
        var t = PKO.table; if (!t || !t.myAction || $("pkRaiseBtn").disabled) return;
        var v = parseInt($("pkRaiseRange").value, 10);
        PLO_SND.ensure(); PLO_SND.haptic('medium');
        if (pkSend({ type: 'action', tableId: t.tableId, action: 'raise', amount: v })) pkOptimisticAction('raise', v);
        pkActionSent();
      }
      $("pkFold").addEventListener('click', pkDoFold);
      $("pkCall").addEventListener('click', pkDoCall);
      $("pkRaiseBtn").addEventListener('click', pkDoRaise);
      var pkRange = $("pkRaiseRange");
      function pkSetRange(v, quiet){
        var t = PKO.table; if (!t || !t.myAction) return;
        v = Math.max(parseInt(pkRange.min, 10), Math.min(parseInt(pkRange.max, 10), v));
        pkRange.value = v; pkSetRaiseLabel(t, v);
        if (!quiet) PLO_SND.sliderTick();
      }
      if (pkRange) pkRange.addEventListener('input', function(){ pkSetRange(parseInt(pkRange.value, 10) || 0); });
      $("pkMinus").addEventListener('click', function(){ PLO_SND.ensure(); pkSetRange((parseInt(pkRange.value, 10) || 0) - pkBB(PKO.table)); });
      $("pkPlus").addEventListener('click', function(){ PLO_SND.ensure(); pkSetRange((parseInt(pkRange.value, 10) || 0) + pkBB(PKO.table)); });
      Array.prototype.forEach.call(document.querySelectorAll('#pkQuick button'), function(b){
        b.addEventListener('click', function(){
          var t = PKO.table; if (!t || !t.myAction) return;
          PLO_SND.ensure(); PLO_SND.click(); PLO_SND.haptic('select');
          pkSetRange(pkQuickTo(t, b.getAttribute('data-q')), true);
        });
      });
      $("pkAllinBtn").addEventListener('click', function(){ var t = PKO.table; if (t && t.myAction) pkSetRange(pkQuickTo(t, 'max'), true); });
      // Desktop hotkeys.
      document.addEventListener('keydown', function(e){
        var t = PKO.table; if (!t || !t.myAction || t.stage === 'showdown' || e.ctrlKey || e.metaKey || e.altKey) return;
        var tag = (e.target && e.target.tagName) || ''; if (tag === 'INPUT' && e.target.type !== 'range') return; if (tag === 'TEXTAREA') return;
        var k = e.key.toLowerCase();
        if (k === 'f') { pkDoFold(); e.preventDefault(); }
        else if (k === 'c') { pkDoCall(); e.preventDefault(); }
        else if (k === 'r' || k === 'enter') { if (tag !== 'BUTTON') { pkDoRaise(); e.preventDefault(); } }
        else if (k === 'a') { pkSetRange(pkQuickTo(t, 'max'), true); e.preventDefault(); }
        else if (k === 'arrowup') { pkSetRange((parseInt(pkRange.value, 10) || 0) + pkBB(t)); e.preventDefault(); }
        else if (k === 'arrowdown') { pkSetRange((parseInt(pkRange.value, 10) || 0) - pkBB(t)); e.preventDefault(); }
      });

      /* ---------- sound + settings sheet ---------- */
      $("pokerSoundBtn").addEventListener('click', function(){ PLO_SND.toggle(); });
      pkSoundLabel();
      document.addEventListener('pointerdown', function(){ PLO_SND.ensure(); });
      // Pause audio when the app goes to the background (battery + courtesy).
      // Stopping the loops (not just suspending the context) is what makes
      // the sound actually stay off: a suspended context can be resumed by
      // any later unlock, but a stopped loop never restarts by itself.
      // The loops restart on return only while seated (see pkAudioResume).
      function pkAudioPause(){
        try { PLO_SND.ambientStop(true); PLO_SND.musicStop(); if (PLO_SND.ctx) PLO_SND.ctx.suspend(); } catch (e) {}
      }
      function pkAudioResume(){
        try {
          if (PLO_SND.ctx && !PLO_SND.muted) PLO_SND.ctx.resume();
          if (PKO.table && PKO.table.mySeat >= 0) { PLO_SND.ambientStart(); PLO_SND.musicStart(); }
        } catch (e) {}
      }
      document.addEventListener('visibilitychange', function(){
        if (document.hidden) pkAudioPause(); else pkAudioResume();
      });
      // Some Telegram clients destroy the WebView without a visibility change.
      window.addEventListener('pagehide', function(){ pkAudioPause(); });
      function pkSettingsOpen(){
        PLO_SND.ensure();
        var m = $("pokerSettings"); if (!m) return;
        $("setVol").value = Math.round(PLO_SND.cfg.vol * 100);
        function sw(id, on){ var e = $(id); e.classList.toggle('on', !!on); e.setAttribute('aria-checked', on ? 'true' : 'false'); }
        sw('setFx', PLO_SND.cfg.fx); sw('setAmb', PLO_SND.cfg.amb); sw('setMusic', PLO_SND.cfg.music); sw('setHaptic', PLO_SND.cfg.haptic);
        sw('setFour', PLO_UI.cfg.four); sw('setHints', PLO_UI.cfg.hints);
        Array.prototype.forEach.call(document.querySelectorAll('#setFelt button'), function(b){ b.classList.toggle('sel', b.getAttribute('data-v') === PLO_UI.cfg.felt); });
        Array.prototype.forEach.call(document.querySelectorAll('#setBack button'), function(b){ b.classList.toggle('sel', b.getAttribute('data-v') === PLO_UI.cfg.back); });
        m.classList.remove('hidden');
      }
      function pkBindSwitch(id, fn){
        var e = $(id);
        function flip(){ var on = !e.classList.contains('on'); e.classList.toggle('on', on); e.setAttribute('aria-checked', on ? 'true' : 'false'); PLO_SND.click(); fn(on); }
        e.addEventListener('click', flip);
        e.addEventListener('keydown', function(ev){ if (ev.key === ' ' || ev.key === 'Enter') { ev.preventDefault(); flip(); } });
      }
      pkBindSwitch('setFx', function(on){ PLO_SND.setCfg('fx', on); });
      pkBindSwitch('setAmb', function(on){ PLO_SND.setCfg('amb', on); if (!on) PLO_SND.ambientStop(); else if (PKO.table && PKO.table.mySeat >= 0) PLO_SND.ambientStart(); });
      pkBindSwitch('setMusic', function(on){ PLO_SND.setCfg('music', on); });
      pkBindSwitch('setHaptic', function(on){ PLO_SND.setCfg('haptic', on); PLO_SND.haptic('medium'); });
      pkBindSwitch('setFour', function(on){ PLO_UI.cfg.four = on; PLO_UI.save(); PLO_UI.apply(); });
      pkBindSwitch('setHints', function(on){ PLO_UI.cfg.hints = on; PLO_UI.save(); if (PKO.table) pkRenderTable(); });
      $("setVol").addEventListener('input', function(){ PLO_SND.cfg.vol = (parseInt(this.value, 10) || 0) / 100; PLO_SND.setCfg('mute', PLO_SND.cfg.vol === 0 ? true : false); PLO_SND.sliderTick(); });
      $("setVol").addEventListener('change', function(){ PLO_SND.click(); });
      function pkSwatch(id, key){
        Array.prototype.forEach.call(document.querySelectorAll('#' + id + ' button'), function(b){
          b.addEventListener('click', function(){
            PLO_UI.cfg[key] = b.getAttribute('data-v'); PLO_UI.save(); PLO_UI.apply(); PLO_SND.click();
            Array.prototype.forEach.call(document.querySelectorAll('#' + id + ' button'), function(o){ o.classList.toggle('sel', o === b); });
          });
        });
      }
      pkSwatch('setFelt', 'felt'); pkSwatch('setBack', 'back');
      Array.prototype.forEach.call(document.querySelectorAll('.set-test button'), function(b){
        b.addEventListener('click', function(){
          PLO_SND.ensure();
          var k = b.getAttribute('data-t');
          if (k === 'deal') PLO_SND.deal(3); else if (k === 'chip') PLO_SND.bet(2); else if (k === 'check') PLO_SND.check();
          else if (k === 'allin') PLO_SND.allin(); else if (k === 'turn') PLO_SND.myTurn(); else if (k === 'win') PLO_SND.win(true);
        });
      });
      $("pokerSettingsBtn").addEventListener('click', pkSettingsOpen);
      $("pokerLobbySettingsBtn").addEventListener('click', pkSettingsOpen);
      $("pokerSettingsClose").addEventListener('click', function(){ PLO_SND.click(); $("pokerSettings").classList.add('hidden'); });
      $("pokerSettings").addEventListener('click', function(e){ if (e.target === this) this.classList.add('hidden'); });
      PLO_UI.apply();
      // Connect as soon as the Mini App opens, not only when entering poker:
      // the admin button in Profile depends on the 'authed' message.
      pkConnect();
      // Keep the lobby fresh while it is on screen.
      setInterval(function(){
        var lobby = $("pokerLobby");
        if (lobby && !lobby.classList.contains('hidden') && document.getElementById('view-poker').classList.contains('on') && !document.hidden) pkSend({ type: 'list_tables' });
      }, 5000);

      // Build stamp: the server replaces __APP_VERSION__ with the git commit.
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
          } else {
            PLO_SND.ambientStop(); PLO_SND.musicStop();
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
