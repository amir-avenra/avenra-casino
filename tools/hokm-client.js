      "use strict";
      /* ================= HOKM — match of 7 hands, hand = first to 7 tricks ================= */
      var HK = {
        online: false, bet: 50, matchActive: false, phase: "idle", /* idle | trump | play | between | done */
        hands: [[],[],[],[]], trump: null, hakem: 0, leader: 0, turn: 0,
        trick: [],            /* [{p, card, slot}] */
        tricksUs: 0, tricksThem: 0,
        handNo: 0,            /* 1..7 */
        handsUs: 0, handsThem: 0, handResults: [],
        busy: false, deck: null, gen: 0,
        left: false, botForYou: false,   /* player left mid-match: a bot plays seat 0 to the end */
        aceDeck: null, aceTurn: 0, aceDealt: 0, aceWinner: -1,
        nextHakem: null, hakemHow: "random",   /* hakem rotation, decided at each hand's end */
        mem: null, lastTrick: null, fromRect: null, emoteAt: 0, timerId: null, timerPlayer: -1, timerDeadline: 0, timerToken: 0, timerDur: 15000, lastPlayAt: 0,
        heat: 0, heartT: null
      };
      var HK_NAMES = ["تو", "رامین", "آرش", "سامان"];
      function hkHakemTxt(p){ return p === 0 ? "تو حاکم این دست شدی" : HK_NAMES[p] + " حاکم این دست شد"; }
      var HK_FLY = { /* where each player's card flies in FROM, and its resting tilt —
                        cards land upright like on a real table, with a slight natural tilt */
        0: { dx: "0px",    dy: "170px",  rot: "-3deg" },
        1: { dx: "185px",  dy: "0px",    rot: "5deg"  },
        2: { dx: "0px",    dy: "-170px", rot: "3deg"  },
        3: { dx: "-185px", dy: "0px",    rot: "-5deg" }
      };
      var HK_COLLECT = { 0: ["0px","230px"], 1: ["230px","0px"], 2: ["0px","-230px"], 3: ["-230px","0px"] };

      /* ---------- cards: real pip layouts, court cards, indices (overrides the base renderers) ---------- */
      var HK_PIPS = {
        2:[[50,13],[50,87]], 3:[[50,13],[50,50],[50,87]],
        4:[[30,13],[70,13],[30,87],[70,87]], 5:[[30,13],[70,13],[50,50],[30,87],[70,87]],
        6:[[30,13],[70,13],[30,50],[70,50],[30,87],[70,87]],
        7:[[30,13],[70,13],[50,31],[30,50],[70,50],[30,87],[70,87]],
        8:[[30,13],[70,13],[50,31],[30,50],[70,50],[50,69],[30,87],[70,87]],
        9:[[30,11],[70,11],[30,37],[70,37],[50,50],[30,63],[70,63],[30,89],[70,89]],
        10:[[30,11],[70,11],[50,24],[30,37],[70,37],[30,63],[70,63],[50,76],[30,89],[70,89]]
      };
      var HK_COURT = { 11:"♞", 12:"♛", 13:"♚" };
      function cardEl(card, opts){
        opts = opts || {};
        var d = document.createElement(opts.button ? "button" : "div");
        d.className = "pcard" + ((card.s === "h" || card.s === "d") ? " red" : "") + (opts.small ? " small" : "");
        if (opts.button) d.type = "button";
        var rt = rankTxt(card.r), sym = SUIT_SYM[card.s];
        var idx = '<span class="idx-r">' + rt + '</span><span class="idx-s">' + sym + '</span>';
        var face = "";
        if (card.r === 14) face = '<span class="pip ace" style="left:50%;top:50%">' + sym + '</span>';
        else if (card.r >= 11) face = '<div class="court"><span class="cg">' + HK_COURT[card.r] + '</span><span class="cs">' + sym + '</span></div>';
        else (HK_PIPS[card.r] || []).forEach(function(q){
          face += '<span class="pip' + (q[1] > 50 ? " flip" : "") + '" style="left:' + q[0] + '%;top:' + q[1] + '%">' + sym + '</span>';
        });
        d.innerHTML = '<span class="tl">' + idx + '</span><div class="face">' + face + '</div><span class="big">' + sym + '</span><span class="br">' + idx + '</span>';
        return d;
      }
      function cardBackEl(tiny){
        var d = document.createElement("div");
        d.className = "pcard back" + (tiny ? " tiny" : " small");
        return d;
      }

      /* ---------- sound kit: delegates to the shared PLO_SND engine (synthesized, no files) ---------- */
      var SFX = (function(){
        var PAN = { 0: 0, 1: 0.55, 2: 0, 3: -0.55 };
        function snd(){ return (typeof PLO_SND !== "undefined") ? PLO_SND : null; }
        function call(fn){
          var s = snd(); if (!s || !s[fn]) return;
          try { s[fn].apply(s, Array.prototype.slice.call(arguments, 1)); } catch (e) {}
        }
        return {
          isMuted: function(){ var s = snd(); return !!(s && s.cfg && s.cfg.mute); },
          toggle: function(){
            var s = snd(); if (!s) return false;
            if (s.setCfg) s.setCfg("mute", !s.cfg.mute); else s.cfg.mute = !s.cfg.mute;
            if (!s.cfg.mute){ call("ensure"); call("hkPick"); }
            return !!s.cfg.mute;
          },
          unlock: function(){ call("ensure"); },
          room: function(on){ call(on ? "ambientStart" : "ambientStop"); },
          card: function(p, lvl){
            if (lvl == null || !HK_FX_ON) call("hkSlap", PAN[p] || 0, p === 0 ? 1.1 : 0.95);
            else call("hkCard", lvl, PAN[p] || 0, p === 0 ? 1.1 : 0.95);
          },
          ruffAt: function(p, over){ if (HK_FX_ON) call("hkRuffCrash", PAN[p] || 0, !!over); else call("hkRuff"); },
          claim: function(mine, lvl){ if (HK_FX_ON) call("hkClaim", !!mine, lvl || 2); else if (mine) call("hkTrickWin", false); else call("hkTrickLose"); },
          kot: function(mine){ call("hkKot", !!mine); },
          heart: function(l){ call("hkHeart", l); },
          clutch: function(l){ call("hkClutch", l); },
          sweep: function(p){ call("hkSweep", PAN[p] || 0); },
          deal: function(n){ call("hkDeal", n || 5, [0, 0.55, 0, -0.55]); },
          shuffle: function(){ call("shuffle"); },
          pick: function(){ call("hkPick"); },
          turn: function(){ call("myTurn"); },
          tick: function(sec){ call("tick", sec); },
          deny: function(){ call("hkDeny"); },
          trump: function(red){ call("hkTrump", !!red); },
          crown: function(){ call("hkCrown"); },
          ace: function(){ call("hkAce"); },
          ruff: function(){ call("hkRuff"); },
          emote: function(p){ call("hkEmote", PAN[p] || 0); },
          trickWin: function(){ call("hkTrickWin", false); },
          trickLose: function(){ call("hkTrickLose"); },
          handWin: function(kot){ call("hkHandWin", !!kot); },
          handLose: function(){ call("hkHandLose"); },
          matchWin: function(){ call("hkMatchWin"); },
          matchLose: function(){ call("hkMatchLose"); }
        };
      })();
      var HK_SND_ON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4z" fill="currentColor" stroke="none"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18 6a8.5 8.5 0 0 1 0 12"/></svg>';
      var HK_SND_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4z" fill="currentColor" stroke="none"/><path d="m16 9 6 6"/><path d="m22 9-6 6"/></svg>';
      (function(){
        var b = $("hkSndBtn");
        if (!b) return;
        b.innerHTML = SFX.isMuted() ? HK_SND_OFF : HK_SND_ON;
        b.addEventListener("click", function(){
          var m = SFX.toggle();
          b.innerHTML = m ? HK_SND_OFF : HK_SND_ON;
          b.classList.toggle("muted", m);
          toast(m ? "صدا قطع شد" : "صدا روشن شد");
        });
      })();
      function hkScrollToTable(){
        var rim = document.querySelector(".hk-rim");
        if (rim && rim.scrollIntoView) rim.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      /* ---------- EXCITEMENT ("juice"): how hard a card is thrown ----------
         A card laid on a table does not always sound the same. The card that
         is winning a trick is slammed; a trump that cuts a side suit is
         crashed down; a card that is merely discarded is slid in quietly.
         Pressure builds as a hand nears its end (one trick from winning →
         heartbeat, 6–6 → the final trick). Everything here is presentation
         only: no rule, score or bet depends on it, and the player can turn
         it off with the bolt button (his choice is remembered). */
      var HK_FX_ON = true;
      try { HK_FX_ON = localStorage.getItem("hkFx") !== "0"; } catch (e) {}
      var HK_RM = false;
      try { HK_RM = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches); } catch (e) {}
      /* flight time and the moment of impact (ms) for each throw strength */
      var HK_THROW = { 0: [540, 500], 1: [460, 430], 2: [400, 350], 3: [480, 380], 4: [560, 430] };
      var hkFxMap = {};          /* card id → { lvl, ruff, over, winning } while it flies in */
      function hkCardPower(p, card){
        var info = { lvl: 1, ruff: false, over: false, winning: false };
        if (!HK_FX_ON) return info;
        var tr = HK.trick, n = tr.length, T = HK.trump;
        var clutch = (HK.tricksUs === 6 || HK.tricksThem === 6);
        if (n <= 1){
          var master = hkIsMaster(card, HK.hands[p] || []);
          info.winning = true;
          info.lvl = card.s === T ? (master ? 3 : 2) : (master ? 2 : 1);
        } else {
          var led = tr[0].card.s, win = hkCurrentWinner();
          info.winning = (win === p);
          if (card.s === T && led !== T){
            info.ruff = true;
            if (info.winning){
              info.over = tr.slice(0, -1).some(function(t){ return t.card.s === T; });
              info.lvl = 4;
            } else info.lvl = 1;   /* an under-ruff: a trump that still lost */
          } else if (card.s === led){
            if (info.winning) info.lvl = (card.s === T || card.r === 14 || n === 4) ? 3 : 2;
            else info.lvl = 1;
          } else {
            info.lvl = 0;   /* a discard: slid in quietly */
          }
        }
        if (clutch && info.winning && info.lvl >= 1) info.lvl = Math.min(4, info.lvl + 1);
        return info;
      }
      function hkFxLayer(){
        var t = $("hkTable"); if (!t) return null;
        var l = $("hkFxLayer");
        if (!l){ l = document.createElement("div"); l.id = "hkFxLayer"; l.className = "hk-fx"; t.appendChild(l); }
        return l;
      }
      function hkShake(level){
        if (!HK_FX_ON || HK_RM || level < 1) return;
        var rim = document.querySelector(".hk-rim"); if (!rim) return;
        if (rim.classList.contains("shk1") || rim.classList.contains("shk2") || rim.classList.contains("shk3")){
          rim.classList.remove("shk1", "shk2", "shk3");
          void rim.offsetWidth;
        }
        rim.classList.add("shk" + Math.min(3, level));
        clearTimeout(rim._shk);
        rim._shk = setTimeout(function(){ rim.classList.remove("shk1", "shk2", "shk3"); }, 560);
      }
      function hkFlash(kind){
        var l = hkFxLayer(); if (!l || !HK_FX_ON || HK_RM) return;
        var f = document.createElement("div");
        f.className = "hk-flash " + kind;
        l.appendChild(f);
        setTimeout(function(){ if (f.parentNode) f.parentNode.removeChild(f); }, 760);
      }
      function hkCallout(text, kind){
        var l = hkFxLayer(); if (!l || !HK_FX_ON || HK.left) return;
        var old = l.querySelectorAll(".hk-call");
        for (var i = 0; i < old.length; i++) old[i].parentNode.removeChild(old[i]);
        var c = document.createElement("div");
        c.className = "hk-call k-" + kind;
        c.textContent = text;
        l.appendChild(c);
        setTimeout(function(){ if (c.parentNode) c.parentNode.removeChild(c); }, 1700);
      }
      /* ring + sparks centred on an element of the table */
      function hkBurst(el, level, hot){
        var l = hkFxLayer(); if (!l || !el || !HK_FX_ON || HK_RM || level < 2) return;
        var tb = $("hkTable").getBoundingClientRect(), r = el.getBoundingClientRect();
        var x = r.left - tb.left + r.width / 2, y = r.top - tb.top + r.height / 2;
        var ring = document.createElement("span");
        ring.className = "hk-shock" + (hot ? " hot" : "");
        ring.style.left = x + "px"; ring.style.top = y + "px";
        var big = level >= 4 ? 190 : level === 3 ? 150 : 100;
        ring.style.setProperty("--sz", big + "px");
        l.appendChild(ring);
        setTimeout(function(){ if (ring.parentNode) ring.parentNode.removeChild(ring); }, 620);
        if (level < 3 || !ring.animate) return;
        var nowMs = Date.now();
        if (nowMs - (hkBurst._last || 0) < 140) return;   /* coalesce overlapping bursts */
        hkBurst._last = nowMs;
        var n = level >= 4 ? 8 : 6, cols = hot ? ["#ff8a5c", "#ffd36b", "#fff2c2"] : ["#ffe08a", "#fff6d6", "#ffffff"];
        for (var i = 0; i < n; i++){
          var sp = document.createElement("span");
          sp.className = "hk-spark";
          sp.style.left = x + "px"; sp.style.top = y + "px";
          sp.style.background = cols[i % cols.length];
          l.appendChild(sp);
          var a = (Math.PI * 2 * i / n) + Math.random() * 0.5, d = (level >= 4 ? 52 : 36) + Math.random() * 34;
          var anim = sp.animate([
            { transform: "translate(-50%,-50%) scale(1)", opacity: 1 },
            { transform: "translate(" + (Math.cos(a) * d - 2) + "px," + (Math.sin(a) * d - 2) + "px) scale(.2)", opacity: 0 }
          ], { duration: 420 + Math.random() * 220, easing: "cubic-bezier(.1,.7,.3,1)" });
          (function(q, an){ an.onfinish = function(){ if (q.parentNode) q.parentNode.removeChild(q); }; })(sp, anim);
        }
      }
      /* everything that happens at the instant a thrown card hits the felt */
      function hkImpact(p, card, info){
        var slot = hkTrickSlots[card.id];
        if (info.ruff && info.winning) SFX.ruffAt(p, info.over);
        else SFX.card(p, info.lvl);
        if (!HK_FX_ON || HK.left) return;
        if (slot){
          hkBurst(slot, info.lvl, info.ruff);
          if (info.lvl >= 3 && !slot.classList.contains("slam")){
            slot.classList.add("slam");
            clearTimeout(slot._slam);
            slot._slam = setTimeout(function(){ slot.classList.remove("slam"); }, 720);
          }
        }
        hkShake(info.lvl >= 4 ? 3 : info.lvl === 3 ? 2 : info.lvl === 2 ? 1 : 0);
        if (info.ruff && info.winning){
          hkFlash("ruff");
          hkCallout(info.over ? "برش روی برش! 🔥" : "برش! ✂️", "ruff");
        }
      }
      /* the winner "claims" the trick: his card is hit down once more */
      function hkClaimFx(winner, clinch){
        var wc = HK.lastTrick && HK.lastTrick.cards ? HK.lastTrick.cards.filter(function(t){ return t.p === winner; })[0] : null;
        var mine = winner % 2 === 0;
        var heavy = clinch || (wc && (wc.card.s === HK.trump || wc.card.r === 14));
        var lvl = clinch ? 4 : (heavy ? 3 : 2);
        SFX.claim(mine, lvl);
        if (!HK_FX_ON) return;
        var slot = wc ? hkTrickSlots[wc.card.id] : null;
        if (slot){
          var cardEl0 = slot.firstChild;
          if (cardEl0 && cardEl0.animate && !HK_RM){
            cardEl0.animate([
              { transform: cardEl0.style.transform + " scale(1.34)", offset: 0 },
              { transform: cardEl0.style.transform + " scale(.95)", offset: 0.5 },
              { transform: cardEl0.style.transform + " scale(1)", offset: 1 }
            ], { duration: 320, easing: "cubic-bezier(.3,0,.2,1)" });
          }
          hkBurst(slot, lvl, false);
        }
        hkShake(lvl >= 4 ? 3 : lvl === 3 ? 2 : 1);
        if (clinch){ hkFlash(mine ? "win" : "lose"); hkCallout(mine ? "ضربهٔ نهایی! 💪" : "ضربهٔ نهایی حریف 😬", mine ? "win" : "lose"); }
      }
      /* ---------- mounting pressure near the end of a hand ---------- */
      function hkHeatLevel(){
        if (!HK.matchActive || HK.phase !== "play" || HK.left) return 0;
        if (HK.tricksUs === 6 && HK.tricksThem === 6) return 3;
        if (HK.tricksUs === 6 || HK.tricksThem === 6) return 2;
        return 0;
      }
      function hkHeatStop(){
        clearInterval(HK.heartT); HK.heartT = null; HK.heat = 0;
        var rim = document.querySelector(".hk-rim");
        if (rim) rim.classList.remove("heat2", "heat3");
      }
      function hkHeatSync(){
        if (HK.trick.length >= 4) return;   /* a finished trick is still on the table: wait until it is cleared */
        var lvl = hkHeatLevel();
        if (!HK_FX_ON) lvl = 0;
        if (lvl === (HK.heat || 0)) return;
        var prev = HK.heat || 0;
        HK.heat = lvl;
        var rim = document.querySelector(".hk-rim");
        if (rim){ rim.classList.toggle("heat2", lvl === 2); rim.classList.toggle("heat3", lvl === 3); }
        clearInterval(HK.heartT); HK.heartT = null;
        if (!lvl) return;
        if (lvl > prev){
          SFX.clutch(lvl);
          hkCallout(lvl === 3 ? "دست آخر! ۶ به ۶ 🔥" : (HK.tricksUs === 6 ? "یک دست تا بردن! 🔥" : "حریف یک دست مانده! ⚠️"), lvl === 3 ? "final" : "heat");
        }
        var g = HK.gen;
        HK.heartT = setInterval(function(){
          if (g !== HK.gen || HK.phase !== "play" || !HK.matchActive || HK.left){ hkHeatStop(); return; }
          SFX.heart(lvl);
        }, lvl === 3 ? 950 : 1250);
      }
      (function(){
        var b = $("hkFxBtn"); if (!b) return;
        function paint(){ b.classList.toggle("off", !HK_FX_ON); b.setAttribute("aria-pressed", HK_FX_ON ? "true" : "false"); }
        paint();
        b.addEventListener("click", function(){
          HK_FX_ON = !HK_FX_ON;
          try { localStorage.setItem("hkFx", HK_FX_ON ? "1" : "0"); } catch (e) {}
          paint();
          if (!HK_FX_ON) hkHeatStop();
          toast(HK_FX_ON ? "جلوه‌های هیجانی روشن شد" : "جلوه‌های هیجانی خاموش شد");
          if (HK_FX_ON) SFX.card(0, 3);
        });
      })();

      function hkStatus(html){ $("hkStatus").innerHTML = html; }
      /* the card-place sound must land WITH the card: it fires only when the
         card's flight animation ends and the card settles on the table —
         never at the moment the card is chosen or thrown */
      function hkCardLandSound(p, delayMs){
        var g = HK.gen;
        setTimeout(function(){ if (g === HK.gen) SFX.card(p); }, delayMs);
      }
      function hkDelay(fn, ms){
        var g = HK.gen;
        /* once the player has left, the bot finishes the match in the
           background with nobody watching — run it fast so the table frees up */
        if (HK.left) ms = Math.min(ms, 320);
        setTimeout(function(){
          if (g !== HK.gen) return;   /* stale timer left over from a previous hand/match */
          if (HK.matchActive || HK.phase === "done") fn();
        }, ms);
      }

      /* ---------- 15-second turn timer: whoever is to act (card play or the
         hakem's trump pick) gets 15s; on timeout a card is auto-played ---------- */
      var HK_TURN_MS = 15000;
      var HK_TRUMP_MS = 30000;   /* the human hakem gets a real window to choose trump */
      var HK_PACE_MS = 950;      /* minimum pause after each card lands before the next player acts */
      function hkStopTimer(){
        if (HK.timerId){ clearInterval(HK.timerId); HK.timerId = null; }
        HK.timerPlayer = -1; HK.timerToken++; HK._tickSec = -1;
        for (var q = 0; q < 4; q++){ var a = $("av" + q); if (a){ a.style.removeProperty("--p"); a.classList.remove("lowt"); } }
      }
      function hkStartTimer(p){
        hkStopTimer();
        if (!HK.matchActive) return;
        if (HK.phase !== "play" && HK.phase !== "trump") return;
        var dur = (HK.phase === "trump" && p === 0) ? HK_TRUMP_MS : HK_TURN_MS;
        HK.timerDur = dur;
        var token = ++HK.timerToken;
        HK.timerPlayer = p;
        HK.timerDeadline = Date.now() + dur;
        hkPaintTimer(dur, p);
        HK.timerId = setInterval(function(){
          if (HK.timerToken !== token) return;
          var left = HK.timerDeadline - Date.now();
          if (left <= 0){ hkStopTimer(); hkOnTimeout(p); return; }
          hkPaintTimer(left, p);
        }, 100);
      }
      function hkPaintTimer(left, p){
        /* the bar is gone — the countdown now lives only on the avatar ring
           of the player to act (a circular sweep around the profile), plus
           the last-seconds tick sound when it is my turn */
        var av = $("av" + p);
        if (av){
          av.style.setProperty("--p", Math.max(0, Math.min(100, left / (HK.timerDur || HK_TURN_MS) * 100)).toFixed(1));
          av.classList.toggle("lowt", left <= 2500);
        }
        if (p === 0 && !HK.botForYou && left <= 3000){
          var sc = Math.ceil(left / 1000);
          if (sc !== HK._tickSec){ HK._tickSec = sc; SFX.tick(sc); }
        }
      }
      function hkAutoCard(){
        var legal = HK.hands[0].filter(function(c){ return hkLegal(c); });
        if (!legal.length) return null;
        legal.sort(function(a, b){
          var at = a.s === HK.trump ? 1 : 0, bt = b.s === HK.trump ? 1 : 0;
          if (at !== bt) return at - bt;   /* shed non-trump first */
          return a.r - b.r;                /* and the lowest of them */
        });
        return legal[0];
      }
      function hkOnTimeout(p){
        if (!HK.matchActive) return;
        if (HK.phase === "trump"){
          if (HK.hakem === p) hkSetTrump(hkBotTrump(p));   /* auto-pick the hakem's strongest suit */
          return;
        }
        if (HK.phase !== "play" || HK.turn !== p || HK.busy) return;
        if (p === 0 && HK.botForYou){ hkAiTurn(); return; }
        if (p === 0){
          var card = hkAutoCard();
          if (!card) return;
          toast("وقتت تموم شد؛ یک کارت خودکار بازی شد");
          HK.hands[0].splice(HK.hands[0].indexOf(card), 1);
          hkPlayCard(0, card);
        } else {
          hkAiTurn();
        }
      }

      document.querySelectorAll("[data-hk-bet]").forEach(function(b){
        b.addEventListener("click", function(){
          if (HK.matchActive) return;
          document.querySelectorAll("[data-hk-bet]").forEach(function(x){ x.classList.remove("sel"); });
          b.classList.add("sel"); HK.bet = +b.getAttribute("data-hk-bet");
          /* the table card shows the chosen stake, like the poker lobby */
          var tb = $("hkTable1Bet");
          if (tb) tb.textContent = fmtUsd(HK.bet);
        });
      });

      function hkSetNum(el, txt){
        if (el.textContent === txt) return;
        var first = el.getAttribute("data-set") !== "1";
        el.textContent = txt; el.setAttribute("data-set", "1");
        if (!first){ el.classList.remove("bump"); void el.offsetWidth; el.classList.add("bump"); }
      }
      function hkPips(id, n){
        var box = $(id);
        if (!box.firstChild){ for (var i = 0; i < 7; i++) box.appendChild(document.createElement("i")); }
        for (var j = 0; j < 7; j++) box.children[j].classList.toggle("on", j < n);
      }
      /* the hand is laid out as a real fan: overlap fits the width, outer
         cards tilt and sink a little */
      function hkFan(){
        var mine = $("hkHand0"), els = Array.prototype.slice.call(mine.children), n = els.length;
        if (!n) return;
        var W = mine.clientWidth || 340, cw = 56;
        var step = n > 1 ? Math.min(40, (W - 44 - cw) / (n - 1)) : 0;
        mine.style.setProperty("--ov", (step - cw).toFixed(1) + "px");
        var dir = (getComputedStyle(mine).direction === "rtl") ? -1 : 1;
        var spread = Math.min(9, 0.7 * n);
        els.forEach(function(el, i){
          var t = n > 1 ? (i / (n - 1)) * 2 - 1 : 0;
          t *= dir;
          el.style.setProperty("--r", (t * spread).toFixed(2) + "deg");
          el.style.setProperty("--y", (t * t * 13).toFixed(1) + "px");
        });
      }
      /* new cards fly from the table centre (where the dealer's deck is) into the fan */
      function hkDealIn(els){
        var tb = $("hkTable").getBoundingClientRect();
        var cx = tb.left + tb.width / 2, cy = tb.top + tb.height / 2;
        els.forEach(function(el, i){
          if (!el.animate) return;
          var r = el.getBoundingClientRect();
          var dx = cx - (r.left + r.width / 2), dy = cy - (r.top + r.height / 2);
          var fin = "translateY(" + (el.style.getPropertyValue("--y") || "0px") + ") rotate(" + (el.style.getPropertyValue("--r") || "0deg") + ")";
          el.animate([
            { transform: "translate(" + dx + "px," + dy + "px) rotate(-25deg) scale(.5)", opacity: 0 },
            { opacity: 1, offset: 0.18 },
            { transform: fin }
          ], { duration: 520, delay: i * 70, easing: "cubic-bezier(.2,.8,.3,1)", fill: "backwards" });
        });
      }
      function hkRender(){
        /* opponent card backs — rebuilt only when a count actually changes,
           so the table never flickers between turns */
        for (var p = 1; p < 4; p++){
          var box = $("hkBacks" + p);
          var n = HK.hands[p].length;
          if (box.getAttribute("data-n") === String(n)) continue;
          box.setAttribute("data-n", String(n));
          box.innerHTML = "";
          var show = Math.min(n, 6);
          for (var i = 0; i < show; i++) box.appendChild(cardBackEl(true));
          if (n){
            var chip = document.createElement("span");
            chip.className = "cnt-chip"; chip.textContent = faNum(n);
            box.appendChild(chip);
          }
        }
        /* my hand — STABLE rendering: a card's element is created once when the
           card is dealt and removed once when it is played; between turns only
           its state classes change, so the hand never re-deals or refreshes */
        var mine = $("hkHand0");
        var myTurn = HK.phase === "play" && HK.turn === 0 && !HK.busy && !HK.botForYou;
        /* auto-scroll on my turn (like poker): the moment my turn starts,
           once, gently bring my hand into view — the table sits right above
           it, so the whole table AND all my cards are visible and I can
           choose with the full picture. One scroll per turn only; afterwards
           the page is free — the user can scroll anywhere, nothing re-scrolls
           or locks the view. */
        if (myTurn && !HK._wasMyTurn){
          HK._wasMyTurn = true;
          setTimeout(function(){
            if (!HK.matchActive || HK.left || HK.phase !== "play" || HK.turn !== 0) return;
            var hand = $("hkHand0");
            if (hand && hand.scrollIntoView) hand.scrollIntoView({ behavior: "smooth", block: "end" });
          }, 120);
        } else if (!myTurn){
          HK._wasMyTurn = false;
        }
        /* exit is offered at any moment while a match is running; once the
           player has left, the seat is the bot's and the button goes away */
        $("hkExitBtn").classList.toggle("hidden", !(HK.matchActive && !HK.left));
        $("hkMeLabel").textContent = HK.botForYou ? "تو (ربات جای تو بازی می‌کند)" : "تو";
        var inHand = {}, freshEls = [];
        HK.hands[0].forEach(function(card){ inHand[card.id] = true; });
        Array.prototype.slice.call(mine.children).forEach(function(el){
          if (!inHand[el.getAttribute("data-cid")]) el.parentNode.removeChild(el);
        });
        HK.hands[0].forEach(function(card, idx){
          var el = mine.querySelector('[data-cid="' + card.id + '"]');
          if (!el){
            el = cardEl(card, { button: true });
            el.setAttribute("data-cid", card.id);
            freshEls.push(el);
            el.addEventListener("click", function(){
              var i = HK.hands[0].indexOf(card);
              if (i >= 0) hkHumanPlay(i);
            });
          }
          if (mine.children[idx] !== el) mine.insertBefore(el, mine.children[idx] || null);
          el.disabled = !myTurn;
          el.classList.toggle("trumpc", !!(HK.trump && card.s === HK.trump && HK.phase !== "idle"));
          el.classList.toggle("playable", !!(myTurn && hkLegal(card)));
          el.classList.toggle("dim", !!(myTurn && !hkLegal(card)));
        });
        hkFan();
        if (freshEls.length) hkDealIn(freshEls);
        $("hkMyCount").textContent = HK.hands[0].length ? faNum(HK.hands[0].length) + " کارت" : "";
        $("hkHand0").classList.toggle("myturn", myTurn);
        /* avatars: turn ring + hakem badge — the badge exists ONLY on the one
           player who is this hand's hakem; every other seat's
           badge is emptied and hidden, never just covered up */
        for (p = 0; p < 4; p++){
          var isTurn = HK.phase === "play" && HK.turn === p;
          var whoT = $("av" + p).closest(".who");
          if (whoT){ whoT.classList.add(p % 2 === 0 ? "team-us" : "team-them"); }
          $("av" + p).classList.toggle("turn", isTurn);
          var whoEl = $("av" + p).closest(".who");
          if (whoEl) whoEl.classList.toggle("turn", isTurn);
          var badge = $("hakem" + p);
          /* the hakem is NOT decided yet while the ace draw is running
             (phase "ace") or while the next hand is still being shuffled
             (phase "shuffle"): HK.hakem still holds the initial 0 (the
             human) or the previous hand's hakem, so showing the badge then
             would crown the wrong player — e.g. Saman wins the draw but
             the badge sits on the human first. The badge appears only once
             hkNextHand2 has set HK.hakem for the hand being played. */
          var isHakem = HK.matchActive && HK.phase !== "done" && HK.phase !== "ace" && HK.phase !== "shuffle" && HK.hakem === p;
          badge.textContent = isHakem ? "حاکم" : "";
          badge.classList.toggle("hidden", !isHakem);
        }
        /* scoreboard */
        $("hkHandNo").textContent = HK.matchActive ? (HK.handNo > 7 ? faNum(HK.handNo) + " (اضافه)" : faNum(HK.handNo) + " از ۷") : "— از ۷";
        hkSetNum($("hkHandsUs"), String(HK.handsUs));
        hkSetNum($("hkHandsThem"), String(HK.handsThem));
        $("hkTricksUs").textContent = faNum(HK.tricksUs);
        $("hkTricksThem").textContent = faNum(HK.tricksThem);
        hkPips("hkPipsUs", HK.tricksUs); hkPips("hkPipsThem", HK.tricksThem);
        $("hkPot").textContent = !HK.matchActive ? "" : (HK.online ? (HK.bet > 0 ? "جایزهٔ هر برنده " + fmtUsd(HK.bet * 2) : "بازی دوستانه") : "پات " + fmtUsd(HK.bet * 2));
        var tl = $("hkTools"); if (tl) tl.classList.toggle("show", !!(HK.matchActive && !HK.left));
        var dots = $("hkDots").children;
        for (var d = 0; d < 7; d++){
          dots[d].className = "";
          if (HK.handResults[d] === "us") dots[d].className = "us";
          else if (HK.handResults[d] === "them") dots[d].className = "them";
          if (HK.matchActive && d === HK.handNo - 1 && HK.phase !== "done") dots[d].className += " now";
        }
        /* trump chip */
        var tc = $("hkTrumpChip");
        if (HK.trump){
          tc.classList.add("show");
          tc.innerHTML = "حکم: " + SUIT_FA[HK.trump] + ' <span class="ts ' + ((HK.trump === "h" || HK.trump === "d") ? "rs" : "") + '">' + SUIT_SYM[HK.trump] + "</span>";
        } else tc.classList.remove("show");
        var tb = $("hkTable");
        ["s", "h", "d", "c"].forEach(function(x){ tb.classList.toggle("suit-" + x, HK.trump === x && HK.phase !== "idle"); });
        var lc = $("hkLeadChip");
        if (lc){
          if (HK.trick.length && HK.phase === "play"){
            var ls = HK.trick[0].card.s;
            lc.classList.add("show");
            lc.innerHTML = "خال دست: <span class=\"" + ((ls === "h" || ls === "d") ? "rs" : "") + "\">" + SUIT_SYM[ls] + "</span>";
          } else lc.classList.remove("show");
        }
        hkHeatSync();
      }

      /* trick rendering is STABLE, like the hand: a slot is created once when
         its card lands and is never rebuilt while the trick is on the table —
         a later play only appends its own new slot, and the winner highlight
         just toggles a class. Cards already down never re-fly or flicker. */
      var hkTrickSlots = {};
      function hkSeatCenter(p){
        var box = p === 0 ? $("hkHand0") : $("hkBacks" + p);
        var r = box.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }
      function hkFlyCard(el, slot, p, rot, info){
        if (!el.animate) return;
        var lvl = info ? info.lvl : 1;
        var sr = slot.getBoundingClientRect();
        var to = { x: sr.left + sr.width / 2, y: sr.top + sr.height / 2 };
        var from = (p === 0 && HK.fromRect) ? { x: HK.fromRect.left + HK.fromRect.width / 2, y: HK.fromRect.top + HK.fromRect.height / 2 } : hkSeatCenter(p);
        HK.fromRect = null;
        var dx = from.x - to.x, dy = from.y - to.y;
        var spin = (p % 2 ? 1 : -1) * (14 + Math.random() * 10);
        var tm = HK_THROW[lvl] || HK_THROW[1], dur = tm[0], hit = tm[1] / tm[0];
        var T = function(x, y, r, sc){ return "translate(" + x + "px," + y + "px) rotate(" + r + ") scale(" + sc + ")"; };
        var frames;
        if (lvl <= 1 || HK_RM || !HK_FX_ON){
          /* the original flight (and a gentler, slower one for a discard) */
          frames = [
            { transform: T(dx, dy, spin + "deg", p === 0 ? 1.05 : 0.72), opacity: p === 0 ? 1 : 0.2, offset: 0 },
            { transform: T(dx * 0.35, dy * 0.35 - (lvl === 0 ? 8 : 22), (spin * 0.35) + "deg", lvl === 0 ? 1.04 : 1.14), opacity: 1, offset: 0.55 },
            { transform: T(0, 0, rot, 1), opacity: 1, offset: 1 }
          ];
          dur = HK_FX_ON ? dur : 460;
        } else if (lvl === 2){
          /* a firm throw: straight and quick, lands a touch large, then settles */
          frames = [
            { transform: T(dx, dy, spin + "deg", p === 0 ? 1.05 : 0.72), opacity: p === 0 ? 1 : 0.2, offset: 0, easing: "cubic-bezier(.2,.6,.4,1)" },
            { transform: T(dx * 0.3, dy * 0.3 - 12, (spin * 0.3) + "deg", 1.16), opacity: 1, offset: 0.5, easing: "cubic-bezier(.5,0,.9,.5)" },
            { transform: T(0, 0, rot, 1.12), opacity: 1, offset: hit },
            { transform: T(0, 0, rot, 1), opacity: 1, offset: 1 }
          ];
        } else {
          /* a hard throw / a slam: the card is raised high, then driven into the
             table; it lands oversized, squashes and settles */
          var rise = lvl >= 4 ? 84 : 62, big = lvl >= 4 ? 1.5 : 1.34, sq = lvl >= 4 ? 0.9 : 0.94;
          frames = [
            { transform: T(dx, dy, spin + "deg", p === 0 ? 1.05 : 0.72), opacity: p === 0 ? 1 : 0.2, offset: 0, easing: "cubic-bezier(.2,.7,.3,1)" },
            { transform: T(dx * 0.22, dy * 0.22 - rise, (spin * 0.15) + "deg", big), opacity: 1, offset: 0.4, easing: "cubic-bezier(.7,0,1,.45)" },
            { transform: T(0, 0, rot, lvl >= 4 ? 1.3 : 1.2), opacity: 1, offset: hit, easing: "cubic-bezier(.2,.7,.3,1)" },
            { transform: T(0, 0, rot, sq), opacity: 1, offset: hit + (1 - hit) * 0.5, easing: "ease-out" },
            { transform: T(0, 0, rot, 1), opacity: 1, offset: 1 }
          ];
        }
        el.animate(frames, { duration: dur, easing: "cubic-bezier(.25,.75,.3,1)" });
        /* a soft shadow ripple where the card lands */
        var ring = document.createElement("span");
        ring.style.cssText = "position:absolute;inset:-4px;border-radius:12px;border:2px solid rgba(255,255,255,.35);opacity:0;pointer-events:none";
        slot.appendChild(ring);
        var rs = Math.max(0.5, Math.min(0.92, hit));
        ring.animate([{ opacity: 0, transform: "scale(.9)", offset: 0 }, { opacity: 0, offset: rs - 0.02 }, { opacity: 0.6, transform: "scale(1)", offset: rs }, { opacity: 0, transform: "scale(1.35)", offset: 1 }], { duration: dur + 160 });
        setTimeout(function(){ if (ring.parentNode) ring.parentNode.removeChild(ring); }, dur + 240);
      }
      function hkRenderTrick(winner){
        var zone = $("hkTrick");
        if (!HK.trick.length){
          zone.innerHTML = "";
          zone.classList.remove("collect");
          hkTrickSlots = {};
          return;
        }
        zone.classList.remove("collect");
        HK.trick.forEach(function(t){
          var slot = hkTrickSlots[t.card.id];
          if (!slot){
            slot = document.createElement("div");
            slot.className = "tslot p" + t.p;
            var el = cardEl(t.card);
            var f = HK_FLY[t.p];
            el.style.transform = "rotate(" + f.rot + ")";
            slot.appendChild(el);
            hkTrickSlots[t.card.id] = slot;
            zone.appendChild(slot);
            var finfo = hkFxMap[t.card.id]; delete hkFxMap[t.card.id];
            hkFlyCard(el, slot, t.p, f.rot, finfo);
          }
          slot.classList.toggle("win", winner === t.p);
          slot.classList.toggle("lose", winner != null && winner !== t.p);
        });
      }
      function hkCollectTrick(winner){
        var zone = $("hkTrick");
        zone.style.setProperty("--cx", HK_COLLECT[winner][0]);
        zone.style.setProperty("--cy", HK_COLLECT[winner][1]);
        zone.classList.add("collect");
      }

      function hkLegal(card){
        if (!HK.trick.length) return true;
        var led = HK.trick[0].card.s;
        if (card.s === led) return true;
        return !HK.hands[0].some(function(c){ return c.s === led; });
      }

      /* ====================== table effects: deal, shuffle, trump, chat, confetti ====================== */
      function hkShuffleFx(done){
        var deck = $("hkDeck"); deck.innerHTML = "";
        SFX.shuffle();
        for (var i = 0; i < 14; i++){
          (function(i){
            var el = cardBackEl(false); el.classList.add("fly"); deck.appendChild(el);
            if (!el.animate) return;
            var side = (i % 2) ? 1 : -1, y = -i * 0.8;
            el.animate([
              { transform: "translate(" + side * 50 + "px," + y + "px) rotate(" + side * 7 + "deg)", offset: 0 },
              { transform: "translate(" + side * 50 + "px," + y + "px) rotate(" + side * 7 + "deg)", offset: 0.22 },
              { transform: "translate(" + side * 12 + "px," + (y - 7) + "px) rotate(" + side * 2 + "deg)", offset: 0.55 },
              { transform: "translate(0px," + y + "px) rotate(0deg)", offset: 0.78 },
              { transform: "translate(0px," + y + "px) rotate(0deg)", offset: 1 }
            ], { duration: 1250, delay: i * 18, fill: "both", easing: "ease-in-out" });
          })(i);
        }
        hkDelay(function(){ deck.innerHTML = ""; done(); }, 1450);
      }
      function hkDealFx(n){
        var deck = $("hkDeck"), tb = $("hkTable").getBoundingClientRect();
        var cx = tb.left + tb.width / 2, cy = tb.top + tb.height / 2, k = 0;
        for (var i = 0; i < n; i++) for (var p = 1; p < 4; p++){
          (function(p, k){
            var r = $("hkBacks" + p).getBoundingClientRect();
            var dx = r.left + r.width / 2 - cx, dy = r.top + r.height / 2 - cy;
            var el = cardBackEl(false); el.classList.add("fly"); deck.appendChild(el);
            if (!el.animate){ el.remove(); return; }
            var a = el.animate([
              { transform: "translate(0,0) rotate(0deg) scale(1)", opacity: 1, offset: 0 },
              { transform: "translate(" + dx + "px," + dy + "px) rotate(" + ((Math.random() - 0.5) * 50) + "deg) scale(.7)", opacity: 0.95, offset: 0.85 },
              { transform: "translate(" + dx + "px," + dy + "px) scale(.6)", opacity: 0, offset: 1 }
            ], { duration: 430, delay: k * 55, easing: "cubic-bezier(.3,.7,.3,1)", fill: "backwards" });
            a.onfinish = function(){ if (el.parentNode) el.parentNode.removeChild(el); };
          })(p, k++);
        }
      }
      function hkCrownFx(p){
        SFX.crown();
        var b = $("hakem" + p);
        if (b && b.animate) b.animate([{ transform: "scale(1)" }, { transform: "scale(1.6)", offset: 0.3 }, { transform: "scale(1)" }], { duration: 900, delay: 300 });
        hkToast(p === 0 ? "us" : "them", "👑 " + hkHakemTxt(p));
      }
      function hkTrumpReveal(s){
        var fx = $("hkTrumpFx"), suit = $("hkTrumpFxSuit"), red = (s === "h" || s === "d");
        suit.textContent = SUIT_SYM[s]; suit.className = "tf-suit " + (red ? "red" : "blk");
        $("hkTrumpFxTxt").textContent = "حکم: " + SUIT_FA[s];
        fx.classList.remove("show"); void fx.offsetWidth; fx.classList.add("show");
        SFX.trump(red);
        clearTimeout(HK._trumpTo);
        HK._trumpTo = setTimeout(function(){ fx.classList.remove("show"); }, 1700);
      }
      function hkSay(p, text, ms){
        var b = $("hkBub" + p); if (!b || HK.left) return;
        b.textContent = text; b.classList.add("show");
        SFX.emote(p);
        clearTimeout(b._t);
        b._t = setTimeout(function(){ b.classList.remove("show"); }, ms || 1900);
      }
      function hkToast(kind, text){
        var t = $("hkToast"); if (!t) return;
        if (HK.phase === "done" || $("hkBanner").classList.contains("show")) return;
        t.textContent = text; t.className = "hk-toast " + kind;
        void t.offsetWidth; t.classList.add("show");
      }
      /* the bots have a little personality: a quip now and then, never spammy */
      function hkReactTrick(winner){
        if (HK.left || Math.random() > 0.3) return;
        var win = HK.lastTrick && HK.lastTrick.cards ? HK.lastTrick.cards.filter(function(t){ return t.p === winner; })[0] : null;
        if (winner === 0){
          var o = Math.random() < 0.5 ? 1 : 3;
          hkSay(o, ["آخ 😅", "نه بابا!", "خوب بود 👀"][Math.floor(Math.random() * 3)]);
        } else if (winner === 2){
          hkSay(2, ["بزن بریم 💪", "خوب بود 👌", "دمت گرم 🤝"][Math.floor(Math.random() * 3)]);
        } else {
          hkSay(winner, ["ایول 😏", "مال من!", "یه دست دیگه 😎"][Math.floor(Math.random() * 3)]);
        }
      }
      function hkConfetti(ms){
        var cv = $("hkConfetti"); if (!cv) return;
        var r = cv.getBoundingClientRect(), dpr = Math.min(2, window.devicePixelRatio || 1);
        cv.width = r.width * dpr; cv.height = r.height * dpr;
        var ctx = cv.getContext("2d"), cols = ["#f0c85a", "#2fd37a", "#4da3ff", "#ff6b63", "#ffffff", "#f472b6"], ps = [];
        for (var i = 0; i < 90; i++) ps.push({ x: Math.random() * r.width, y: -20 - Math.random() * 160, vx: (Math.random() - 0.5) * 120, vy: 90 + Math.random() * 160, w: 5 + Math.random() * 5, h: 3 + Math.random() * 4, a: Math.random() * 6, va: (Math.random() - 0.5) * 12, c: cols[i % cols.length] });
        var t0 = performance.now(), last = t0, g = HK.gen;
        (function frame(now){
          var dt = Math.min(0.05, (now - last) / 1000); last = now;
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, r.width, r.height);
          var fade = Math.max(0, Math.min(1, (t0 + ms - now) / 600));
          ps.forEach(function(q){ q.x += q.vx * dt; q.y += q.vy * dt; q.a += q.va * dt; ctx.save(); ctx.globalAlpha = fade; ctx.translate(q.x, q.y); ctx.rotate(q.a); ctx.fillStyle = q.c; ctx.fillRect(-q.w / 2, -q.h / 2, q.w, q.h); ctx.restore(); });
          if (now - t0 < ms) requestAnimationFrame(frame); else ctx.clearRect(0, 0, r.width, r.height);
        })(t0);
      }
      /* "last trick" popover */
      $("hkLastBtn").addEventListener("click", function(){
        var box = $("hkLast");
        if (box.classList.contains("show")){ box.classList.remove("show"); return; }
        if (!HK.lastTrick){ toast("هنوز دستی بازی نشده"); return; }
        box.innerHTML = '<div class="lt">دست قبل — برنده: ' + HK_NAMES[HK.lastTrick.winner] + "</div>";
        HK.lastTrick.cards.forEach(function(t){
          var c = document.createElement("div"); c.className = "lc" + (t.p === HK.lastTrick.winner ? " w" : "");
          c.appendChild(cardEl(t.card)); var n = document.createElement("span"); n.textContent = HK_NAMES[t.p]; c.appendChild(n);
          box.appendChild(c);
        });
        box.classList.add("show");
        clearTimeout(HK._lastTo);
        HK._lastTo = setTimeout(function(){ box.classList.remove("show"); }, 4500);
      });
      $("hkLast").addEventListener("click", function(){ $("hkLast").classList.remove("show"); });
      /* quick emotes: partner and opponents may answer */
      $("hkEmotes").addEventListener("click", function(e){
        var b = e.target.closest("button[data-em]");
        if (!b || !HK.matchActive || HK.left) return;
        if (Date.now() - HK.emoteAt < 2500) return;
        HK.emoteAt = Date.now();
        if (HK.online){ var ek = HKO_EM[b.getAttribute("data-em")]; if (ek) hkoSend({ type: "hokm_emote", key: ek }); return; }
        hkSay(0, b.getAttribute("data-em"), 2000);
        var em = b.getAttribute("data-em");
        setTimeout(function(){
          if (!HK.matchActive || HK.left) return;
          if (Math.random() < 0.55){
            var who = Math.random() < 0.5 ? 2 : (Math.random() < 0.5 ? 1 : 3);
            var rp = who === 2 ? ["🤝", "😄 ممنون", "👍"] : ["😏", "😅", "👀", "حالا ببینیم"];
            hkSay(who, rp[Math.floor(Math.random() * rp.length)], 1800);
          }
        }, 700 + Math.random() * 700);
      });

      /* lobby vs game area: the lobby (two tables + bet picker) shows
         whenever no match is running; the game area shows only during a
         match. The lobby is the poker-style entry Amir asked for: pick a
         table, sit down, the match starts. */
      function hkSetLobbyStartDisabled(dis){
        document.querySelectorAll(".hk-sit-btn").forEach(function(b){ b.disabled = dis; });
        var q = $("hkQuickJoin");
        if (q) q.disabled = dis;
      }
      function hkShowLobby(){
        var lb = $("hkLobby"), gm = $("hkGame");
        if (lb) lb.classList.remove("hidden");
        if (gm) gm.classList.add("hidden");
        /* the hero card shows the live balance and the chosen stake */
        var bal = $("hkLobbyBalance");
        if (bal) bal.textContent = "موجودی " + fmtUsd(balance);
        var tb = $("hkTable1Bet");
        if (tb) tb.textContent = fmtUsd(HK.bet);
        hkPaintLobbySeats();
      }
      /* lobby seat dots, like the poker lobby: a filled dot is a taken
         seat, a hollow dot is an empty one. Table 1 always has its 3 bots;
         the 4th dot is you (filled while a match runs). Table 2 is empty
         until real players arrive. Repainted whenever the lobby shows, so
         any change in who is seated shows up at once. */
      function hkPaintLobbySeats(){
        var seated1 = HK.matchActive ? 4 : 3;   /* you + 3 bots while a match runs */
        var seated2 = (typeof hkoWaiting === "function") ? hkoWaiting() : 0;   /* table 2: real players waiting in the queue */
        [ [$("hkMiniTable1"), seated1, "hkTable1Seats"], [$("hkMiniTable2"), seated2, "hkTable2Seats"] ].forEach(function(row){
          var box = row[0]; if (!box) return;
          var dots = box.querySelectorAll("i");
          for (var i = 0; i < dots.length; i++) dots[i].classList.toggle("on", i < row[1]);
          var s = $(row[2]);
          if (s) s.textContent = faNum(row[1]) + " از ۴ نفر";
        });
      }
      function hkHideLobby(){
        var lb = $("hkLobby"), gm = $("hkGame");
        if (lb) lb.classList.add("hidden");
        if (gm) gm.classList.remove("hidden");
      }

      /* ambient card-room sound only while the hokm table is on screen */
      (function(){
        var _sv = showView;
        showView = function(name){
          _sv(name);
          if (name === "hokm"){ HK._inView = true; SFX.room(true); if (!HK.matchActive) hkShowLobby(); }
          else if (HK._inView){ HK._inView = false; SFX.room(false); }
        };
      })();

      /* ---------- match flow ---------- */
      function hkStartMatch(){
        if (HK.matchActive) return;
        SFX.unlock();   /* browsers only allow audio after a user gesture */
        if (HKO.queued || HKO.room){ toast("اول از صف یا اتاق آنلاین بیا بیرون"); return; }
        hkoResetLabels();
        if (balance < HK.bet){ toast("موجودی کافی نیست؛ شرط کوچکتری انتخاب کن"); return; }
        changeBalance(-HK.bet, "شرط مسابقه حکم");
        HK.matchActive = true;
        HK.left = false; HK.botForYou = false;
        HK.handNo = 0; HK.handsUs = 0; HK.handsThem = 0; HK.handResults = [];
        HK.nextHakem = null; HK.hakemHow = "ace";
        hkSetLobbyStartDisabled(true);
        document.querySelectorAll("[data-hk-bet]").forEach(function(x){ x.disabled = true; });
        $("hkBanner").classList.remove("show");
        hkHideLobby();
        hkRender();
        hkStatus("هر ۴ بازیکن حاضرند. اول حاکمِ دست اول مشخص می‌شود: از یک بازیکنِ شانسی شروع می‌کنیم و جلوی هر بازیکن یکی از ۵۲ کارت را می‌گذاریم تا به <b>اولین آس</b> برسیم؛ هرکس اولین آس را بگیرد حاکم است. این پخش کارت فقط برای دست اول است — از دست دوم به بعد حاکم طبق قانون چرخش ادامه پیدا می‌کند.");
        hkStartAceRace();
      }
      /* each lobby table's sit button starts the very same match */
      document.querySelectorAll(".hk-sit-btn").forEach(function(b){
        b.addEventListener("click", hkStartMatch);
      });
      /* bottom lobby actions, like the poker lobby: quick join sits at
         table 1, refresh re-renders the lobby numbers, settings toggles
         the sound, the rules link opens the rules modal */
      $("hkQuickJoin").addEventListener("click", hkStartMatch);
      $("hkRefreshList").addEventListener("click", function(){
        hkShowLobby();
        toast("لیست تازه شد");
      });
      $("hkLobbySettings").addEventListener("click", function(){
        var m = SFX.toggle();
        toast(m ? "صدا قطع شد" : "صدا روشن شد");
      });
      $("hkRulesLink").addEventListener("click", function(){
        $("hkRulesModal").classList.add("show");
      });
      $("hkRulesClose").addEventListener("click", function(){
        $("hkRulesModal").classList.remove("show");
      });

      /* ---------- hakem draw: at the very start of a match ONLY (hand 1),
         cards are dealt face-up one at a time in front of each player,
         starting from a random player, until the first Ace of the 52-card
         deck appears — whoever receives that first Ace is the hakem of
         hand 1. From hand 2 on, the rotation rule takes over (hakem's
         team wins the hand → he stays; loses → hakem passes to his right). ---------- */
      function hkStartAceRace(){
        hkStopTimer();
        HK.gen++;
        HK.phase = "ace"; HK.busy = true;
        HK.aceDeck = newDeck();
        HK.aceTurn = Math.floor(Math.random() * 4);   /* random starting player */
        HK.aceDealt = 0; HK.aceWinner = -1;
        for (var p = 0; p < 4; p++){
          var pile = $("acePile" + p);
          pile.querySelectorAll(".pcard").forEach(function(el){ el.remove(); });
        }
        $("hkAceCenter").classList.remove("show");
        $("hkAceCenter").innerHTML = "";
        $("hkAceSub").textContent = "شروع پخش از «" + HK_NAMES[HK.aceTurn] + "» — کارت‌ها یکی‌یکی جلوی بازیکن‌ها گذاشته می‌شود؛ اولین آس، حاکم را مشخص می‌کند.";
        $("hkAceRace").classList.add("show");
        hkRenderTrick(null);
        hkRender();
        hkScrollToTable();
        /* calm opening: the ceremony title sits for a moment before the
           first card is placed, so the draw never starts in a rush */
        hkDelay(hkAceDealStep, 1600);
      }
      function hkAceDealStep(){
        if (HK.phase !== "ace" || !HK.aceDeck || !HK.aceDeck.length) return;
        var p = HK.aceTurn;
        var card = HK.aceDeck.pop();
        HK.aceDealt++;
        var el = cardEl(card);
        el.classList.add("tiny");
        $("acePile" + p).appendChild(el);
        hkCardLandSound(p, 480);   /* aceIn runs .55s — sound fires as the card settles, not as it is dealt */
        $("hkAceSub").textContent = "کارت " + faNum(HK.aceDealt) + " از ۵۲ به «" + HK_NAMES[p] + "» رسید: " + rankTxt(card.r) + " " + SUIT_SYM[card.s] + " — هنوز آسی نیامده، پخش ادامه دارد…";
        if (card.r === 14){
          /* first Ace — dealing stops right here */
          HK.aceWinner = p;
          el.classList.add("ace-hit");
          HK.nextHakem = p; HK.hakemHow = "ace";
          SFX.ace();
          var center = $("hkAceCenter");
          center.innerHTML = "اولین آس آمد! <b>" + hkHakemTxt(p) + "</b> ♠";
          center.classList.add("show");
          hkStatus("پخش کارت متوقف شد — کارت " + faNum(HK.aceDealt) + "ام، <b>اولین آس</b> بازی بود و به <b>" + HK_NAMES[p] + "</b> رسید؛ پس <b>" + hkHakemTxt(p) + "</b>. حالا دست اول شروع می‌شود.");
          /* the Ace moment breathes: the winner stays highlighted and the
             announcement stays up for a few calm seconds before hand 1
             is dealt — no rush into the game */
          hkDelay(function(){
            $("hkAceRace").classList.remove("show");
            HK.busy = false;
            hkNextHand();
          }, 5000);
          return;
        }
        HK.aceTurn = (p + 1) % 4;
        /* one card at a time, in turn, at a calm steady pace — each card
           lands, settles and is read before the next player's card comes */
        hkDelay(hkAceDealStep, 1250);
      }

      function hkNextHand(){
        hkStopTimer();
        HK.gen++;
        HK.phase = "shuffle"; HK.busy = true;
        $("hkBanner").classList.remove("show");
        hkRenderTrick(null);
        hkStatus("دست " + faNum(HK.handNo + 1) + " — کارت‌ها دارد بُر می‌خورد…");
        hkShuffleFx(function(){ hkNextHand2(); });
      }
      function hkNextHand2(){
        hkStopTimer();
        HK.gen++;   /* invalidate every pending timer left over from the previous hand */
        HK.handNo++;
        HK.tricksUs = 0; HK.tricksThem = 0; HK.trick = [];
        HK.trump = null; HK.phase = "trump"; HK.busy = true;
        /* hakem rule: hand 1 comes from the ace draw (nextHakem set there;
           the random fallback below only fires if a hand ever starts with
           no draw result). After that the hakem KEEPS the seat while his
           team wins hands, and when his team loses a hand the hakem passes
           to the player on his right — (hakem+1)%4.
           Direction verified against the seat layout: seats are 0 bottom,
           1 right, 2 top, 3 left, and every player faces the table centre,
           so each player's physical right-hand neighbour is exactly the
           next index — bottom's right is the right seat, the right seat's
           right is the top, the top's right is the left seat, the left
           seat's right is the bottom. That is also the counterclockwise
           order the cards are played in (turn = (p+1)%4 everywhere:
           ace draw, card play, and this rotation all agree). */
        if (HK.nextHakem === null) HK.hakem = Math.floor(Math.random() * 4);
        else HK.hakem = HK.nextHakem;
        HK.leader = HK.hakem; HK.turn = HK.hakem;
        /* clean slate: no leftover banner, trump panel or table cards */
        $("hkBanner").classList.remove("show");
        $("hkTrumpPick").classList.remove("show");
        HK.deck = newDeck();
        HK.hands = [[],[],[],[]];
        /* deal phase 1: exactly 5 cards each — the hakem picks trump from these 5 */
        for (var i = 0; i < 5; i++) for (var p = 0; p < 4; p++) HK.hands[p].push(HK.deck.pop());
        sortHand(HK.hands[0], null);
        hkMemReset();
        hkRenderTrick(null);
        hkRender();
        SFX.deal(20);
        hkDealFx(5);
        hkCrownFx(HK.hakem);
        hkScrollToTable();
        hkStartTimer(HK.hakem);
        var howTxt = HK.hakemHow === "moved" ? "تیم حاکم دست قبل را باخت، پس حاکمی پادساعتگرد به نفر سمت راستش رسید"
          : HK.hakemHow === "stayed" ? "تیم حاکم دست قبل را برد، پس حاکم سر جایش ماند"
          : "در پخش کارتِ ابتدای مسابقه اولین آس را گرفت و حاکم شد";
        if (HK.hakem === 0 && !HK.botForYou){
          hkStatus("دست " + faNum(HK.handNo) + " از ۷ — <b>تو حاکم این دست شدی</b> (" + howTxt + "). این ۵ کارت اول توست؛ از روی همین‌ها خال حکم را انتخاب کن، بعد بقیه کارت‌ها پخش می‌شود.");
          hkShowTrumpPick();
        } else {
          hkStatus("دست " + faNum(HK.handNo) + " از ۷ — <b>" + hkHakemTxt(HK.hakem) + "</b> (" + howTxt + "). ۵ کارت اولش را گرفته و دارد از روی آن‌ها خال حکم را انتخاب می‌کند…");
          hkDelay(function(){
            if (HK.phase === "trump") hkSetTrump(hkBotTrump(HK.hakem));
          }, 2800 + Math.random() * 900);
        }
      }

      /* hakem's choice from his first 5 cards: length, honours and sure winners */
      function hkBotTrump(p){
        var best = "s", bestScore = -1;
        var honor = { 14: 6, 13: 4, 12: 2.5, 11: 1.5, 10: 0.8 };
        SUITS.forEach(function(s){
          var cards = HK.hands[p].filter(function(c){ return c.s === s; });
          var score = cards.length * 4.5 + cards.reduce(function(a, c){ return a + (honor[c.r] || 0.15); }, 0);
          if (cards.length >= 3) score += 2;
          if (cards.some(function(c){ return c.r === 14; }) && cards.length >= 2) score += 2;
          score += Math.random() * 0.6;
          if (score > bestScore){ bestScore = score; best = s; }
        });
        return best;
      }

      function hkShowTrumpPick(){
        /* only ever called when the user (player 0) is this hand's hakem */
        $("hkTrumpPickTitle").textContent = "تو حاکم این دست شدی — خال حکم را انتخاب کن";
        $("hkTrumpPickSub").textContent = "از روی همین ۵ کارت اولت انتخاب کن؛ بعد بقیه کارت‌ها پخش می‌شود. ۳۰ ثانیه وقت داری.";
        var rec = hkBotTrump(0);   /* strongest suit, marked as a suggestion only */
        var row = $("hkTrumpRow"); row.innerHTML = "";
        SUITS.forEach(function(s){
          var mine = HK.hands[0].filter(function(c){ return c.s === s; });
          var btn = document.createElement("button");
          btn.type = "button";
          btn.className = "suit-btn" + ((s === "h" || s === "d") ? " red" : "") + (s === rec ? " rec" : "");
          var bestTxt = mine.length ? "<br>بهترین: " + rankTxt(Math.max.apply(null, mine.map(function(c){ return c.r; }))) : "";
          btn.innerHTML = SUIT_SYM[s] + "<small>" + SUIT_FA[s] + " · " + faNum(mine.length) + " کارت" + bestTxt + "</small>" + (s === rec ? '<span class="rec-tag">پیشنهاد</span>' : "");
          btn.addEventListener("click", function(){
            $("hkTrumpPick").classList.remove("show");
            if (HK.online){ hkoSend({ type: "hokm_trump", suit: s }); return; }
            hkSetTrump(s);
          });
          row.appendChild(btn);
        });
        $("hkTrumpPick").classList.add("show");
        /* scroll down so the 5 cards are visible — the trump is chosen from
           them, so the hand must be on screen with the pick panel. One
           gentle scroll, no lock: the user can scroll freely afterwards. */
        setTimeout(function(){
          if (!HK.matchActive || HK.left || HK.phase !== "trump") return;
          var hand = $("hkHand0");
          if (hand && hand.scrollIntoView) hand.scrollIntoView({ behavior: "smooth", block: "end" });
        }, 120);
      }

      function hkSetTrump(s){
        if (HK.phase !== "trump") return;   /* one trump per hand — ignore any duplicate or stale call */
        hkStopTimer();
        $("hkTrumpPick").classList.remove("show");
        $("hkTrumpPickTitle").textContent = "";
        HK.trump = s;
        HK.phase = "deal2"; HK.busy = true;   /* ceremony: nobody may act yet */
        hkRender();
        hkTrumpReveal(s);
        hkStatus("حکم این دست: <b>" + SUIT_FA[s] + " " + SUIT_SYM[s] + "</b> — حالا بقیه‌ی کارت‌ها پخش می‌شود…");
        if (HK.hakem !== 0) hkSay(HK.hakem, HK.hakem === 2 ? "حکم " + SUIT_FA[s] + " 👌" : "حکم " + SUIT_FA[s] + " 😏", 2200);
        hkDelay(function(){
          /* deal phase 2: top everyone up to exactly 13 cards */
          for (var p = 0; p < 4; p++) while (HK.hands[p].length < 13 && HK.deck.length) HK.hands[p].push(HK.deck.pop());
          for (p = 0; p < 4; p++) sortHand(HK.hands[p], HK.trump);
          HK.phase = "play"; HK.busy = false;
          HK.leader = HK.hakem; HK.turn = HK.hakem;
          hkRender();
          /* trump is set and the full 13-card hand is dealt — scroll down so
             all of the user's cards are visible; they plan the hand from
             them, even when a bot leads the first trick. One gentle scroll,
             no lock: the page stays free afterwards. */
          setTimeout(function(){
            if (!HK.matchActive || HK.left) return;
            var hand = $("hkHand0");
            if (hand && hand.scrollIntoView) hand.scrollIntoView({ behavior: "smooth", block: "end" });
          }, 300);
          SFX.deal(24);
          hkDealFx(8);
          hkStatus("حکم این دست: <b>" + SUIT_FA[s] + " " + SUIT_SYM[s] + "</b> · <b>" + (HK.hakem === 0 ? "تو" : HK_NAMES[HK.hakem]) + "</b> شروع می‌کند.");
          hkStartTimer(HK.turn);
          if (HK.turn !== 0 || HK.botForYou) hkDelay(hkAiTurn, 1400 + hkThinkMs(HK.turn));
          else SFX.turn();
        }, 1900);
      }

      /* ---------- play ---------- */
      function hkHumanPlay(idx){
        if (HK.phase !== "play" || HK.turn !== 0 || HK.busy) return;
        var card = HK.hands[0][idx];
        if (!hkLegal(card)){ SFX.deny(); toast("باید از خالِ کارتِ اول بازی کنی، اگر از آن خال داری"); return; }
        var cel = $("hkHand0").querySelector('[data-cid="' + card.id + '"]');
        if (cel) HK.fromRect = cel.getBoundingClientRect();
        if (HK.online){ HK.busy = true; HKO.sentId = card.id; hkRender(); hkoSend({ type: "hokm_play", id: card.id }); return; }
        HK.hands[0].splice(idx, 1);
        hkPlayCard(0, card);
        /* after I play, once, gently scroll UP to the score panels so the
           score is clear (who leads how many hands, which hand, the pot),
           with the table right below them — the view Amir's screenshot
           shows. One scroll per play only — the page stays free afterwards,
           no lock. */
        setTimeout(function(){
          if (HK.matchActive && !HK.left){
            var sc = $("hkScore");
            if (sc && sc.scrollIntoView) sc.scrollIntoView({ behavior: "smooth", block: "start" });
          }
        }, 150);
      }
      function hkPlayCard(p, card){
        hkStopTimer();
        hkRemember(p, card);
        HK.trick.push({ p: p, card: card });
        HK.lastPlayAt = Date.now();
        HK.busy = true;   /* stays busy through the pace pause, so nobody can rush */
        /* how hard is this card thrown? (see "EXCITEMENT" above) — the sound,
           the flight and the impact all land together, at the moment the card
           actually touches the felt */
        var info = hkCardPower(p, card);
        hkFxMap[card.id] = info;
        var gg = HK.gen, hitMs = (HK_THROW[info.lvl] || HK_THROW[1])[1];
        if (!HK_FX_ON) hitMs = 430;
        setTimeout(function(){ if (gg === HK.gen) hkImpact(p, card, info); }, hitMs);
        if (info.ruff && info.winning && p !== 0 && Math.random() < 0.5){
          /* a trump cuts a side suit: the bot may gloat */
          hkSay(p, info.over ? "روی حکمت حکم زدم 😈" : (p === 2 ? "حکم بود ✂️" : ["بُریدم ✂️", "حکم زدم 😎", "ببخشید 😏"][Math.floor(Math.random() * 3)]));
        }
        hkRender(); hkRenderTrick(null);
        if (HK.trick.length === 4){ hkDelay(hkFinishTrick, HK_PACE_MS + 150); return; }
        HK.turn = (p + 1) % 4;
        hkRender();
        /* pace rule: the card sits on the table for at least HK_PACE_MS
           before the turn actually passes to the next player */
        hkDelay(function(){
          HK.busy = false;
          hkRender();
          hkStartTimer(HK.turn);
          if (HK.turn !== 0 || HK.botForYou) hkDelay(hkAiTurn, hkThinkMs(HK.turn));
          else { hkStatus("نوبت توست؛ یک کارت بازی کن."); SFX.turn(); }
        }, HK_PACE_MS);
      }
      function hkCurrentWinner(){
        var led = HK.trick[0].card.s, best = HK.trick[0];
        HK.trick.forEach(function(t){
          var c = t.card, b = best.card;
          if (c.s === HK.trump && b.s !== HK.trump) best = t;
          else if (c.s === b.s && c.r > b.r) best = t;
        });
        return best.p;
      }
      /* ---------- bot memory: what has been played, who is void in which suit ---------- */
      function hkMemReset(){
        HK.mem = { played: {}, bySuit: { s: [], h: [], d: [], c: [] }, voidOf: [{}, {}, {}, {}], count: 0 };
      }
      function hkRemember(p, card){
        if (!HK.mem) hkMemReset();
        HK.mem.played[card.id] = true;
        HK.mem.bySuit[card.s].push(card.r);
        HK.mem.count++;
        if (HK.trick.length){
          var led = HK.trick[0].card.s;
          if (card.s !== led) HK.mem.voidOf[p][led] = true;   /* could not follow suit */
        }
      }
      /* highest rank of a suit that nobody has shown yet and the bot does not hold */
      function hkTopUnseen(s, hand){
        var seen = {};
        (HK.mem ? HK.mem.bySuit[s] : []).forEach(function(r){ seen[r] = true; });
        hand.forEach(function(c){ if (c.s === s) seen[c.r] = true; });
        HK.trick.forEach(function(t){ if (t.card.s === s) seen[t.card.r] = true; });
        for (var r = 14; r >= 2; r--) if (!seen[r]) return r;
        return 0;
      }
      function hkIsMaster(card, hand){ return card.r > hkTopUnseen(card.s, hand); }
      function hkAiLead(p, hand){
        var T = HK.trump, partner = (p + 2) % 4;
        var trumps = hand.filter(function(c){ return c.s === T; }).sort(function(a, b){ return b.r - a.r; });
        var sides = hand.filter(function(c){ return c.s !== T; });
        var hakemTeam = (HK.hakem % 2) === (p % 2);
        var bySuit = {};
        sides.forEach(function(c){ (bySuit[c.s] = bySuit[c.s] || []).push(c); });
        var opp = [(p + 1) % 4, (p + 3) % 4];
        /* opponents known void in a side suit will cut it: avoid leading it unless we hold the master and they are not both short of trump */
        var risky = function(s){ return opp.some(function(o){ return HK.mem && HK.mem.voidOf[o][s]; }); };
        /* 1) pull trumps with a strong holding (esp. as hakem) */
        if (trumps.length >= 3 && hkIsMaster(trumps[0], hand) && hakemTeam) return trumps[0];
        if (trumps.length >= 4 && hakemTeam && trumps[0].r >= 13) return trumps[0];
        /* 2) cash a master (sure winner) in a side suit that cannot be cut */
        var masters = sides.filter(function(c){ return hkIsMaster(c, hand) && !risky(c.s); });
        if (masters.length){
          masters.sort(function(a, b){ return (bySuit[b.s].length - bySuit[a.s].length) || (b.r - a.r); });
          return masters[0];
        }
        /* 3) lead low from a long side suit; keep honours guarded */
        var suits = Object.keys(bySuit).filter(function(s){ return !risky(s); });
        if (!suits.length) suits = Object.keys(bySuit);
        if (suits.length){
          suits.sort(function(a, b){
            var ha = bySuit[a].some(function(c){ return c.r >= 13; }) ? 1 : 0, hb = bySuit[b].some(function(c){ return c.r >= 13; }) ? 1 : 0;
            return (hb - ha) * 0 || (bySuit[b].length - bySuit[a].length);
          });
          var list = bySuit[suits[0]].slice().sort(function(a, b){ return a.r - b.r; });
          /* partner is known void there? lead low so they can ruff */
          return list[0];
        }
        /* only trumps left: lead the highest */
        return trumps[0];
      }
      function hkAiDiscard(hand){
        var T = HK.trump;
        var sides = hand.filter(function(c){ return c.s !== T; });
        if (!sides.length) return hand.slice().sort(function(a, b){ return a.r - b.r; })[0];
        var by = {};
        sides.forEach(function(c){ (by[c.s] = by[c.s] || []).push(c); });
        var best = null, bestScore = 1e9;
        Object.keys(by).forEach(function(s){
          var l = by[s].slice().sort(function(a, b){ return a.r - b.r; });
          var guard = l.some(function(c){ return c.r >= 13; }) ? 40 : 0;   /* keep suits headed by an A or K */
          var sc = l.length * 3 + guard + l[0].r * 0.5;
          if (sc < bestScore){ bestScore = sc; best = l[0]; }
        });
        return best;
      }
      function hkAiChoose(p){
        var hand = HK.hands[p], T = HK.trump, partner = (p + 2) % 4;
        var led = HK.trick.length ? HK.trick[0].card.s : null;
        var byRank = function(a, b){ return a.r - b.r; };
        var follow = led ? hand.filter(function(c){ return c.s === led; }).sort(byRank) : [];
        if (led && follow.length === 1) return follow[0];
        if (!led) return hkAiLead(p, hand);
        var pos = HK.trick.length, last = pos === 3;
        var winner = hkCurrentWinner();
        var winCard = HK.trick.filter(function(t){ return t.p === winner; })[0].card;
        var partnerWinning = winner === partner;
        if (follow.length){
          if (winCard.s !== led) return follow[0];                 /* already cut: nothing to win here */
          if (partnerWinning){
            /* partner is winning; only overtake nothing — feed a point card only when it is safe */
            if (last || hkIsMaster(winCard, hand)) return follow[0];
            /* partner's card might be beaten by the player(s) still to act */
            var topU = hkTopUnseen(led, hand);
            if (winCard.r < topU && pos === 2){
              var over = follow.filter(function(c){ return c.r > winCard.r && c.r > topU; });
              if (over.length) return over[0];
            }
            return follow[0];
          }
          var beaters = follow.filter(function(c){ return c.r > winCard.r; });
          if (!beaters.length) return follow[0];
          if (last) return beaters[0];                             /* cheapest sure winner */
          var masters = beaters.filter(function(c){ return hkIsMaster(c, hand); });
          if (masters.length) return masters[0];
          if (pos === 1) return follow[0];                         /* second hand low */
          return beaters[beaters.length - 1];                      /* third hand high */
        }
        /* void in the led suit: cut or discard */
        var trumps = hand.filter(function(c){ return c.s === T; }).sort(byRank);
        if (winCard.s === T){
          var higher = trumps.filter(function(c){ return c.r > winCard.r; });
          if (!partnerWinning && higher.length) return higher[0];  /* over-cut as cheaply as possible */
          return hkAiDiscard(hand);
        }
        if (partnerWinning && (last || hkIsMaster(winCard, hand))) return hkAiDiscard(hand);
        if (trumps.length){
          /* cut with the lowest trump; with the last seat nothing can overtake */
          return trumps[0];
        }
        return hkAiDiscard(hand);
      }
      /* bots do not answer instantly: forced plays are quick, real decisions take a beat */
      function hkThinkMs(p){
        if (HK.left) return 120;
        var hand = HK.hands[p] || [];
        var led = HK.trick.length ? HK.trick[0].card.s : null;
        var n = led ? (hand.some(function(c){ return c.s === led; }) ? hand.filter(function(c){ return c.s === led; }).length : hand.length) : hand.length;
        if (n <= 1) return 420 + Math.random() * 200;
        return 600 + Math.random() * 700 + Math.min(500, n * 40);
      }
      function hkAiTurn(){
        if (HK.phase !== "play" || HK.busy) return;
        if (HK.turn === 0 && !HK.botForYou) return;   /* seat 0 is the human — unless he left and the bot took over */
        var p = HK.turn;
        var card = hkAiChoose(p);
        HK.hands[p].splice(HK.hands[p].indexOf(card), 1);
        hkPlayCard(p, card);
      }
      function hkFinishTrick(){
        var winner = hkCurrentWinner();
        if (winner % 2 === 0) HK.tricksUs++; else HK.tricksThem++;
        HK.lastTrick = { cards: HK.trick.slice(), winner: winner };
        hkToast(winner % 2 === 0 ? "us" : "them", (winner === 0 ? "تو" : HK_NAMES[winner]) + " دست را برد");
        hkReactTrick(winner);
        /* 1) highlight the winning card on the table */
        hkRenderTrick(winner);
        hkRender();
        var clinch = (HK.tricksUs >= 7 || HK.tricksThem >= 7);
        hkClaimFx(winner, clinch);   /* the winner's card is slammed down once more */
        /* 2) cards glide off toward the winner's seat */
        hkDelay(function(){
          SFX.sweep(winner);
          hkCollectTrick(winner);
          /* 3) clear and move on */
          hkDelay(function(){
            HK.trick = [];
            hkRenderTrick(null);
            if (HK.tricksUs >= 7 || HK.tricksThem >= 7){ hkFinishHand(); return; }
            HK.leader = winner; HK.turn = winner; HK.busy = false;
            hkRender();
            hkStartTimer(HK.turn);
            hkStatus("<b>" + HK_NAMES[winner] + "</b> دست را برد و شروع می‌کند. (این دست: شما " + faNum(HK.tricksUs) + " — حریف " + faNum(HK.tricksThem) + " از ۷)");
            if (winner !== 0 || HK.botForYou) hkDelay(hkAiTurn, 300 + hkThinkMs(winner));
            else SFX.turn();
          }, 560);
        }, 750);
      }
      function hkFinishHand(){
        hkStopTimer();
        var usWon = HK.tricksUs >= 7;
        var kot = HK.tricksThem === 0 || HK.tricksUs === 0;
        /* standard Hokm scoring: normal hand = 1 point; kot (7-0) by the
           hakem's team = 2 points; kot AGAINST the hakem (non-hakem team
           kots the hakem) = 3 points. handsUs/handsThem are match POINTS. */
        var hakemTeamIsUs = (HK.hakem % 2 === 0);
        var hakemTeamWonHand = (usWon === hakemTeamIsUs);
        var pts = kot ? (hakemTeamWonHand ? 2 : 3) : 1;
        if (usWon) HK.handsUs += pts; else HK.handsThem += pts;
        HK.handResults.push(usWon ? "us" : "them");
        /* hakem rotation for the next hand: the hakem's team is hakem%2
           (seats 0,2 = your team · 1,3 = the opponents). His team won the
           hand → he stays hakem; his team lost → the hakem passes to the
           player on his right, (hakem+1)%4, counterclockwise */
        var hakemTeamWon = hakemTeamWonHand;
        HK.nextHakem = hakemTeamWon ? HK.hakem : (HK.hakem + 1) % 4;
        HK.hakemHow = hakemTeamWon ? "stayed" : "moved";
        HK.phase = "between"; HK.busy = true;
        hkRender();
        if (kot && HK_FX_ON){
          SFX.kot(usWon);
          hkShake(3); hkFlash(usWon ? "win" : "lose");
          hkCallout((usWon ? "کُت! 💥" : "کُت شدید! 😱") + " +" + faNum(pts) + " امتیاز", usWon ? "win" : "lose");
        }
        if (usWon) SFX.handWin(kot); else SFX.handLose();
        if (usWon && kot) hkConfetti(2600);
        var rb = usWon ? [2, 2, 1, 3] : [1, 3, 3, 1];
        hkSay(rb[Math.floor(Math.random() * 4)], usWon ? (Math.random() < 0.5 ? "آفرین، خوب بازی کردید 👏" : "این دست مال شما 👌") : (kot ? "کُت! 😎" : "این دست مال ما 😏"), 2400);
        var title = usWon ? "دست " + faNum(HK.handNo) + " را تیم شما برد" : "دست " + faNum(HK.handNo) + " را حریف برد";
        var text = "نتیجه این دست: <b>" + faNum(HK.tricksUs) + " — " + faNum(HK.tricksThem) + "</b>" + (kot ? " · <b>کُت! +" + faNum(pts) + " امتیاز</b>" : " · +" + faNum(pts) + " امتیاز") +
          "<br>امتیاز مسابقه تا اینجا: شما <b>" + faNum(HK.handsUs) + "</b> · حریف <b>" + faNum(HK.handsThem) + "</b>";
        if (HK.handNo >= 7 && HK.handsUs !== HK.handsThem){ hkDelay(function(){ hkFinishMatch(usWon); }, 1600); return; }
        var nextTxt = HK.hakemHow === "moved"
          ? "<br>دست بعد: " + (HK.nextHakem === 0 ? "<b>تو حاکم دست بعد می‌شوی</b>" : "<b>" + HK_NAMES[HK.nextHakem] + "</b> حاکم دست بعد می‌شود") + " (نفر سمت راست حاکم)."
          : "<br>دست بعد: " + (HK.nextHakem === 0 ? "<b>تو دوباره حاکمی</b>" : "<b>" + HK_NAMES[HK.nextHakem] + "</b> دوباره حاکم است") + ".";
        var tieTxt = (HK.handNo >= 7 && HK.handsUs === HK.handsThem) ? "<br><b>امتیازها برابر است؛ دست اضافه برای تعیین برنده بازی می‌شود.</b>" : "";
        hkShowBanner(title, text + tieTxt + nextTxt + "<br>دست بعد خودکار شروع می‌شود…", false);
        hkDelay(function(){
          $("hkBanner").classList.remove("show");
          hkNextHand();
        }, 3000);
      }
      function hkShowBanner(title, text, showBtn){
        $("hkBannerTitle").textContent = title;
        $("hkBannerText").innerHTML = text;
        $("hkBannerBtn").classList.toggle("hidden", !showBtn);
        $("hkBanner").classList.add("show");
      }
      function hkFinishMatch(lastHandUs){
        hkStopTimer();
        HK.phase = "done"; HK.matchActive = false; HK.gen++;
        if (HK.left){
          /* the player already left and took the loss + negative point at
             exit time; the bot merely played the match out so it would not
             stay unfinished. No winnings are credited and no result banner
             is shown — just free the table for a new match. */
          HK.left = false; HK.botForYou = false;
          $("hkBanner").classList.remove("show");
          hkSetLobbyStartDisabled(false);
          document.querySelectorAll("[data-hk-bet]").forEach(function(x){ x.disabled = false; });
          hkStatus("مسابقه‌ای که ترک کرده بودی با بازیِ ربات جای تو به پایان رسید (نتیجه: شما " + faNum(HK.handsUs) + " · حریف " + faNum(HK.handsThem) + "). شرط جدیدی انتخاب کن و مسابقه تازه‌ای شروع کن.");
          hkRender();
          hkShowLobby();
          return;
        }
        var usWon = HK.handsUs > HK.handsThem;
        hkRender();
        if (usWon){
          SFX.matchWin(); hkConfetti(4200);
          var gain = HK.bet * 2;
          changeBalance(gain, "برد مسابقه حکم (" + HK.handsUs + "–" + HK.handsThem + ")");
          recordResult(true, gain - HK.bet);
          hkShowBanner("🏆 مسابقه را بردید!",
            "نتیجه نهایی مسابقه (امتیاز): شما <b>" + faNum(HK.handsUs) + "</b> · حریف <b>" + faNum(HK.handsThem) + "</b>" +
            "<br>مبلغ <b>" + fmtUsd(gain) + "</b> به موجودی برگشت (سود خالص: " + fmtUsd(gain - HK.bet) + ").", true);
          hkStatus("مسابقه تمام شد و تیم شما <b>" + faNum(HK.handsUs) + " به " + faNum(HK.handsThem) + "</b> برد.");
        } else {
          SFX.matchLose();
          recordResult(false, 0);
          addLog("باخت مسابقه حکم (" + HK.handsUs + "–" + HK.handsThem + ")", 0);
          hkShowBanner("مسابقه را حریف برد",
            "نتیجه نهایی مسابقه (امتیاز): شما <b>" + faNum(HK.handsUs) + "</b> · حریف <b>" + faNum(HK.handsThem) + "</b>" +
            "<br>شرط <b>" + fmtUsd(HK.bet) + "</b> از دست رفت. مسابقه بعدی جبرانش کن.", true);
          hkStatus("مسابقه تمام شد؛ حریف <b>" + faNum(HK.handsThem) + " به " + faNum(HK.handsUs) + "</b> برد.");
        }
      }
      /* ---------- leave the match at any time ----------
         Leaving is always possible, but the player is warned first: it
         counts as a loss, the bet is not returned, and a negative point is
         recorded. On confirm, a bot takes over seat 0 and plays the match
         out to the end so the other three players' game is never left
         unfinished. */
      function hkOpenExit(){
        if (!HK.matchActive || HK.left){ showView("games"); return; }
        hkoExitCopy();
        $("hkExitModal").classList.add("show");
      }
      function hkCloseExit(){ $("hkExitModal").classList.remove("show"); }
      function hkConfirmExit(){
        hkCloseExit();
        if (!HK.matchActive || HK.left) return;
        if (HK.online){ hkoConfirmLeave(); return; }
        stats.negatives++;
        recordResult(false, 0);
        // Report the negative point to the server so it hits the level right
        // away (-50 XP each; the fresh stats push re-renders it at once).
        // Silent when offline: the local counter still shows it, and the
        // level catches up on the next stats push.
        try { if (typeof PKO !== "undefined" && PKO.ws && PKO.ws.readyState === 1) pkSend({ type: "hokm_forfeit" }); } catch (e) {}
        addLog("خروج از مسابقه حکم — امتیاز منفی", 0);
        toast("از مسابقه خارج شدی؛ امتیاز منفی ثبت شد و ربات جای تو بازی را تا پایان ادامه می‌دهد");
        /* The bot takes seat 0 and plays that match out for the other three
           players — but entirely off-screen. For the player who left, the
           abandoned match is gone for good: every pending step of it is
           cancelled, the table is wiped back to the pre-match state and the
           start controls are free again, so he never sees that game again
           and can start a brand-new match right away. */
        hkStopTimer();
        HK.gen++;   /* cancels every scheduled step of the abandoned match */
        HK.matchActive = false;
        HK.left = false; HK.botForYou = false;
        HK.phase = "idle"; HK.busy = false;
        HK.hands = [[],[],[],[]]; HK.trick = []; HK.trump = null;
        HK.deck = null; HK.aceDeck = null; HK.aceWinner = -1;
        HK.handNo = 0; HK.handsUs = 0; HK.handsThem = 0; HK.handResults = [];
        HK.tricksUs = 0; HK.tricksThem = 0; HK.nextHakem = null; HK.hakemHow = "ace";
        $("hkAceRace").classList.remove("show");
        $("hkTrumpPick").classList.remove("show");
        $("hkBanner").classList.remove("show");
        $("hkDeck").innerHTML = ""; $("hkTrumpFx").classList.remove("show");
        hkSetLobbyStartDisabled(false);
        document.querySelectorAll("[data-hk-bet]").forEach(function(x){ x.disabled = false; });
        hkRenderTrick(null);
        hkRender();
        hkStatus("از آن مسابقه خارج شدی و <b>یک امتیاز منفی</b> برایت ثبت شد؛ ربات جای تو آن بازی را برای سه بازیکن دیگر تا پایان ادامه می‌دهد و آن مسابقه دیگر به تو نشان داده نمی‌شود. هر وقت آماده بودی، شرط را انتخاب کن و <b>مسابقه تازه‌ای</b> شروع کن.");
        hkShowLobby();
        showView("games");
      }
      $("hkExitBtn").addEventListener("click", hkOpenExit);
      $("hkExitStay").addEventListener("click", hkCloseExit);
      $("hkExitConfirm").addEventListener("click", hkConfirmExit);
      $("hkBackBtn").addEventListener("click", function(){
        /* the back arrow mid-match is an exit too — same warning, no loophole */
        if (HK.matchActive && !HK.left) hkOpenExit();
        else showView("games");
      });

      $("hkBannerBtn").addEventListener("click", function(){
        if (HK.online){ $("hkBannerBtn").textContent = "مسابقه جدید"; hkoEnd(); return; }
        hkStopTimer();
        $("hkBanner").classList.remove("show");
        hkSetLobbyStartDisabled(false);
        document.querySelectorAll("[data-hk-bet]").forEach(function(x){ x.disabled = false; });
        HK.hands = [[],[],[],[]]; HK.trick = []; HK.trump = null; HK.phase = "idle";
        HK.left = false; HK.botForYou = false;
        hkRenderTrick(null);
        hkRender();
        hkStatus("شرط مسابقه را انتخاب کن و «شروع مسابقه» را بزن. مسابقه ۷ دست است؛ حاکم دست اول با پخش کارت تا اولین آس مشخص می‌شود و بعد، اگر تیم حاکم دست را ببازد حاکمی به نفر سمت راستش می‌رسد، وگرنه سر جایش می‌ماند. خروج وسط مسابقه هم ممکن است، ولی امتیاز منفی دارد و ربات جای تو ادامه می‌دهد.");
        hkShowLobby();
      });
      /* ============================================================
         HOKM ONLINE — real players, server-authoritative.
         The server shuffles, deals, validates every card and runs every
         clock. This block only (1) runs the lobby / queue / friend room
         and (2) mirrors each server state onto the SAME table the local
         game uses: it fills HK.* from the state and reuses hkRender,
         hkRenderTrick, hkFlyCard, hkImpact, hkClaimFx, the heat/heartbeat
         and the sounds, so online feels exactly like the local table.
         Seat mapping: the server's seat s is shown at view (s - mySeat + 4) % 4,
         so I am always at the bottom and my partner is on top.
         ============================================================ */
      var HKO = {
        on: false, st: null, mySeat: 0, matchId: null, ignoreId: null, gen: 0,
        lastN: 0, claimPending: false, claimedN: -1, turnKey: "", sentId: 0, lastEmoteN: 0,
        queued: false, queueStake: 0, stake: 10, lobby: [], room: null, pendingCode: null,
        frStake: 25, frPick: false, aceT: [], aceData: null
      };
      var HKO_STAKES = [10, 25, 50];
      var HK_NAMES_DEF = HK_NAMES.slice();
      var HKO_EM = { "👏 آفرین": "nice", "😅 ای وای": "oops", "🔥 دمت گرم": "fire", "🤝 یار خوب": "thanks", "😎 حالا ببین": "wow" };
      var HKO_EM_TXT = { nice: "👏 آفرین", oops: "😅 ای وای", fire: "🔥 دمت گرم", thanks: "🤝 یار خوب", wow: "😎 حالا ببین", gg: "👏 خوب بازی کردی", hurry: "⏰ زود باش", sad: "😢" };
      (function(){   /* invite link: https://t.me/<bot>?startapp=hk_ABC123 reaches us as start_param */
        try {
          var tg = window.Telegram && window.Telegram.WebApp, p = (tg && tg.initDataUnsafe && tg.initDataUnsafe.start_param) || "";
          if (!p){
            var q = new URLSearchParams(location.search); p = q.get("tgWebAppStartParam") || q.get("startapp") || "";
            if (!p && location.hash){ var hm = /tgWebAppStartParam=([^&]+)/.exec(location.hash); if (hm) p = decodeURIComponent(hm[1]); }
          }
          var mm = /^hk_([A-Za-z0-9]{6})$/.exec(p);
          if (mm) HKO.pendingCode = mm[1].toUpperCase();
        } catch (e) {}
      })();
      function hkoSend(o){ return (typeof pkSend === "function") ? pkSend(o) : false; }
      function hkoV(s){ return (s - HKO.mySeat + 4) % 4; }
      function hkoLater(fn, ms){ var g = HKO.gen; setTimeout(function(){ if (g === HKO.gen && HKO.on) fn(); }, ms); }
      function hkoShort(n){ n = String(n || "").trim(); return n.length > 14 ? n.slice(0, 13) + "…" : n; }
      function hkoWaiting(){
        var n = 0; HKO.lobby.forEach(function(l){ if (l.stake === HKO.stake) n = l.waiting; });
        return Math.min(3, n);
      }

      /* ---------- lobby: public queue + friend rooms ---------- */
      function hkoRenderLobby(){
        var box = $("hkOnStakes"); if (!box) return;
        if (!box.firstChild){
          HKO_STAKES.forEach(function(st, i){
            var b = document.createElement("button");
            b.type = "button"; b.className = "chip-btn " + ["c50", "c100", "c250"][i];
            b.setAttribute("data-hko-stake", st); b.textContent = fmtUsd(st);
            b.addEventListener("click", function(){ if (HKO.queued || HK.matchActive) return; HKO.stake = st; hkoRenderLobby(); });
            box.appendChild(b);
          });
        }
        Array.prototype.forEach.call(box.children, function(b){
          var st = +b.getAttribute("data-hko-stake");
          b.classList.toggle("sel", st === (HKO.queued ? HKO.queueStake : HKO.stake));
          b.disabled = HKO.queued || HK.matchActive;
        });
        var waiting = 0, playing = 0;
        HKO.lobby.forEach(function(l){ if (l.stake === (HKO.queued ? HKO.queueStake : HKO.stake)){ waiting = l.waiting; playing = l.playing; } });
        var seats = $("hkTable2Seats");
        if (seats) seats.textContent = HKO.queued
          ? "در صف: " + faNum(Math.max(1, waiting)) + " از ۴ نفر — منتظر بازیکن‌های دیگر…"
          : faNum(waiting) + " نفر منتظر" + (playing ? " · " + faNum(playing) + " میز در حال بازی" : "");
        var jb = $("hkOnJoin");
        if (jb){
          jb.textContent = HKO.queued ? "لغو انتظار" : "پیدا کردن میز";
          jb.classList.toggle("danger", HKO.queued); jb.classList.toggle("gold", !HKO.queued);
          jb.disabled = !!(HK.matchActive || HKO.room);
        }
        hkPaintLobbySeats();
        /* friends */
        var r = HKO.room, idle = $("hkFrIdle"), rm = $("hkFrRoom");
        if (!idle || !rm) return;
        idle.classList.toggle("hidden", !!r); rm.classList.toggle("hidden", !r);
        var fs = $("hkFrStakes");
        if (fs){
          fs.classList.toggle("hidden", !HKO.frPick);
          if (!fs.firstChild){
            HKO_STAKES.forEach(function(st, i){
              var b = document.createElement("button");
              b.type = "button"; b.className = "chip-btn " + ["c50", "c100", "c250"][i];
              b.setAttribute("data-hko-fr", st); b.textContent = "ساخت اتاق " + fmtUsd(st);
              b.addEventListener("click", function(){ hkoCreateRoom(st); });
              fs.appendChild(b);
            });
          }
        }
        if (r){
          $("hkRoomCode").textContent = r.code;
          $("hkRoomSub").textContent = r.stake > 0
            ? "اتاق با شرط " + fmtUsd(r.stake) + " — فقط با ۴ بازیکن واقعی شروع می‌شود"
            : "اتاق رایگان — جای خالی را ربات پر می‌کند و سکه‌ای جابه‌جا نمی‌شود";
          var seatBy = {}; r.members.forEach(function(m){ seatBy[m.seat] = m; });
          function slot(i){
            var m = seatBy[i];
            return '<div class="hk-slot' + (m ? " on" : "") + '"><i>' + (m ? hkoEsc(hkoShort(m.name)).slice(0, 1) : "؟") + "</i><span>" +
              (m ? hkoEsc(hkoShort(m.name)) + (m.userId === r.hostId ? " 👑" : "") : (r.stake > 0 ? "منتظر بازیکن…" : "ربات")) + "</span></div>";
          }
          $("hkRoomTeams").innerHTML =
            '<div class="hk-team-col"><b>تیم اول</b>' + slot(0) + slot(2) + "</div>" +
            '<div class="hk-vs">در برابر</div>' +
            '<div class="hk-team-col"><b>تیم دوم</b>' + slot(1) + slot(3) + "</div>";
          var iAmHost = typeof PKO !== "undefined" && PKO.userId === r.hostId;
          var sb = $("hkRoomStart");
          sb.classList.toggle("hidden", !iAmHost);
          sb.disabled = r.stake > 0 && r.members.length < 4;
          sb.textContent = r.stake > 0 ? (r.members.length < 4 ? "منتظر " + faNum(4 - r.members.length) + " نفر دیگر" : "شروع بازی")
            : (r.members.length < 4 ? "شروع (ربات " + faNum(4 - r.members.length) + " جای خالی را پر می‌کند)" : "شروع بازی");
          var away = r.hostAway && !iAmHost;
          $("hkRoomNote").textContent = away ? "میزبان الان آنلاین نیست؛ برایش در تلگرام پیام می‌رود. وقتی برگردد بازی شروع می‌شود." : r.stake > 0 ? "وقتی نفر چهارم بیاید بازی خودکار شروع می‌شود." : (iAmHost ? "هر وقت دوستانت آمدند شروع را بزن." : "منتظر میزبان بمان تا بازی را شروع کند.");
          var cp = $("hkRoomCopy"); cp.textContent = r.inviteUrl ? "کپی لینک" : "کپی کد";
        }
      }
      function hkoEsc(t){ return String(t).replace(/[&<>"]/g, function(c){ return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
      function hkoJoin(){
        if (HK.matchActive) return;
        if (HKO.queued){ hkoSend({ type: "hokm_leave_queue" }); return; }
        if (HKO.room){ toast("اول از اتاق دوستانه بیرون بیا"); return; }
        if (balance < HKO.stake){ toast("موجودی کافی نیست؛ شرط کوچکتری انتخاب کن"); return; }
        SFX.unlock();
        hkoSend({ type: "hokm_join", stake: HKO.stake });
      }
      function hkoCreateRoom(stake){
        if (HK.matchActive || HKO.queued){ toast(HKO.queued ? "اول از صف بیا بیرون" : "الان در بازی هستی"); return; }
        if (stake > 0 && balance < stake){ toast("موجودی کافی نیست"); return; }
        SFX.unlock();
        HKO.frPick = false;
        hkoSend({ type: "hokm_create_room", stake: stake });
      }
      function hkoCopy(t){
        function fb(){ try { var ta = document.createElement("textarea"); ta.value = t; ta.style.cssText = "position:fixed;opacity:0;top:0;left:0"; document.body.appendChild(ta); ta.focus(); ta.select(); var ok = document.execCommand("copy"); ta.remove(); return ok; } catch (e) { return false; } }
        return new Promise(function(res){
          try { if (navigator.clipboard && navigator.clipboard.writeText){ navigator.clipboard.writeText(t).then(function(){ res(true); }, function(){ res(fb()); }); return; } } catch (e) {}
          res(fb());
        });
      }
      function hkoInviteText(r){ return "بیا حکم بازی کنیم! 🃏 " + (r.stake > 0 ? "شرط " + fmtUsd(r.stake) : "بازی رایگان") + (r.inviteUrl ? "" : " — کد اتاق: " + r.code); }
      $("hkOnJoin").addEventListener("click", hkoJoin);
      $("hkFrCreateFree").addEventListener("click", function(){ hkoCreateRoom(0); });
      $("hkFrCreateStake").addEventListener("click", function(){ HKO.frPick = !HKO.frPick; hkoRenderLobby(); });
      $("hkFrJoin").addEventListener("click", function(){
        var c = ($("hkFrCode").value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
        if (c.length !== 6){ toast("کد اتاق ۶ حرف است"); return; }
        if (HK.matchActive || HKO.queued){ toast(HKO.queued ? "اول از صف بیا بیرون" : "الان در بازی هستی"); return; }
        SFX.unlock();
        hkoSend({ type: "hokm_join_room", code: c });
      });
      $("hkRoomStart").addEventListener("click", function(){ hkoSend({ type: "hokm_start_room" }); });
      $("hkRoomLeave").addEventListener("click", function(){ hkoSend({ type: "hokm_leave_room" }); });
      $("hkRoomCopy").addEventListener("click", function(){
        var r = HKO.room; if (!r) return;
        hkoCopy(r.inviteUrl || r.code).then(function(ok){ toast(ok ? (r.inviteUrl ? "لینک دعوت کپی شد" : "کد اتاق کپی شد") : "کپی نشد؛ کد را دستی بفرست: " + r.code); });
      });
      $("hkRoomShare").addEventListener("click", function(){
        var r = HKO.room; if (!r) return;
        var text = hkoInviteText(r), tg = window.Telegram && window.Telegram.WebApp;
        if (r.inviteUrl){
          if (tg && typeof tg.openTelegramLink === "function"){ tg.openTelegramLink("https://t.me/share/url?url=" + encodeURIComponent(r.inviteUrl) + "&text=" + encodeURIComponent(text)); return; }
          if (navigator.share){ navigator.share({ text: text, url: r.inviteUrl }).catch(function(){}); return; }
        }
        hkoCopy(text + (r.inviteUrl ? "\n" + r.inviteUrl : "")).then(function(ok){ toast(ok ? "متن دعوت کپی شد؛ برای دوستت بفرست" : "کد اتاق: " + r.code); });
      });

      /* ---------- table: begin / apply / end ---------- */
      function hkoSetLabels(m){
        HK_NAMES[0] = "تو";
        for (var s = 0; s < 4; s++){ var v = hkoV(s); if (v) HK_NAMES[v] = hkoShort(m.seats[s].name) || HK_NAMES_DEF[v]; }
        $("hkName1").textContent = HK_NAMES[1];
        $("hkName2").textContent = HK_NAMES[2] + " · یار";
        $("hkName3").textContent = HK_NAMES[3];
        $("hkTeamUs").textContent = "تو + " + HK_NAMES[2];
        $("hkTeamThem").textContent = HK_NAMES[1] + " + " + HK_NAMES[3];
        $("hkTeamTag").textContent = "تیم شما: تو + " + HK_NAMES[2];
        [1, 2, 3].forEach(function(v){
          var a = $("av" + v), pl = $("plbl" + v);
          if (a) a.textContent = HK_NAMES[v].slice(0, 1);
          if (pl) pl.textContent = HK_NAMES[v];
        });
      }
      function hkoResetLabels(){
        HK_NAMES = HK_NAMES_DEF.slice();
        $("hkName1").textContent = "رامین"; $("hkName2").textContent = "آرش · یار"; $("hkName3").textContent = "سامان";
        $("hkTeamUs").textContent = "تو + آرش"; $("hkTeamThem").textContent = "رامین + سامان";
        $("hkTeamTag").textContent = "تیم شما: تو + آرش";
        var l = { 1: ["ر", "رامین"], 2: ["آ", "آرش"], 3: ["س", "سامان"] };
        [1, 2, 3].forEach(function(v){ $("av" + v).textContent = l[v][0]; $("plbl" + v).textContent = l[v][1]; });
      }
      function hkoClearAce(){
        HKO.aceT.forEach(clearTimeout); HKO.aceT = [];
        for (var p = 0; p < 4; p++){ var pile = $("acePile" + p); if (pile) pile.querySelectorAll(".pcard").forEach(function(el){ el.remove(); }); }
        $("hkAceRace").classList.remove("show");
        $("hkAceCenter").classList.remove("show"); $("hkAceCenter").innerHTML = "";
      }
      function hkoResetTable(){
        hkStopTimer(); hkHeatStop();
        HK.gen++;
        HK.hands = [[],[],[],[]]; HK.trick = []; HK.trump = null; HK.phase = "idle"; HK.busy = false;
        HK.handNo = 0; HK.handsUs = 0; HK.handsThem = 0; HK.handResults = []; HK.tricksUs = 0; HK.tricksThem = 0;
        HK.lastTrick = null; HK.nextHakem = null; HK.hakemHow = "ace";
        hkoClearAce();
        $("hkTrumpPick").classList.remove("show"); $("hkBanner").classList.remove("show");
        $("hkDeck").innerHTML = ""; $("hkTrumpFx").classList.remove("show");
        hkRenderTrick(null);
      }
      function hkoBegin(m){
        HKO.on = true; HKO.gen++; HKO.matchId = m.matchId; HKO.mySeat = m.mySeat; HKO.st = null;
        HKO.lastN = m.trick.length ? Math.min.apply(null, m.trick.map(function(t){ return t.n; })) - 1 : m.playSeq;
        HKO.claimPending = false; HKO.claimedN = -1; HKO.turnKey = ""; HKO.sentId = 0;
        HKO.lastEmoteN = m.lastEmote ? m.lastEmote.n : 0;
        HKO.queued = false; HKO.room = null;
        hkoResetTable();
        HK.online = true; HK.matchActive = true; HK.left = false; HK.botForYou = false; HK.bet = m.stake;
        hkoSetLabels(m);
        hkSetLobbyStartDisabled(true);
        hkHideLobby();
        if (!HK._inView){ try { showView("hokm"); } catch (e) {} }
        hkRender();
        hkoRenderLobby();
      }
      function hkoEnd(){
        HKO.ignoreId = HKO.matchId;
        HKO.on = false; HKO.gen++; HK.online = false; HK.matchActive = false;
        hkoResetTable();
        hkoResetLabels();
        hkSetLobbyStartDisabled(false);
        document.querySelectorAll("[data-hk-bet]").forEach(function(x){ x.disabled = false; });
        hkRender();
        hkShowLobby();
        hkoRenderLobby();
      }
      function hkoOnState(m){
        if (!m || m.mySeat < 0 || m.matchId === HKO.ignoreId) return;
        if (!HKO.on || HKO.matchId !== m.matchId) hkoBegin(m);
        hkoApply(m);
      }
      function hkoHands(m){
        var mine = m.hand.slice();
        sortHand(mine, HK.trump);
        var same = HK.hands[0].length === mine.length && mine.every(function(c, i){ return HK.hands[0][i] && HK.hands[0][i].id === c.id; });
        if (!same) HK.hands[0] = mine;
        for (var s = 0; s < 4; s++){
          var v = hkoV(s); if (!v) continue;
          var n = m.seats[s].cards, arr = HK.hands[v];
          while (arr.length > n) arr.pop();
          while (arr.length < n) arr.push({ s: "x", r: 0, id: -(v * 100 + arr.length + 1) });
        }
      }
      function hkoApply(m){
        var prev = HKO.st; HKO.st = m;
        var myTeam = m.mySeat % 2;
        var fresh = !prev || prev.phase !== m.phase || prev.handNo !== m.handNo;
        HK.handsUs = m.points[myTeam]; HK.handsThem = m.points[1 - myTeam];
        HK.handResults = m.handResults.map(function(h){ return h.winTeam === myTeam ? "us" : "them"; });
        if (m.hakem >= 0){ HK.hakem = hkoV(m.hakem); }
        HK.nextHakem = m.nextHakem >= 0 ? hkoV(m.nextHakem) : null; HK.hakemHow = m.hakemHow || "ace";
        HK.bet = m.stake;
        hkoSeatNotices(prev, m);
        if (m.lastEmote && m.lastEmote.n > HKO.lastEmoteN){
          HKO.lastEmoteN = m.lastEmote.n;
          hkSay(hkoV(m.lastEmote.seat), HKO_EM_TXT[m.lastEmote.key] || "👍", 2000);
        }
        switch (m.phase){
          case "ace": if (fresh) hkoStartAce(m); break;
          case "trump": if (fresh) hkoStartHand(m); break;
          case "deal": if (fresh) hkoDeal(m); break;
          case "play": hkoPlay(m, fresh); break;
          case "between": if (fresh) hkoHandEnd(m); break;
          case "finished": hkoMatchEnd(m, fresh); break;
        }
        hkRender();
        if (HKO.on && m.seats[m.mySeat].auto && !m.seats[m.mySeat].forfeited) $("hkMeLabel").textContent = "تو (ربات موقتاً جای تو بازی می‌کند)";
      }
      function hkoSeatNotices(prev, m){
        if (!prev) return;
        for (var s = 0; s < 4; s++){
          var a = prev.seats[s], b = m.seats[s], v = hkoV(s);
          if (!b.isBot && a.connected && !b.connected && v) toast(HK_NAMES[v] + " قطع شد؛ تا برگشتنش ربات جایش بازی می‌کند");
          else if (!b.isBot && !a.connected && b.connected && v) toast(HK_NAMES[v] + " برگشت");
          if (!b.isBot && !a.forfeited && b.forfeited && v) toast(HK_NAMES[v] + " از بازی خارج شد؛ ربات جایش بازی می‌کند");
          if (v === 0 && !a.auto && b.auto && !b.forfeited && b.connected) toast("چند نوبت بازی نکردی؛ ربات جایت بازی می‌کند. با زدن یک کارت دوباره خودت بازی کن");
        }
      }

      /* ---- the ace draw (hand 1): the server fixed the cards, we stage them ---- */
      function hkoStartAce(m){
        hkoClearAce();
        HK.phase = "ace"; HK.busy = true; HKO.aceData = m.ace;
        $("hkAceSub").textContent = "پخش از «" + HK_NAMES[hkoV(m.ace.start)] + "» شروع می‌شود؛ اولین آس حاکم را مشخص می‌کند.";
        $("hkAceRace").classList.add("show");
        hkRenderTrick(null); hkScrollToTable();
        hkStatus("هر ۴ بازیکن واقعی حاضرند. اول حاکمِ دست اول مشخص می‌شود: جلوی هر بازیکن یک کارت می‌آید تا اولین آس.");
        var ace = m.ace, elapsed = Math.max(0, ace.totalMs - m.msLeft);
        ace.seq.forEach(function(e, i){
          var at = ace.introMs + i * ace.stepMs - elapsed;
          if (at <= -ace.stepMs){ hkoAceCard(i, true); return; }
          HKO.aceT.push(setTimeout(function(){ if (HKO.on && HK.phase === "ace") hkoAceCard(i, false); }, Math.max(0, at)));
        });
      }
      function hkoAceCard(i, quiet){
        var ace = HKO.aceData; if (!ace) return;
        var e = ace.seq[i], p = hkoV(e.seat), card = e.card, last = i === ace.seq.length - 1;
        var el = cardEl(card); el.classList.add("tiny");
        $("acePile" + p).appendChild(el);
        if (!quiet) hkCardLandSound(p, 480);
        $("hkAceSub").textContent = "کارت " + faNum(i + 1) + " از ۵۲ — «" + HK_NAMES[p] + "»: " + rankTxt(card.r) + " " + SUIT_SYM[card.s] + (last ? "" : " · آس هنوز نیامده");
        if (!last) return;
        el.classList.add("ace-hit");
        if (!quiet) SFX.ace();
        var center = $("hkAceCenter");
        center.innerHTML = "اولین آس آمد! <b>" + hkHakemTxt(p) + "</b> ♠";
        center.classList.add("show");
        hkStatus("پخش کارت متوقف شد — کارت " + faNum(i + 1) + "ام، <b>اولین آس</b> بازی بود و به <b>" + HK_NAMES[p] + "</b> رسید؛ پس <b>" + hkHakemTxt(p) + "</b>. حالا دست اول شروع می‌شود.");
      }

      /* ---- a new hand: first 5 cards, the hakem names the trump ---- */
      function hkoStartHand(m){
        hkoClearAce();
        HK.phase = "trump"; HK.busy = true; HK.handNo = m.handNo;
        HK.tricksUs = 0; HK.tricksThem = 0; HK.trick = []; HK.trump = null; HK.lastTrick = null;
        HKO.claimPending = false; HKO.turnKey = ""; HKO.sentId = 0;
        $("hkBanner").classList.remove("show"); $("hkTrumpPick").classList.remove("show");
        hkMemReset(); hkRenderTrick(null);
        HK.hands = [[],[],[],[]]; hkoHands(m);
        hkRender();
        SFX.deal(20); hkDealFx(5); hkCrownFx(HK.hakem); hkScrollToTable();
        var howTxt = HK.hakemHow === "moved" ? "تیم حاکم دست قبل را باخت، پس حاکمی پادساعتگرد به نفر سمت راستش رسید"
          : HK.hakemHow === "stayed" ? "تیم حاکم دست قبل را برد، پس حاکم سر جایش ماند"
          : "در پخش کارتِ ابتدای مسابقه اولین آس را گرفت و حاکم شد";
        var auto = m.seats[m.hakem].auto;
        if (!auto) hkoTimer(HK.hakem, m.msLeft, m.timing.trumpMs);
        if (HK.hakem === 0){
          hkStatus("دست " + faNum(HK.handNo) + " — <b>تو حاکم این دست شدی</b> (" + howTxt + "). این ۵ کارت اول توست؛ از روی همین‌ها خال حکم را انتخاب کن.");
          hkShowTrumpPick();
        } else {
          hkStatus("دست " + faNum(HK.handNo) + " — <b>" + hkHakemTxt(HK.hakem) + "</b> (" + howTxt + "). ۵ کارت اولش را گرفته و دارد از روی آن‌ها خال حکم را انتخاب می‌کند…");
        }
      }
      function hkoDeal(m){
        hkStopTimer();
        $("hkTrumpPick").classList.remove("show"); $("hkTrumpPickTitle").textContent = "";
        HK.trump = m.trump; HK.phase = "deal2"; HK.busy = true; HK.handNo = m.handNo;
        hkoHands(m);
        hkRender();
        hkTrumpReveal(m.trump);
        hkStatus("حکم این دست: <b>" + SUIT_FA[m.trump] + " " + SUIT_SYM[m.trump] + "</b> — حالا بقیه‌ی کارت‌ها پخش می‌شود…");
        if (HK.hakem !== 0) hkSay(HK.hakem, "حکم " + SUIT_FA[m.trump] + (HK.hakem === 2 ? " 👌" : " 😏"), 2200);
        SFX.deal(24); hkDealFx(8);
      }

      /* ---- the play: every new card the server accepted ---- */
      function hkoPlay(m, fresh){
        var myTeam = m.mySeat % 2;
        if (fresh){
          HK.phase = "play"; HK.trump = m.trump; HK.handNo = m.handNo;
          if (HK.trick.length === 0 && !HK.hands[0].length) HK.hands = [[],[],[],[]];
          HK.leader = hkoV(m.leader);
          if (!HKO.claimPending){ HK.tricksUs = m.tricks[myTeam]; HK.tricksThem = m.tricks[1 - myTeam]; }
          $("hkTrumpPick").classList.remove("show");
          setTimeout(function(){
            if (!HKO.on || HK.phase !== "play") return;
            var hand = $("hkHand0"); if (hand && hand.scrollIntoView) hand.scrollIntoView({ behavior: "smooth", block: "end" });
          }, 300);
        }
        hkoHands(m);
        var fresh4 = m.trick.filter(function(t){ return t.n > HKO.lastN; });
        fresh4.forEach(function(t){ HKO.lastN = t.n; hkoPlayCard(hkoV(t.seat), t.card); });
        /* the trick is complete: claim it, sweep it, the server clears it later */
        if (m.trickWinner >= 0 && m.trick.length === 4 && HKO.claimedN !== m.trick[3].n){
          HKO.claimedN = m.trick[3].n; hkoClaim(m);
        }
        /* the server cleared the finished trick: the new count is final */
        if (!m.trick.length && HK.trick.length){
          HKO.claimPending = false; HK.trick = []; hkRenderTrick(null);
        }
        if (!HKO.claimPending && m.trickWinner < 0){ HK.tricksUs = m.tricks[myTeam]; HK.tricksThem = m.tricks[1 - myTeam]; }
        if (m.turn >= 0) HK.leader = HK.leader;
        HK.turn = m.turn >= 0 ? hkoV(m.turn) : HK.turn;
        var iSent = HKO.sentId && m.turn === m.mySeat && m.hand.some(function(c){ return c.id === HKO.sentId; });
        if (!iSent) HKO.sentId = 0;
        HK.busy = (m.turn < 0) || (m.turn !== m.mySeat) || !!iSent;
        var key = m.handNo + ":" + m.playSeq + ":" + m.turn;
        if (m.turn >= 0 && key !== HKO.turnKey){
          HKO.turnKey = key;
          if (!m.seats[m.turn].auto) hkoTimer(hkoV(m.turn), m.msLeft, m.timing.turnMs); else hkStopTimer();
          if (m.turn === m.mySeat){ hkStatus("نوبت توست؛ یک کارت بازی کن."); SFX.turn(); }
          else hkStatus("نوبت <b>" + HK_NAMES[hkoV(m.turn)] + "</b> است…");
        } else if (m.turn < 0 && m.trickWinner < 0 && !m.trick.length){ /* between tricks */ }
      }
      function hkoPlayCard(p, card){
        hkRemember(p, card);
        HK.trick.push({ p: p, card: card });
        var info = hkCardPower(p, card);
        hkFxMap[card.id] = info;
        var gg = HKO.gen, hitMs = (HK_THROW[info.lvl] || HK_THROW[1])[1];
        if (!HK_FX_ON) hitMs = 430;
        setTimeout(function(){ if (gg === HKO.gen) hkImpact(p, card, info); }, hitMs);
        hkRenderTrick(null);
      }
      function hkoClaim(m){
        var myTeam = m.mySeat % 2, w = hkoV(m.trickWinner), mine = (m.trickWinner % 2) === myTeam;
        HKO.claimPending = true;
        HK.lastTrick = { cards: HK.trick.slice(), winner: w };
        hkoLater(function(){
          if (mine) HK.tricksUs++; else HK.tricksThem++;
          hkToast(mine ? "us" : "them", (w === 0 ? "تو" : HK_NAMES[w]) + " دست را برد");
          hkRenderTrick(w); hkRender();
          hkClaimFx(w, HK.tricksUs >= 7 || HK.tricksThem >= 7);
        }, 620);
        hkoLater(function(){ SFX.sweep(w); hkCollectTrick(w); }, 1380);
      }

      /* ---- end of a hand / of the match ---- */
      function hkoHandEnd(m){
        hkStopTimer(); hkHeatStop();
        var myTeam = m.mySeat % 2, h = m.handResults[m.handResults.length - 1];
        if (!h) return;
        var usWon = h.winTeam === myTeam, kot = h.kot, pts = h.pts;
        HK.phase = "between"; HK.busy = true; HKO.claimPending = false;
        HK.tricksUs = h.tricks[myTeam]; HK.tricksThem = h.tricks[1 - myTeam];
        hkRender();
        if (kot && HK_FX_ON){
          SFX.kot(usWon); hkShake(3); hkFlash(usWon ? "win" : "lose");
          hkCallout((usWon ? "کُت! 💥" : "کُت شدید! 😱") + " +" + faNum(pts) + " امتیاز", usWon ? "win" : "lose");
        }
        if (usWon) SFX.handWin(kot); else SFX.handLose();
        if (usWon && kot) hkConfetti(2600);
        var title = usWon ? "دست " + faNum(h.n) + " را تیم شما برد" : "دست " + faNum(h.n) + " را حریف برد";
        var text = "نتیجه این دست: <b>" + faNum(HK.tricksUs) + " — " + faNum(HK.tricksThem) + "</b>" + (kot ? " · <b>کُت! +" + faNum(pts) + " امتیاز</b>" : " · +" + faNum(pts) + " امتیاز") +
          "<br>امتیاز مسابقه تا اینجا: شما <b>" + faNum(HK.handsUs) + "</b> · حریف <b>" + faNum(HK.handsThem) + "</b>";
        var tied = HK.handsUs === HK.handsThem;
        if (h.n >= 7 && !tied){ hkShowBanner(title, text, false); return; }
        var nx = HK.nextHakem;
        var nextTxt = HK.hakemHow === "moved"
          ? "<br>دست بعد: " + (nx === 0 ? "<b>تو حاکم دست بعد می‌شوی</b>" : "<b>" + HK_NAMES[nx] + "</b> حاکم دست بعد می‌شود") + " (نفر سمت راست حاکم)."
          : "<br>دست بعد: " + (nx === 0 ? "<b>تو دوباره حاکمی</b>" : "<b>" + HK_NAMES[nx] + "</b> دوباره حاکم است") + ".";
        var tieTxt = (h.n >= 7 && tied) ? "<br><b>امتیازها برابر است؛ دست اضافه برای تعیین برنده بازی می‌شود.</b>" : "";
        hkShowBanner(title, text + tieTxt + nextTxt + "<br>دست بعد خودکار شروع می‌شود…", false);
      }
      function hkoResultText(m, usWon){
        var r = m.result, sc = "نتیجه نهایی مسابقه (امتیاز): شما <b>" + faNum(HK.handsUs) + "</b> · حریف <b>" + faNum(HK.handsThem) + "</b>";
        if (m.free) return sc + "<br>این بازی دوستانه و رایگان بود؛ سکه‌ای جابه‌جا نشد.";
        if (!r.settled) return sc + "<br>در حال ثبت نتیجه…";
        if (usWon && r.myDelta > 0) return sc + "<br>مبلغ <b>" + fmtUsd(m.stake * 2) + "</b> به موجودی اضافه شد (سود خالص: " + fmtUsd(r.myDelta) + ").";
        if (usWon) return sc + "<br>شرط به حسابت برگشت.";
        return sc + "<br>شرط <b>" + fmtUsd(m.stake) + "</b> از دست رفت. مسابقه بعدی جبرانش کن.";
      }
      function hkoMatchEnd(m, fresh){
        var myTeam = m.mySeat % 2, usWon = m.result.winnerTeam === myTeam;
        if (fresh){
          hkStopTimer(); hkHeatStop();
          HK.phase = "done"; HK.busy = true; HKO.claimPending = false;
          HK.handsUs = m.result.points[myTeam]; HK.handsThem = m.result.points[1 - myTeam];
          if (usWon){ SFX.matchWin(); hkConfetti(4200); } else SFX.matchLose();
          hkStatus(usWon ? "مسابقه تمام شد و تیم شما <b>" + faNum(HK.handsUs) + " به " + faNum(HK.handsThem) + "</b> برد."
                         : "مسابقه تمام شد؛ حریف <b>" + faNum(HK.handsThem) + " به " + faNum(HK.handsUs) + "</b> برد.");
          $("hkBannerBtn").textContent = "بازگشت به لابی";
        }
        hkShowBanner(usWon ? "🏆 مسابقه را بردید!" : "مسابقه را حریف برد", hkoResultText(m, usWon), true);
        HK.matchActive = false;   /* the exit button goes away; the banner button returns to the lobby */
      }

      /* ---- clocks (display only: the server enforces every one of them) ---- */
      function hkoTimer(p, msLeft, dur){
        hkStopTimer();
        var token = ++HK.timerToken;
        HK.timerPlayer = p; HK.timerDur = dur; HK.timerDeadline = Date.now() + msLeft;
        hkPaintTimer(msLeft, p);
        HK.timerId = setInterval(function(){
          if (HK.timerToken !== token) return;
          var left = HK.timerDeadline - Date.now();
          if (left <= 0){ hkStopTimer(); return; }
          hkPaintTimer(left, p);
        }, 100);
      }

      /* ---------- leaving ---------- */
      function hkoExitCopy(){
        var ul = $("hkExitList"); if (!ul) return;
        if (HK._exitDefault == null) HK._exitDefault = ul.innerHTML;
        if (!HK.online || !HKO.st){ ul.innerHTML = HK._exitDefault; return; }
        var m = HKO.st, li = function(t){ return "<li>" + t + "</li>"; };
        if (m.free) ul.innerHTML = li("این بازی دوستانه و رایگان است؛ خروج سکه‌ای کم نمی‌کند و امتیاز منفی هم ندارد.") +
          li("برای اینکه بازی دوستانت ناتمام نماند، <b>یک ربات جای تو می‌نشیند</b> و تا پایان ادامه می‌دهد.");
        else if (m.priv) ul.innerHTML = li("این بازی با شرط " + fmtUsd(m.stake) + " است؛ خروج برایت <b>باخت</b> حساب می‌شود و شرط برنمی‌گردد.") +
          li("<b>یک ربات جای تو می‌نشیند</b> و بازی سه نفر دیگر را تا پایان ادامه می‌دهد.");
        else ul.innerHTML = li("خروج وسط مسابقه برایت <b>یک امتیاز منفی</b> ثبت می‌کند — <b>۵۰ امتیاز از سطحت کم می‌شود</b>.") +
          li("این مسابقه برای تو <b>باخت</b> حساب می‌شود و شرط " + fmtUsd(m.stake) + " برنمی‌گردد.") +
          li("<b>یک ربات جای تو می‌نشیند</b> و بازی سه بازیکن دیگر را تا پایان ادامه می‌دهد.");
      }
      function hkoConfirmLeave(){
        var m = HKO.st;
        hkoSend({ type: "hokm_leave" });
        toast(m && m.free ? "از بازی دوستانه خارج شدی" : "از مسابقه خارج شدی؛ ربات جای تو بازی را ادامه می‌دهد");
        hkoEnd();
        showView("games");
      }

      /* ---------- socket messages (plo-client forwards every message here) ---------- */
      window.hokmOnWs = function(m){
        switch (m.type){
          case "hokm_lobby": HKO.lobby = m.lobbies || []; hkoRenderLobby(); break;
          case "hokm_queued": HKO.queued = true; HKO.queueStake = m.stake; hkoRenderLobby(); toast("در صف حکم آنلاین هستی؛ وقتی ۴ نفر شدیم شروع می‌شود"); break;
          case "hokm_dequeued": HKO.queued = false; hkoRenderLobby(); break;
          case "hokm_room":
            HKO.room = m.room || null;
            if (m.reason === "expired") toast("اتاق دوستانه منقضی شد؛ دوباره بساز");
            else if (m.reason === "broke") toast("موجودی‌ات برای شرط این اتاق کافی نیست");
            hkoRenderLobby(); break;
          case "hokm_state":
            if (typeof m.coins === "number" && typeof pkCoins === "function") pkCoins(m.coins);
            hkoOnState(m.match); break;
          case "authed":
            if (HKO.queued){ HKO.queued = false; hkoRenderLobby(); toast("اتصال دوباره برقرار شد؛ دوباره وارد صف شو"); }
            hkoSend({ type: "hokm_lobby" });
            if (HKO.pendingCode){
              var code = HKO.pendingCode; HKO.pendingCode = null;
              try { showView("hokm"); } catch (e) {}
              toast("در حال ورود به اتاق دوستت…");
              hkoSend({ type: "hokm_join_room", code: code });
            }
            break;
          case "error": if (HKO.on){ HKO.sentId = 0; } break;
        }
      };
      hkRender();
      hkShowLobby();   /* idle on load: the lobby shows, the table waits */
      hkoRenderLobby();
