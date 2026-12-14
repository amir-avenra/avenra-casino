/* ================= TRADING RACE (binary options, 1v1) =================
   Server-authoritative: the server owns the BTC price, entries, the 60s
   expiry and scoring. This client only renders state, draws the chart and
   sends intents. Shell globals used (same as nardi): pkSend, pkCoins,
   balance, fmtUsd, faNum, toast, showView. */
(function () {
  "use strict";
  var $q = function (id) { return document.getElementById(id); };
  function fa(n) { return (typeof faNum === "function") ? faNum(n) : String(n); }
  function usd(c) { return (typeof fmtUsd === "function") ? fmtUsd(c) : ("$" + (c / 100).toFixed(2)); }
  function bal() { return (typeof balance === "number") ? balance : 0; }
  function tToast(t) { if (typeof toast === "function") toast(t); }
  function tSend(o) { return (typeof pkSend === "function") ? pkSend(o) : false; }
  var REDUCED = false;
  try { REDUCED = window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch (e) {}

  /* ---------- prefs / sound / haptics ---------- */
  var soundOn = true;
  try { soundOn = localStorage.getItem("tr_sound") !== "0"; } catch (e) {}
  var actx = null;
  function ctx() {
    if (!actx) { try { actx = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { actx = null; } }
    if (actx && actx.state === "suspended") { try { actx.resume(); } catch (e) {} }
    return actx;
  }
  function tone(f0, f1, dur, type, vol, delay) {
    var a = ctx(); if (!a) return;
    try {
      var t = a.currentTime + (delay || 0), o = a.createOscillator(), g = a.createGain();
      o.type = type || "triangle";
      o.frequency.setValueAtTime(f0, t);
      o.frequency.exponentialRampToValueAtTime(Math.max(35, f1 || f0), t + dur);
      g.gain.setValueAtTime(vol || 0.14, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g); g.connect(a.destination); o.start(t); o.stop(t + dur + 0.03);
    } catch (e) {}
  }
  var SFX = {
    tick: function () { tone(880, 880, 0.045, "sine", 0.07); },
    count: function () { tone(1180, 1180, 0.05, "sine", 0.09); },
    start: function () { tone(523, 784, 0.16, "triangle", 0.15); tone(784, 1047, 0.2, "triangle", 0.13, 0.1); },
    enterUp: function () { tone(494, 988, 0.18, "triangle", 0.17); tone(988, 1319, 0.14, "sine", 0.1, 0.09); },
    enterDown: function () { tone(740, 370, 0.18, "triangle", 0.17); tone(370, 262, 0.14, "sine", 0.1, 0.09); },
    win: function () { [784, 988, 1175, 1568].forEach(function (f, i) { tone(f, f, 0.2, "triangle", 0.15, i * 0.08); }); },
    lose: function () { tone(220, 82, 0.34, "sine", 0.22); tone(165, 65, 0.3, "triangle", 0.12, 0.05); },
    voidS: function () { tone(587, 587, 0.12, "sine", 0.11); tone(587, 587, 0.12, "sine", 0.09, 0.16); },
    opp: function () { tone(392, 330, 0.16, "triangle", 0.09); },
    matchWin: function () { [523, 659, 784, 1047, 1319, 1568].forEach(function (f, i) { tone(f, f, 0.3, "triangle", 0.16, i * 0.11); }); },
    matchLose: function () { [494, 415, 349, 262].forEach(function (f, i) { tone(f, f * 0.94, 0.3, "triangle", 0.13, i * 0.15); }); }
  };
  function sfx(name) { if (soundOn && SFX[name]) { try { SFX[name](); } catch (e) {} } }
  function haptic(kind) {
    try {
      var h = window.Telegram && Telegram.WebApp && Telegram.WebApp.HapticFeedback;
      if (h) { if (kind === "ok") h.notificationOccurred("success"); else if (kind === "bad") h.notificationOccurred("error"); else h.impactOccurred("light"); }
    } catch (e) {}
  }

  /* ---------- state ---------- */
  var CFG = { mode: "online", stake: 25, difficulty: "medium" };
  try {
    var sm = localStorage.getItem("tr_mode"); if (sm === "online" || sm === "friend" || sm === "bot") CFG.mode = sm;
    var ss = +localStorage.getItem("tr_stake");
    if (ss === 10 || ss === 25 || ss === 50) CFG.stake = ss;
    else if (ss === 0 && CFG.mode === "bot") CFG.stake = 0; // free practice is bot-only
    var sd = localStorage.getItem("tr_diff");
    if (sd === "easy" || sd === "medium" || sd === "hard") CFG.difficulty = sd;
  } catch (e) {}
  var S = {
    lobbies: [], price: 0, fresh: false, queued: false, queueStake: 0, room: null,
    match: null, pendingCode: null, authed: false, lobbySeen: false, inView: false,
    enterPending: false, enterTimer: 0, resultDismissedFor: null, resignArmAt: 0, backArmAt: 0
  };
  var PREV = { matchId: null, myResolvedAt: 0, oppPoints: 0, finishedId: null, countSec: -1 };
  // Invite link: https://t.me/<bot>?startapp=tr_ABC123 reaches us as start_param.
  (function () {
    try {
      var tg = window.Telegram && window.Telegram.WebApp, p = (tg && tg.initDataUnsafe && tg.initDataUnsafe.start_param) || "";
      if (!p) {
        var q = new URLSearchParams(location.search); p = q.get("tgWebAppStartParam") || q.get("startapp") || "";
        if (!p && location.hash) { var hm = /tgWebAppStartParam=([^&]+)/.exec(location.hash); if (hm) p = decodeURIComponent(hm[1]); }
      }
      var mm = /^tr_([A-Za-z0-9]{6})$/.exec(p);
      if (mm) S.pendingCode = mm[1].toUpperCase();
    } catch (e) {}
  })();

  /* ---------- formatting ---------- */
  function fmtPrice(p) {
    if (!p || !isFinite(p)) return "—";
    return "$" + p.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function fmtAxis(p) { return p.toLocaleString("en-US", { maximumFractionDigits: 0 }); }
  function myP() { return S.match ? S.match.players[S.match.myIdx] : null; }
  function oppP() { return S.match ? S.match.players[1 - S.match.myIdx] : null; }
  // S.fresh is the live value: trade_price updates it tick by tick and
  // trade_state re-seeds it from match.feedFresh on every sync.
  function feedFresh() { return S.fresh; }
  function setStatus(t) { $q("trStatus").textContent = t; }

  /* ---------- chart data ---------- */
  var CH = {
    candles: [], disp: 0, target: 0, dMin: 0, dMax: 0, raf: 0, lastT: 0,
    w: 0, h: 0, dpr: 1, bgGrad: null, areaGrad: null, stars: []
  };
  (function () { // deterministic starfield for the deep-space backdrop
    var seed = 1234567;
    function rnd() { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }
    for (var i = 0; i < 70; i++) CH.stars.push({ x: rnd(), y: rnd(), r: 0.6 + rnd() * 1.3, ph: rnd() * 6.28 });
  })();
  function setCandles(arr) {
    if (!Array.isArray(arr) || !arr.length) return;
    var out = [];
    arr.forEach(function (c) {
      if (c && isFinite(c.t) && isFinite(c.o) && isFinite(c.h) && isFinite(c.l) && isFinite(c.c) && c.c > 0)
        out.push({ t: +c.t, o: +c.o, h: +c.h, l: +c.l, c: +c.c });
    });
    if (!out.length) return;
    out.sort(function (a, b) { return a.t - b.t; });
    CH.candles = out.slice(-120);
    if (!CH.disp) { CH.disp = CH.target = CH.candles[CH.candles.length - 1].c; }
  }
  function setPrice(p, ts, fresh) {
    if (typeof fresh === "boolean") S.fresh = fresh;
    if (!p || !isFinite(p) || p <= 0) return;
    S.price = p; CH.target = p;
    if (!CH.disp) CH.disp = p;
    var t = (ts && isFinite(ts)) ? ts : Date.now();
    var minute = Math.floor(t / 60000) * 60000;
    var last = CH.candles[CH.candles.length - 1];
    if (!last || last.t < minute) {
      CH.candles.push({ t: minute, o: p, h: p, l: p, c: p });
      if (CH.candles.length > 120) CH.candles.splice(0, CH.candles.length - 120);
    } else if (last.t === minute) {
      last.c = p; if (p > last.h) last.h = p; if (p < last.l) last.l = p;
    }
  }
  function change1m() {
    var n = CH.candles.length;
    if (!n || !S.price) return null;
    var ref = n >= 2 ? CH.candles[n - 2].c : CH.candles[n - 1].o;
    if (!ref) return null;
    return (S.price - ref) / ref * 100;
  }

  /* ---------- setup rendering ---------- */
  function renderSetup() {
    var inMatch = !!S.match && S.resultDismissedFor !== S.match.matchId;
    $q("trSetup").hidden = inMatch;
    $q("trArena").hidden = !inMatch;
    $q("trBal").textContent = usd(bal());
    $q("trSetupPrice").textContent = fmtPrice(S.price);
    $q("trSetupDot").className = "tr-dot" + (S.fresh ? "" : " down");
    [].forEach.call($q("trMode").children, function (b) {
      b.classList.toggle("sel", b.getAttribute("data-mode") === CFG.mode);
      b.disabled = S.queued || !!S.room;
    });
    [].forEach.call($q("trBets").children, function (b) {
      b.classList.toggle("sel", +b.getAttribute("data-bet") === CFG.stake);
      b.disabled = S.queued || !!S.room;
      if (+b.getAttribute("data-bet") === 0) b.hidden = CFG.mode !== "bot";
    });
    [].forEach.call($q("trDiff").children, function (b) {
      b.classList.toggle("sel", b.getAttribute("data-diff") === CFG.difficulty);
      b.disabled = S.queued || !!S.room;
    });
    var onl = CFG.mode === "online", bot = CFG.mode === "bot";
    $q("trOnlInfo").hidden = !onl;
    $q("trBotInfo").hidden = !bot;
    $q("trFriend").hidden = onl || bot;
    $q("trStartBtn").parentNode.hidden = !(onl || bot);
    if (onl) {
      var l = null;
      S.lobbies.forEach(function (x) { if (x.stake === CFG.stake) l = x; });
      $q("trOnlLine").textContent = l
        ? (fa(l.waiting || 0) + " نفر منتظر · " + fa(l.playing || 0) + " مسابقه در جریان — پات " + usd(CFG.stake * 2))
        : ("پات " + usd(CFG.stake * 2) + " — برنده همه‌اش را می‌برد");
      $q("trQueue").hidden = !S.queued;
      $q("trQueueTxt").textContent = "در انتظار حریف برای شرط " + usd(S.queueStake || CFG.stake) + "…";
      var btn = $q("trStartBtn");
      btn.disabled = bal() < CFG.stake || S.queued;
      btn.textContent = bal() < CFG.stake ? "موجودی کافی نیست" : (S.queued ? "در حال جستجو…" : "پیدا کردن حریف");
    } else if (bot) {
      var bbtn = $q("trStartBtn");
      bbtn.disabled = bal() < CFG.stake;
      bbtn.textContent = bal() < CFG.stake ? "موجودی کافی نیست"
        : (CFG.stake === 0 ? "شروع بازی تمرینی با ربات" : "شروع بازی با ربات · پات " + usd(CFG.stake * 2));
    } else {
      renderRoom();
      $q("trRoomCreate").disabled = bal() < CFG.stake;
      $q("trRoomCreate").textContent = bal() < CFG.stake ? "موجودی کافی نیست" : "ساخت اتاق و دعوت دوست";
    }
  }
  function renderRoom() {
    var r = S.room;
    $q("trFrNew").hidden = !!r;
    $q("trRoom").hidden = !r;
    if (!r) return;
    $q("trRoomStake").textContent = usd(r.stake);
    $q("trRoomCode").textContent = r.code;
    $q("trRoomCopyLink").hidden = !r.inviteUrl;
    paintRoomClock();
  }
  function paintRoomClock() {
    var r = S.room; if (!r) return;
    var left = Math.max(0, Math.ceil((r.deadline - Date.now()) / 1000));
    $q("trRoomTxt").textContent = "در انتظار دوستت… " + fa(Math.floor(left / 60)) + ":" + (left % 60 < 10 ? "۰" : "") + fa(left % 60);
  }
  function copyText(t) {
    function fb() {
      try {
        var ta = document.createElement("textarea"); ta.value = t;
        ta.style.cssText = "position:fixed;opacity:0;top:0;left:0";
        document.body.appendChild(ta); ta.focus(); ta.select();
        var ok = document.execCommand("copy"); ta.remove(); return ok;
      } catch (e) { return false; }
    }
    return new Promise(function (res) {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(t).then(function () { res(true); }, function () { res(fb()); });
          return;
        }
      } catch (e) {}
      res(fb());
    });
  }
  function shareInvite() {
    var r = S.room; if (!r) return;
    var text = "بیا مسابقه ترید بازی کنیم! 📈 شرط هر نفر " + usd(r.stake) + (r.inviteUrl ? "" : " — کد اتاق: " + r.code);
    var tg = window.Telegram && window.Telegram.WebApp;
    if (r.inviteUrl) {
      if (tg && typeof tg.openTelegramLink === "function") {
        tg.openTelegramLink("https://t.me/share/url?url=" + encodeURIComponent(r.inviteUrl) + "&text=" + encodeURIComponent(text));
        return;
      }
      if (navigator.share) { navigator.share({ text: text, url: r.inviteUrl }).catch(function () {}); return; }
    }
    copyText(r.inviteUrl ? text + "\n" + r.inviteUrl : text).then(function (ok) {
      tToast(ok ? (r.inviteUrl ? "لینک دعوت کپی شد" : "متن دعوت با کد کپی شد") : "کپی نشد؛ کد را دستی بفرست: " + r.code);
    });
  }

  /* ---------- arena rendering ---------- */
  function pips(el, points, target) {
    el.innerHTML = "";
    for (var i = 0; i < target; i++) {
      var s = document.createElement("span");
      s.className = "tr-pip" + (i < points ? " on" : "");
      el.appendChild(s);
    }
  }
  function playerStatus(p, isMe, now) {
    if (!p) return "—";
    if (p.connected === false) return "قطع شده…";
    if (p.open && p.open.expiresAt) {
      var sec = Math.max(0, Math.ceil((p.open.expiresAt - now) / 1000));
      return isMe ? "در معامله…" : ("در معامله · " + fa(sec) + " ثانیه مانده");
    }
    return "در حال تحلیل…";
  }
  function renderArena() {
    var m = S.match; if (!m) return;
    var me = myP(), opp = oppP(), now = Date.now(), target = m.target || 3;
    $q("trOppName").textContent = (opp && opp.name) || "حریف";
    $q("trMeName").textContent = (me && me.name) || "تو";
    var oppAv = $q("trOppAv");
    oppAv.textContent = opp && opp.isBot ? "🤖" : (((opp && opp.name) || "؟").trim().charAt(0) || "؟");
    oppAv.classList.toggle("bot", !!(opp && opp.isBot));
    pips($q("trOppPips"), opp ? opp.points || 0 : 0, target);
    pips($q("trMePips"), me ? me.points || 0 : 0, target);
    $q("trPot").textContent = usd(m.pot != null ? m.pot : m.stake * 2);
    $q("trStakeTxt").textContent = m.stake ? ("شرط هر نفر " + usd(m.stake)) : "بازی تمرینی رایگان";
    paintStatuses(now);
    paintPriceHead();
    paintFeed();
    paintEntry();
    paintHistory();
    paintButtons();
    paintResult();
    paintCountdown(now);
  }
  function paintStatuses(now) {
    var me = myP(), opp = oppP();
    var os = $q("trOppStatus"), ms = $q("trMeStatus");
    os.textContent = playerStatus(opp, false, now);
    os.className = opp && opp.open ? "hot" : "";
    ms.textContent = playerStatus(me, true, now);
    ms.className = me && me.open ? "hot" : "";
  }
  function paintPriceHead() {
    $q("trPrice").textContent = fmtPrice(S.price);
    var ch = change1m(), el = $q("trChange");
    if (ch == null) { el.textContent = "—"; el.className = "tr-change"; }
    else {
      el.textContent = (ch >= 0 ? "▲ +" : "▼ ") + ch.toFixed(3) + "% · 1m";
      el.className = "tr-change " + (ch >= 0 ? "up" : "down");
    }
  }
  function paintFeed() {
    var fresh = feedFresh();
    $q("trFeedBanner").hidden = fresh;
    $q("trFeedDot").className = "tr-dot" + (fresh ? "" : " down");
    var chip = $q("trFeedDot").parentNode;
    if (chip) chip.classList.toggle("down", !fresh);
  }
  function canEnter() {
    var m = S.match, me = myP();
    return !!m && m.phase === "playing" && !!me && !me.open && feedFresh() && !S.enterPending;
  }
  function paintButtons() {
    var ok = canEnter();
    $q("trUpBtn").disabled = !ok;
    $q("trDownBtn").disabled = !ok;
    var m = S.match;
    $q("trResignBtn").disabled = !m || m.phase !== "playing";
  }
  function paintEntry() {
    var me = myP(), wrap = $q("trCountWrap");
    if (!me || !me.open) {
      wrap.hidden = true;
      $q("trArena").classList.remove("win", "lose");
      return;
    }
    wrap.hidden = false;
    var up = me.open.dir === "up";
    var info = $q("trEntryInfo");
    info.innerHTML = "";
    var a = document.createElement("span");
    a.className = up ? "up" : "down";
    a.textContent = up ? "▲ بالا" : "▼ پایین";
    info.appendChild(a);
    info.appendChild(document.createTextNode(" · ورود در "));
    var b = document.createElement("b");
    b.setAttribute("dir", "ltr");
    b.textContent = fmtPrice(me.open.entryPrice);
    info.appendChild(b);
    paintDiff();
  }
  function paintDiff() {
    var me = myP(), el = $q("trDiff"), arena = $q("trArena");
    if (!me || !me.open || !S.price) { el.textContent = "—"; el.className = "tr-diff"; return; }
    var entry = me.open.entryPrice, diff = S.price - entry;
    var pct = entry ? diff / entry * 100 : 0;
    var winning = me.open.dir === "up" ? diff > 0 : diff < 0;
    var flat = diff === 0;
    el.textContent = (diff >= 0 ? "+" : "−") + "$" + Math.abs(diff).toFixed(2) +
      "  (" + (pct >= 0 ? "+" : "−") + Math.abs(pct).toFixed(3) + "%)" +
      (flat ? "" : winning ? "  ✓" : "  ✗");
    el.className = "tr-diff" + (flat ? "" : winning ? " win" : " lose");
    arena.classList.toggle("win", !flat && winning);
    arena.classList.toggle("lose", !flat && !winning);
  }
  function paintHistory() {
    var me = myP(), box = $q("trHist");
    box.innerHTML = "";
    var hist = (me && Array.isArray(me.history)) ? me.history : [];
    if (!hist.length) {
      var e = document.createElement("span");
      e.className = "tr-hist-empty"; e.textContent = "هنوز معامله‌ای نکردی";
      box.appendChild(e);
      return;
    }
    hist.slice(-10).forEach(function (h) {
      var c = document.createElement("span");
      var kind = h.result === "win" ? "win" : h.result === "lose" ? "lose" : "void";
      c.className = "tr-chip " + kind;
      c.textContent = (h.dir === "up" ? "▲" : "▼") + " " +
        (kind === "win" ? "✓" : kind === "lose" ? "✗" : "—");
      c.title = "ورود " + fmtPrice(h.entryPrice) + " ← خروج " + fmtPrice(h.exitPrice);
      box.appendChild(c);
    });
  }
  function paintCountdown(now) {
    var me = myP(), wrap = $q("trCountWrap");
    if (!me || !me.open || !me.open.expiresAt) { PREV.countSec = -1; return; }
    var total = (S.match && S.match.expiryMs) || 60000;
    var left = Math.max(0, me.open.expiresAt - now);
    var frac = Math.max(0, Math.min(1, left / total));
    $q("trRingFg").style.strokeDashoffset = String((150.8 * (1 - frac)).toFixed(1));
    $q("trCountFill").style.transform = "scaleX(" + frac.toFixed(3) + ")";
    var sec = Math.ceil(left / 1000);
    wrap.classList.toggle("urgent", left <= 10000 && left > 0);
    if (sec !== PREV.countSec) {
      PREV.countSec = sec;
      $q("trCountSec").textContent = fa(sec);
      if (S.inView && sec <= 5 && sec >= 1 && S.match && S.match.phase === "playing") sfx("count");
    }
  }
  function howText(m, won) {
    var how = (m.result && m.result.how) || "points";
    if (how === "resign") return won ? "حریف تسلیم شد." : "تسلیم شدی.";
    if (how === "left" || how === "disconnect" || how === "timeout")
      return won ? "حریف مسابقه را ترک کرد." : "از مسابقه خارج شدی.";
    return won ? "زودتر به " + fa(m.target || 3) + " امتیاز رسیدی. آفرین!" :
                 "حریف زودتر به " + fa(m.target || 3) + " امتیاز رسید.";
  }
  function paintResult() {
    var m = S.match, box = $q("trResult");
    if (!m || m.phase !== "finished" || S.resultDismissedFor === m.matchId) { box.hidden = true; return; }
    var won = m.winner === m.myIdx, me = myP(), opp = oppP();
    box.hidden = false;
    var t = $q("trResultTitle");
    t.textContent = won ? "🏆 بردی!" : "باختی";
    t.className = "tr-result-title " + (won ? "win" : "lose");
    var amt = $q("trResultAmt");
    var profit = won ? ((m.pot != null ? m.pot : m.stake * 2) - m.stake) : m.stake;
    amt.textContent = m.stake ? ((won ? "+" : "−") + usd(profit)) : "تمرینی رایگان";
    amt.className = "tr-result-amt " + (won ? "pos" : "neg");
    $q("trResultWhy").textContent = howText(m, won);
    $q("trResultScore").textContent =
      "امتیاز نهایی: تو " + fa(me ? me.points || 0 : 0) + " — " + fa(opp ? opp.points || 0 : 0) + " " +
      ((opp && opp.name) || "حریف") +
      (!m.stake ? " · بازی تمرینی" : m.vsBot ? " · بازی با ربات" : m.priv ? " · بازی دوستانه" : "");
    var again = $q("trAgainBtn");
    again.hidden = !!m.priv && !m.vsBot;
    again.disabled = bal() < m.stake;
    again.textContent = bal() < m.stake ? "موجودی کافی نیست" : "مسابقهٔ دوباره";
  }
  function dismissResult() {
    if (S.match) S.resultDismissedFor = S.match.matchId;
    S.match = null;
    PREV.matchId = null; PREV.finishedId = null; PREV.myResolvedAt = 0; PREV.oppPoints = 0;
    renderSetup();
    tSend({ type: "trade_lobby" });
  }

  /* ---------- canvas chart ---------- */
  var canvas = null, cctx = null;
  function resizeChart() {
    if (!canvas) return;
    var wrap = $q("trChartWrap");
    var w = wrap.clientWidth, h = wrap.clientHeight;
    if (!w || !h) return;
    if (w === CH.w && h === CH.h) return;
    CH.w = w; CH.h = h;
    CH.dpr = Math.min(2.5, window.devicePixelRatio || 1);
    canvas.width = Math.round(w * CH.dpr);
    canvas.height = Math.round(h * CH.dpr);
    cctx.setTransform(CH.dpr, 0, 0, CH.dpr, 0, 0);
    var g = cctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, "#1b1250"); g.addColorStop(0.55, "#120c38"); g.addColorStop(1, "#0a0722");
    CH.bgGrad = g;
    var ag = cctx.createLinearGradient(0, 0, 0, h);
    ag.addColorStop(0, "rgba(255,181,46,.28)"); ag.addColorStop(1, "rgba(255,181,46,0)");
    CH.areaGrad = ag;
  }
  function rr(x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    cctx.beginPath();
    cctx.moveTo(x + r, y);
    cctx.arcTo(x + w, y, x + w, y + h, r);
    cctx.arcTo(x + w, y + h, x, y + h, r);
    cctx.arcTo(x, y + h, x, y, r);
    cctx.arcTo(x, y, x + w, y, r);
    cctx.closePath();
  }
  function drawChart(now) {
    if (!cctx || !CH.w) return;
    var w = CH.w, h = CH.h, g = cctx;
    g.fillStyle = CH.bgGrad || "#120c38";
    g.fillRect(0, 0, w, h);
    // starfield + amber nebula glow (static radial, cheap)
    var neb = g.createRadialGradient(w * 0.78, -h * 0.25, 10, w * 0.78, -h * 0.25, h * 1.05);
    neb.addColorStop(0, "rgba(255,181,46,.20)"); neb.addColorStop(1, "rgba(255,181,46,0)");
    g.fillStyle = neb; g.fillRect(0, 0, w, h);
    g.fillStyle = "#cfc4ff";
    CH.stars.forEach(function (s) {
      var a = REDUCED ? 0.5 : 0.32 + 0.3 * (0.5 + 0.5 * Math.sin(now / 900 + s.ph));
      g.globalAlpha = a;
      g.beginPath(); g.arc(s.x * w, s.y * h, s.r, 0, 6.283); g.fill();
    });
    g.globalAlpha = 1;

    var padL = 6, axisW = 58, padT = 12, padB = 20;
    var plotW = w - padL - axisW, plotH = h - padT - padB, plotR = padL + plotW;
    var vis = CH.candles.slice(-40), n = vis.length;
    if (!n || !CH.disp) {
      g.fillStyle = "rgba(214,205,255,.65)";
      g.font = "700 13px system-ui, sans-serif";
      g.textAlign = "center";
      g.fillText(S.fresh ? "در حال دریافت قیمت…" : "اتصال قیمت قطع است", w / 2, h / 2);
      return;
    }
    var me = myP(), open = me && me.open && S.match && S.match.phase === "playing" ? me.open : null;
    // y scale (smoothed)
    var mn = Infinity, mx = -Infinity, i, c;
    for (i = 0; i < n; i++) { c = vis[i]; if (c.l < mn) mn = c.l; if (c.h > mx) mx = c.h; }
    if (open) { mn = Math.min(mn, open.entryPrice); mx = Math.max(mx, open.entryPrice); }
    mn = Math.min(mn, CH.disp); mx = Math.max(mx, CH.disp);
    var span = Math.max(mx - mn, CH.disp * 0.0006);
    var mid = (mx + mn) / 2;
    mn = mid - span * 0.62; mx = mid + span * 0.62;
    if (!CH.dMin || !CH.dMax) { CH.dMin = mn; CH.dMax = mx; }
    else { CH.dMin += (mn - CH.dMin) * 0.08; CH.dMax += (mx - CH.dMax) * 0.08; }
    function Y(p) { return padT + (CH.dMax - p) / (CH.dMax - CH.dMin) * plotH; }

    // dotted grid + axis labels
    g.font = "600 10px system-ui, sans-serif";
    g.textAlign = "left";
    for (i = 0; i <= 4; i++) {
      var p = CH.dMin + (CH.dMax - CH.dMin) * i / 4, y = Y(p);
      g.strokeStyle = "rgba(177,140,255,.16)";
      g.lineWidth = 1; g.setLineDash([2, 5]);
      g.beginPath(); g.moveTo(padL, y); g.lineTo(plotR, y); g.stroke();
      g.setLineDash([]);
      g.fillStyle = "rgba(199,189,240,.75)";
      g.fillText(fmtAxis(p), plotR + 6, y + 3);
    }
    var slot = plotW / 40;
    function X(idx) { return plotR - (n - idx) * slot + slot / 2; }
    // vertical guides + time labels every 10 candles
    g.textAlign = "center";
    for (i = 0; i < n; i++) {
      if ((n - 1 - i) % 10 !== 0) continue;
      var x = X(i);
      g.strokeStyle = "rgba(177,140,255,.10)"; g.setLineDash([2, 6]);
      g.beginPath(); g.moveTo(x, padT); g.lineTo(x, padT + plotH); g.stroke(); g.setLineDash([]);
      var d = new Date(vis[i].t);
      var lbl = (d.getHours() < 10 ? "0" : "") + d.getHours() + ":" + (d.getMinutes() < 10 ? "0" : "") + d.getMinutes();
      g.fillStyle = "rgba(199,189,240,.6)";
      g.fillText(lbl, x, h - 6);
    }
    // win / lose zones relative to entry + direction
    if (open) {
      var ey = Y(open.entryPrice), up = open.dir === "up";
      g.fillStyle = "rgba(46,230,168,.09)";
      if (up) g.fillRect(padL, padT, plotW, Math.max(0, ey - padT));
      else g.fillRect(padL, ey, plotW, Math.max(0, padT + plotH - ey));
      g.fillStyle = "rgba(255,93,115,.09)";
      if (up) g.fillRect(padL, ey, plotW, Math.max(0, padT + plotH - ey));
      else g.fillRect(padL, padT, plotW, Math.max(0, ey - padT));
      // entry moment marker
      var entryMinute = Math.floor((open.enteredAt || 0) / 60000) * 60000;
      for (i = 0; i < n; i++) {
        if (vis[i].t === entryMinute) {
          g.strokeStyle = "rgba(255,215,106,.45)"; g.setLineDash([3, 5]); g.lineWidth = 1;
          g.beginPath(); g.moveTo(X(i), padT); g.lineTo(X(i), padT + plotH); g.stroke(); g.setLineDash([]);
          g.fillStyle = "#ffd76a";
          g.beginPath(); g.arc(X(i), ey, 3.5, 0, 6.283); g.fill();
          break;
        }
      }
    }
    // area glow under the close-price line
    g.beginPath();
    for (i = 0; i < n; i++) {
      var cx = X(i), cy = Y(i === n - 1 ? CH.disp : vis[i].c);
      if (i === 0) g.moveTo(cx, cy); else g.lineTo(cx, cy);
    }
    var lastX = X(n - 1), lastY = Y(CH.disp);
    g.lineTo(lastX, padT + plotH); g.lineTo(X(0), padT + plotH); g.closePath();
    g.fillStyle = CH.areaGrad; g.fill();
    // candles: rounded, glowing (wide soft pass + bright body), mint/coral
    var bw = Math.max(3, slot * 0.62);
    for (i = 0; i < n; i++) {
      c = vis[i];
      var close = i === n - 1 ? CH.disp : c.c;
      var hi = Math.max(c.h, close), lo = Math.min(c.l, close);
      var isUp = close >= c.o;
      var col = isUp ? "#2ee6a8" : "#ff5d73";
      var x0 = X(i) - bw / 2;
      g.strokeStyle = col; g.globalAlpha = 0.75; g.lineWidth = 1.4;
      g.beginPath(); g.moveTo(X(i), Y(hi)); g.lineTo(X(i), Y(lo)); g.stroke();
      var yTop = Y(Math.max(c.o, close)), yBot = Y(Math.min(c.o, close));
      var bh = Math.max(2.5, yBot - yTop);
      g.globalAlpha = i === n - 1 ? 0.34 : 0.16;
      g.fillStyle = col;
      rr(x0 - 2, yTop - 2, bw + 4, bh + 4, 4); g.fill();
      g.globalAlpha = i === n - 1 ? 1 : 0.88;
      rr(x0, yTop, bw, bh, 3); g.fill();
      g.globalAlpha = 1;
    }
    // price line (soft pass + bright core)
    g.beginPath();
    for (i = 0; i < n; i++) {
      var px = X(i), py = Y(i === n - 1 ? CH.disp : vis[i].c);
      if (i === 0) g.moveTo(px, py); else g.lineTo(px, py);
    }
    g.strokeStyle = "rgba(255,181,46,.30)"; g.lineWidth = 5; g.lineJoin = "round"; g.stroke();
    g.strokeStyle = "#ffb52e"; g.lineWidth = 2; g.stroke();
    // entry line + tag
    if (open) {
      var ey2 = Y(open.entryPrice);
      g.strokeStyle = "#ffd76a"; g.lineWidth = 1.6; g.setLineDash([7, 5]);
      g.beginPath(); g.moveTo(padL, ey2); g.lineTo(plotR, ey2); g.stroke(); g.setLineDash([]);
      var tag = (open.dir === "up" ? "▲ " : "▼ ") + fmtPrice(open.entryPrice);
      g.font = "800 10.5px system-ui, sans-serif";
      var tw = g.measureText(tag).width + 14;
      var ty = Math.max(padT + 2, Math.min(padT + plotH - 20, ey2 - 22));
      g.fillStyle = "rgba(42,24,0,.88)";
      rr(padL + 4, ty, tw, 18, 9); g.fill();
      g.strokeStyle = "rgba(255,215,106,.8)"; g.lineWidth = 1; g.stroke();
      g.fillStyle = "#ffd76a"; g.textAlign = "left";
      g.fillText(tag, padL + 11, ty + 13);
    }
    // live dot + pulse ring (+ remaining-time arc while my trade is open)
    if (!REDUCED && S.fresh) {
      var ph = (now % 1400) / 1400;
      g.strokeStyle = "rgba(255,181,46," + (0.55 * (1 - ph)).toFixed(3) + ")";
      g.lineWidth = 2;
      g.beginPath(); g.arc(lastX, lastY, 6 + ph * 13, 0, 6.283); g.stroke();
    }
    if (open && open.expiresAt) {
      var total = (S.match && S.match.expiryMs) || 60000;
      var frac = Math.max(0, Math.min(1, (open.expiresAt - Date.now()) / total));
      var winning = open.dir === "up" ? CH.disp > open.entryPrice : CH.disp < open.entryPrice;
      g.strokeStyle = winning ? "#2ee6a8" : "#ff5d73";
      g.lineWidth = 3; g.lineCap = "round";
      g.beginPath(); g.arc(lastX, lastY, 10, -Math.PI / 2, -Math.PI / 2 + frac * 6.283); g.stroke();
      g.lineCap = "butt";
    }
    g.fillStyle = "#fff3d6";
    g.beginPath(); g.arc(lastX, lastY, 4.2, 0, 6.283); g.fill();
    g.strokeStyle = "#ffb52e"; g.lineWidth = 2; g.stroke();
    // last-price tag on the axis
    var ptag = fmtPrice(CH.disp);
    g.font = "800 10.5px system-ui, sans-serif";
    var pw2 = Math.min(axisW + 6, g.measureText(ptag).width + 12);
    var py2 = Math.max(padT, Math.min(padT + plotH - 19, lastY - 9.5));
    g.fillStyle = S.fresh ? "#ffb52e" : "#6d6396";
    rr(plotR + 3, py2, pw2, 19, 6); g.fill();
    g.fillStyle = "#2a1800"; g.textAlign = "center";
    g.fillText(ptag, plotR + 3 + pw2 / 2, py2 + 13.5);
    if (!S.fresh) {
      g.fillStyle = "rgba(10,7,34,.38)";
      g.fillRect(0, 0, w, h);
    }
  }
  function rafLoop(t) {
    CH.raf = 0;
    if (!S.inView || !S.match || S.resultDismissedFor === S.match.matchId) return;
    var dt = CH.lastT ? Math.min(100, t - CH.lastT) : 16;
    CH.lastT = t;
    if (CH.target && CH.disp) {
      var k = REDUCED ? 1 : 1 - Math.exp(-dt / 110);
      CH.disp += (CH.target - CH.disp) * k;
      if (Math.abs(CH.target - CH.disp) < 0.005) CH.disp = CH.target;
    }
    drawChart(t);
    CH.raf = requestAnimationFrame(rafLoop);
  }
  function startRaf() {
    if (CH.raf || !S.inView || !S.match) return;
    resizeChart();
    CH.lastT = 0;
    CH.raf = requestAnimationFrame(rafLoop);
  }
  function stopRaf() {
    if (CH.raf) cancelAnimationFrame(CH.raf);
    CH.raf = 0; CH.lastT = 0;
  }

  /* ---------- 250ms ticker (countdown text etc., arena only) ---------- */
  var tickTimer = 0;
  function startTicker() {
    if (tickTimer) return;
    tickTimer = setInterval(function () {
      if (!S.inView) return;
      if (S.room) paintRoomClock();
      if (!S.match || S.resultDismissedFor === S.match.matchId) return;
      var now = Date.now();
      paintCountdown(now);
      paintStatuses(now);
      paintDiff();
    }, 250);
  }
  function stopTicker() {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = 0; }
  }

  /* ---------- actions ---------- */
  function onlineJoin() {
    if (S.room) { tToast("اول اتاق دوستانه‌ات را ببند"); return; }
    if (S.match && S.match.phase === "playing") { tToast("الان در یک مسابقه هستی"); return; }
    if (S.queued) return;
    if (bal() < CFG.stake) { tToast("موجودی کافی نیست؛ شرط کوچکتری انتخاب کن"); return; }
    ctx();
    tSend({ type: "trade_join", stake: CFG.stake });   // 'trade_queued' confirms
  }
  function botJoin() {
    if (S.room) { tToast("اول اتاق دوستانه‌ات را ببند"); return; }
    if (S.match && S.match.phase === "playing") { tToast("الان در یک مسابقه هستی"); return; }
    if (bal() < CFG.stake) { tToast("موجودی کافی نیست؛ شرط کوچکتری انتخاب کن"); return; }
    ctx();
    tSend({ type: "trade_bot_join", stake: CFG.stake, difficulty: CFG.difficulty });
  }
  function createRoom() {
    if (S.match && S.match.phase === "playing") { tToast("الان در یک مسابقه هستی"); return; }
    if (bal() < CFG.stake) { tToast("موجودی کافی نیست؛ شرط کوچکتری انتخاب کن"); return; }
    ctx();
    tSend({ type: "trade_create_room", stake: CFG.stake });
  }
  function joinByCode() {
    if (S.match && S.match.phase === "playing") { tToast("الان در یک مسابقه هستی"); return; }
    var code = String($q("trJoinCode").value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (code.length !== 6) { tToast("کد اتاق ۶ حرف است"); $q("trJoinCode").focus(); return; }
    ctx();
    tSend({ type: "trade_join_room", code: code });
  }
  function enter(dir) {
    if (!canEnter()) return;
    ctx();
    S.enterPending = true;
    paintButtons();
    setStatus(dir === "up" ? "در حال ورود با پیش‌بینی بالا…" : "در حال ورود با پیش‌بینی پایین…");
    if (!tSend({ type: "trade_enter", dir: dir })) {
      S.enterPending = false;
      paintButtons();
      setStatus("اتصال برقرار نیست؛ چند لحظه دیگر دوباره تلاش کن.");
      return;
    }
    sfx(dir === "up" ? "enterUp" : "enterDown");
    haptic("light");
    clearTimeout(S.enterTimer);
    S.enterTimer = setTimeout(function () {
      if (S.enterPending) { S.enterPending = false; paintButtons(); }
    }, 4000);
  }
  function tryPending() {
    if (!S.pendingCode || (!S.authed && !S.lobbySeen)) return;
    var code = S.pendingCode;
    CFG.mode = "friend";
    try { if (typeof showView === "function") showView("trade"); } catch (e) {}
    renderSetup();
    if (tSend({ type: "trade_join_room", code: code })) {
      S.pendingCode = null;
      tToast("در حال ورود به اتاق دوستت…");
    }
  }

  /* ---------- server messages ---------- */
  function flashArena() {
    if (REDUCED) return;
    var a = $q("trArena");
    a.classList.remove("tr-flash");
    void a.offsetWidth;              // one reflow, on resolution only
    a.classList.add("tr-flash");
  }
  function onState(m) {
    if (typeof m.coins === "number" && typeof pkCoins === "function") pkCoins(m.coins);
    if (Array.isArray(m.candles)) setCandles(m.candles);
    var match = m.match || null;
    S.enterPending = false;
    clearTimeout(S.enterTimer);
    if (!match) {
      S.match = null; PREV.matchId = null;
      stopRaf(); renderSetup();
      return;
    }
    var isNew = PREV.matchId !== match.matchId;
    S.match = match;
    if (typeof match.price === "number") setPrice(match.price, Date.now(), match.feedFresh);
    else if (typeof match.feedFresh === "boolean") S.fresh = match.feedFresh;
    S.queued = false; S.room = null;
    if (isNew) {
      PREV.matchId = match.matchId;
      PREV.myResolvedAt = (myP() && myP().last && myP().last.resolvedAt) || 0;
      PREV.oppPoints = oppP() ? oppP().points || 0 : 0;
      PREV.finishedId = null; PREV.countSec = -1;
      CH.dMin = CH.dMax = 0;
      if (match.phase === "playing") {
        if (!S.inView) tToast("حریف پیدا شد! مسابقه ترید شروع شد");
        sfx("start"); haptic("ok");
        setStatus("مسابقه شروع شد! نمودار را نگاه کن و هر وقت آماده بودی جهت را انتخاب کن — برای تحلیل وقت نامحدود داری.");
      }
    } else {
      var me = myP(), opp = oppP();
      var resAt = (me && me.last && me.last.resolvedAt) || 0;
      if (resAt && resAt !== PREV.myResolvedAt) {
        PREV.myResolvedAt = resAt;
        var r = me.last.result;
        if (r === "win") { sfx("win"); haptic("ok"); setStatus("✓ درست حدس زدی؛ یک امتیاز گرفتی!"); }
        else if (r === "lose") { sfx("lose"); haptic("bad"); setStatus("✗ این یکی نشد؛ معاملهٔ بعدی را بهتر بگیر."); }
        else { sfx("voidS"); setStatus("— معامله باطل شد؛ امتیازی رد و بدل نشد."); }
        flashArena();
      }
      var op = opp ? opp.points || 0 : 0;
      if (op > PREV.oppPoints) {
        sfx("opp");
        if (match.phase === "playing") setStatus("حریف یک امتیاز گرفت؛ جبرانش کن!");
      }
      PREV.oppPoints = op;
    }
    if (match.phase === "finished" && PREV.finishedId !== match.matchId) {
      PREV.finishedId = match.matchId;
      var won = match.winner === match.myIdx;
      sfx(won ? "matchWin" : "matchLose");
      haptic(won ? "ok" : "bad");
      setStatus(won ? "🏆 مسابقه تمام شد؛ برنده تویی!" : "مسابقه تمام شد.");
      if (!S.inView) tToast(won ? "مسابقه ترید را بردی! 🏆" : "مسابقه ترید تمام شد");
    }
    renderSetup();
    if (S.resultDismissedFor !== match.matchId) {
      renderArena();
      if (S.inView) { resizeChart(); startRaf(); startTicker(); }
    }
  }
  window.tradeOnWs = function (m) {
    if (!m || !m.type) return;
    switch (m.type) {
      case "trade_lobby":
        S.lobbies = Array.isArray(m.lobbies) ? m.lobbies : [];
        S.lobbySeen = true;
        if (Array.isArray(m.candles)) setCandles(m.candles);
        if (typeof m.price === "number") setPrice(m.price, m.ts, m.fresh);
        else if (typeof m.fresh === "boolean") S.fresh = m.fresh;
        if (!S.match) renderSetup();
        tryPending();
        break;
      case "trade_queued":
        S.queued = true; S.queueStake = m.stake || CFG.stake;
        renderSetup();
        break;
      case "trade_dequeued":
        S.queued = false;
        renderSetup();
        break;
      case "trade_room":
        S.room = m.room ? {
          code: m.room.code, stake: m.room.stake, inviteUrl: m.room.inviteUrl || "",
          deadline: Date.now() + (m.room.expiresInMs || 600000)
        } : null;
        if (m.reason === "expired") tToast("اتاق دوستانه منقضی شد؛ دوباره بساز");
        else if (m.reason === "host_broke") tToast("موجودی‌ات برای شروع مسابقه کافی نیست");
        else if (m.reason === "not_found" || m.reason === "join_failed") tToast("اتاقی با این کد پیدا نشد");
        else if (m.reason === "full") tToast("این اتاق پر شده است");
        renderSetup();
        break;
      case "trade_state":
        onState(m);
        break;
      case "trade_price":
        if (Array.isArray(m.candles)) setCandles(m.candles);
        var wasFresh = S.fresh;
        setPrice(m.price, m.ts, m.fresh);
        if (S.match && S.resultDismissedFor !== S.match.matchId) {
          paintPriceHead();
          if (wasFresh !== S.fresh) { paintFeed(); paintButtons(); }
          paintDiff();
        } else if (!S.match) {
          $q("trSetupPrice").textContent = fmtPrice(S.price);
          $q("trSetupDot").className = "tr-dot" + (S.fresh ? "" : " down");
        }
        break;
      case "authed":
        S.authed = true;
        if (S.queued) { S.queued = false; renderSetup(); tToast("اتصال دوباره برقرار شد؛ دوباره دنبال حریف بگرد"); }
        if (S.inView) tSend({ type: "trade_watch" });
        tSend({ type: "trade_lobby" });
        tryPending();
        break;
      case "error":
        if (S.enterPending) {
          S.enterPending = false;
          clearTimeout(S.enterTimer);
          paintButtons();
          setStatus("ورود انجام نشد؛ دوباره تلاش کن.");
        }
        break;
    }
  };

  /* ---------- view enter / leave ---------- */
  function onViewChange() {
    var view = $q("view-trade");
    var nowIn = view.classList.contains("on");
    if (nowIn === S.inView) { if (nowIn) { renderSetup(); if (S.match) renderArena(); } return; }
    S.inView = nowIn;
    if (nowIn) {
      tSend({ type: "trade_watch" });
      tSend({ type: "trade_lobby" });
      renderSetup();
      if (S.match && S.resultDismissedFor !== S.match.matchId) renderArena();
      resizeChart();
      startRaf();
      startTicker();
    } else {
      tSend({ type: "trade_unwatch" });
      stopRaf();
      stopTicker();
    }
  }

  /* ---------- wiring ---------- */
  function init() {
    if (!$q("view-trade")) return;
    canvas = $q("trChart");
    cctx = canvas.getContext("2d");
    $q("trSndBtn").classList.toggle("off", !soundOn);
    renderSetup();
    [].forEach.call($q("trMode").children, function (b) {
      b.addEventListener("click", function () {
        if (S.queued || S.room) return;
        CFG.mode = b.getAttribute("data-mode");
        if (CFG.mode !== "bot" && CFG.stake === 0) CFG.stake = 25; // free stake is bot-only
        try { localStorage.setItem("tr_mode", CFG.mode); } catch (e) {}
        if (CFG.mode === "online") tSend({ type: "trade_lobby" });
        renderSetup(); sfx("tick");
      });
    });
    [].forEach.call($q("trBets").children, function (b) {
      b.addEventListener("click", function () {
        if (S.queued || S.room) return;
        CFG.stake = +b.getAttribute("data-bet");
        try { localStorage.setItem("tr_stake", String(CFG.stake)); } catch (e) {}
        renderSetup(); sfx("tick");
      });
    });
    [].forEach.call($q("trDiff").children, function (b) {
      b.addEventListener("click", function () {
        if (S.queued || S.room) return;
        CFG.difficulty = b.getAttribute("data-diff");
        try { localStorage.setItem("tr_diff", CFG.difficulty); } catch (e) {}
        renderSetup(); sfx("tick");
      });
    });
    $q("trStartBtn").addEventListener("click", function () {
      if (CFG.mode === "bot") botJoin(); else onlineJoin();
    });
    $q("trQueueCancel").addEventListener("click", function () {
      tSend({ type: "trade_leave_queue" });
      S.queued = false; renderSetup();
    });
    $q("trRoomCreate").addEventListener("click", createRoom);
    $q("trRoomCancel").addEventListener("click", function () { tSend({ type: "trade_cancel_room" }); });
    $q("trRoomShare").addEventListener("click", shareInvite);
    $q("trRoomCopyLink").addEventListener("click", function () {
      if (S.room && S.room.inviteUrl) copyText(S.room.inviteUrl).then(function (ok) { tToast(ok ? "لینک کپی شد" : "کپی نشد"); });
    });
    $q("trRoomCopyCode").addEventListener("click", function () {
      if (S.room) copyText(S.room.code).then(function (ok) { tToast(ok ? "کد کپی شد: " + S.room.code : "کپی نشد؛ کد: " + S.room.code); });
    });
    $q("trJoinBtn").addEventListener("click", joinByCode);
    $q("trJoinCode").addEventListener("input", function () {
      this.value = this.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
    });
    $q("trJoinCode").addEventListener("keydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); joinByCode(); }
    });
    $q("trUpBtn").addEventListener("click", function () { enter("up"); });
    $q("trDownBtn").addEventListener("click", function () { enter("down"); });
    $q("trResignBtn").addEventListener("click", function () {
      if (!S.match || S.match.phase !== "playing") return;
      var now = Date.now(), btn = $q("trResignBtn");
      if (now - S.resignArmAt < 3500) {
        S.resignArmAt = 0;
        btn.textContent = "تسلیم"; btn.classList.remove("armed");
        tSend({ type: "trade_resign" });
        setStatus("تسلیم شدی؛ منتظر نتیجه…");
      } else {
        S.resignArmAt = now;
        btn.textContent = "مطمئنی؟ پات را می‌بازی";
        btn.classList.add("armed");
        setTimeout(function () {
          if (Date.now() - S.resignArmAt >= 3400) {
            S.resignArmAt = 0;
            btn.textContent = "تسلیم"; btn.classList.remove("armed");
          }
        }, 3600);
      }
    });
    $q("trResultBtn").addEventListener("click", dismissResult);
    $q("trAgainBtn").addEventListener("click", function () {
      var stake = S.match ? S.match.stake : CFG.stake;
      var vsBot = !!(S.match && S.match.vsBot);
      if (S.match && S.match.difficulty) CFG.difficulty = S.match.difficulty;
      CFG.mode = vsBot ? "bot" : "online"; CFG.stake = stake;
      dismissResult();
      if (vsBot) botJoin(); else onlineJoin();
    });
    $q("trSndBtn").addEventListener("click", function () {
      soundOn = !soundOn;
      try { localStorage.setItem("tr_sound", soundOn ? "1" : "0"); } catch (e) {}
      $q("trSndBtn").classList.toggle("off", !soundOn);
      if (soundOn) { ctx(); sfx("tick"); }
    });
    // Leaving mid-match: first back tap warns, second (within 3s) lets go.
    $q("view-trade").addEventListener("click", function (e) {
      var b = e.target.closest && e.target.closest("[data-back]");
      if (!b || !S.match || S.match.phase !== "playing") return;
      var now = Date.now();
      if (now - S.backArmAt < 3000) { S.backArmAt = 0; return; }
      S.backArmAt = now;
      e.stopPropagation(); e.preventDefault();
      tToast("مسابقه در جریانه! برای رفتن، یک بار دیگر بزن — مسابقه ادامه پیدا می‌کند");
    }, true);
    window.addEventListener("resize", function () { if (S.inView) resizeChart(); });
    new MutationObserver(onViewChange)
      .observe($q("view-trade"), { attributes: true, attributeFilter: ["class"] });
    if ($q("view-trade").classList.contains("on")) onViewChange();
  }
  init();
  window.__trade = { S: S, CFG: CFG, CH: CH };
})();
