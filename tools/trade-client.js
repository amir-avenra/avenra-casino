/* ================= TRADING RACE (binary options, 1v1) =================
   Server-authoritative: the server owns the BTC price, entries, the 60s
   expiry and scoring. This client only renders state, draws the chart and
   sends intents. Shell globals used (same as nardi): pkSend, pkCoins,
   balance, fmtUsd, faNum, toast, showView.

   Clock: every timestamp that comes from the server (entry, expiry, price
   ticks) is on the SERVER clock. The client learns its offset from the
   `now` field of server messages (nowS()) so countdowns, the chart and the
   expiry line stay right even when the phone's own clock is wrong. */
(function () {
  "use strict";
  var $q = function (id) { return document.getElementById(id); };
  /* Candle palette (A: classic neon). To switch palette, change these
     two constants and the --tr-mint/--tr-coral vars + rgba()s in
     trade-client.css. No win/lose zone fills or opponent bar inside the
     plot (Amir 2026-12-15: stray red lines inside the chart). */
  var TR_UP = "#00ff7f", TR_DN = "#ff2b4a";
  function fa(n) { return (typeof faNum === "function") ? faNum(n) : String(n); }
  function usd(c) { return (typeof fmtUsd === "function") ? fmtUsd(c) : ("$" + (c / 100).toFixed(2)); }
  function bal() { return (typeof balance === "number") ? balance : 0; }
  function tToast(t) { if (typeof toast === "function") toast(t); }
  function tSend(o) { return (typeof pkSend === "function") ? pkSend(o) : false; }
  var REDUCED = false;
  try { REDUCED = window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch (e) {}
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }

  /* ---------- server clock ---------- */
  var CK = { off: 0, n: 0 };
  function syncClock(sn) {
    if (typeof sn !== "number" || !isFinite(sn) || sn <= 0) return;
    var off = sn - Date.now();
    if (!CK.n) CK.off = off; else CK.off += (off - CK.off) * 0.25;
    CK.n++;
  }
  function nowS() { return Date.now() + CK.off; }

  /* ---------- sound / haptics ---------- */
  var soundOn = lsGet("tr_sound") !== "0";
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
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(vol || 0.14, t + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g); g.connect(a.destination); o.start(t); o.stop(t + dur + 0.03);
    } catch (e) {}
  }
  var SFX = {
    tick: function () { tone(880, 880, 0.045, "sine", 0.07); },
    count: function () { tone(1180, 1180, 0.05, "sine", 0.09); },
    beep: function () { tone(660, 660, 0.09, "sine", 0.1); },
    go: function () { tone(784, 1175, 0.22, "triangle", 0.16); tone(1175, 1568, 0.25, "triangle", 0.12, 0.1); },
    start: function () { tone(523, 784, 0.16, "triangle", 0.15); tone(784, 1047, 0.2, "triangle", 0.13, 0.1); },
    enterUp: function () { tone(494, 988, 0.18, "triangle", 0.17); tone(988, 1319, 0.14, "sine", 0.1, 0.09); },
    enterDown: function () { tone(740, 370, 0.18, "triangle", 0.17); tone(370, 262, 0.14, "sine", 0.1, 0.09); },
    win: function () { [784, 988, 1175, 1568].forEach(function (f, i) { tone(f, f, 0.22, "triangle", 0.15, i * 0.08); }); },
    lose: function () { tone(220, 82, 0.34, "sine", 0.22); tone(165, 65, 0.3, "triangle", 0.12, 0.05); },
    voidS: function () { tone(587, 587, 0.12, "sine", 0.11); tone(587, 587, 0.12, "sine", 0.09, 0.16); },
    opp: function () { tone(392, 330, 0.16, "triangle", 0.09); },
    oppEnter: function () { tone(330, 392, 0.08, "sine", 0.05); },
    matchWin: function () { [523, 659, 784, 1047, 1319, 1568].forEach(function (f, i) { tone(f, f, 0.3, "triangle", 0.16, i * 0.11); }); },
    matchLose: function () { [494, 415, 349, 262].forEach(function (f, i) { tone(f, f * 0.94, 0.3, "triangle", 0.13, i * 0.15); }); }
  };
  function sfx(name) { if (soundOn && SFX[name]) { try { SFX[name](); } catch (e) {} } }
  function haptic(kind) {
    try {
      var h = window.Telegram && Telegram.WebApp && Telegram.WebApp.HapticFeedback;
      if (h) {
        if (kind === "ok") h.notificationOccurred("success");
        else if (kind === "bad") h.notificationOccurred("error");
        else if (kind === "heavy") h.impactOccurred("heavy");
        else h.impactOccurred("light");
      } else if (navigator.vibrate) navigator.vibrate(kind === "heavy" ? 30 : kind === "ok" ? [20, 30, 40] : kind === "bad" ? [40, 30, 40] : 12);
    } catch (e) {}
  }

  /* ---------- state ---------- */
  var STAKES = { binary: [10, 25, 50], normal: [100, 300, 500] }; // cents
  function defaultStake(kind) { return kind === "normal" ? 300 : 25; }
  var CFG = { mode: "online", kind: "binary", stake: 25, difficulty: "medium" };
  (function () {
    var sm = lsGet("tr_mode"); if (sm === "online" || sm === "friend" || sm === "bot") CFG.mode = sm;
    var sk = lsGet("tr_kind"); if (sk === "binary" || sk === "normal") CFG.kind = sk;
    var ss = +lsGet("tr_stake_" + CFG.kind);
    if (STAKES[CFG.kind].indexOf(ss) >= 0) CFG.stake = ss;
    else if (ss === 0 && CFG.mode === "bot") CFG.stake = 0; // free practice is bot-only
    else CFG.stake = defaultStake(CFG.kind);
    var sd = lsGet("tr_diff");
    if (sd === "easy" || sd === "medium" || sd === "hard") CFG.difficulty = sd;
  })();
  var S = {
    lobbies: [], price: 0, fresh: false, queued: false, queueStake: 0, room: null,
    match: null, pendingCode: null, authed: false, lobbySeen: false, inView: false,
    enterPending: false, enterTimer: 0, resultDismissedFor: null, resignArmAt: 0, backArmAt: 0,
    introUntil: 0, introTimers: [], chartMode: (function () { var v = lsGet("tr_cm2"); return ["c15","c60","c600","c1800","c3600","tick"].indexOf(v) >= 0 ? v : "c5"; })(), zoom: 1,
    popTimer: 0, lastPriceDir: 0
  };
  var PREV = { myOpenAt: 0, matchId: null, myResolvedAt: 0, oppPoints: 0, myPoints: 0, finishedId: null, countSec: -1, oppOpenAt: 0 };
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
  function ltr(t) { return "\u2066" + t + "\u2069"; }   // keeps "$0.50" from flipping inside RTL text
  function fmtPrice(p) {
    if (!p || !isFinite(p)) return "—";
    return "$" + p.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function fmtMoney(d) { return (d >= 0 ? "+" : "−") + "$" + Math.abs(d).toFixed(2); }
  function axisFmt(span) {
    var dec = span < 30 ? 2 : span < 300 ? 1 : 0;
    return function (p) { return p.toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec }); };
  }
  function clock2(ts) {
    var d = new Date(ts), z = function (n) { return (n < 10 ? "0" : "") + n; };
    return z(d.getHours()) + ":" + z(d.getMinutes()) + ":" + z(d.getSeconds());
  }
  function myP() { return S.match ? S.match.players[S.match.myIdx] : null; }
  function oppP() { return S.match ? S.match.players[1 - S.match.myIdx] : null; }
  function feedFresh() { return S.fresh; }
  function setStatus(t) { $q("trStatus").textContent = t; }
  function inArena() { return !!S.match && S.resultDismissedFor !== S.match.matchId; }
  function isNormalMatch() { return !!S.match && S.match.mode === "normal"; }
  function fmtClock(ms) { var sec = Math.max(0, Math.ceil(ms / 1000)); var hh = Math.floor(sec / 3600), mm = Math.floor(sec % 3600 / 60), ss = sec % 60; var p2 = function (n) { return (n < 10 ? "0" : "") + n; }; return hh > 0 ? hh + ":" + p2(mm) + ":" + p2(ss) : mm + ":" + p2(ss); }

  /* ---------- price data ---------- */
  // TK = live ticks on the server clock. Candles (1 minute) come from the
  // server for context: they seed the tick line (open + close only — real
  // numbers, nothing invented) and drive the candle view.
  var TK = [];
  var CH = {
    candles: [], candles5: [], disp: 0, target: 0, dMin: 0, dMax: 0, raf: 0, lastT: 0, pad: 0, padInit: false,
    w: 0, h: 0, dpr: 1, bgGrad: null, areaGrad: null, parts: [], marks: [], sparkW: 0
  };
  // Pro-chart interaction state (normal mode): pan in ms (>0 = looking into the past), crosshair, drags.
  var V = { pan: 0, panTarget: null, cross: null, ptrs: {}, drag: null, pinch: null, start: null, moved: false, longT: 0,
    crossMode: false, lastTap: 0, ghost: null, opt: null, posKey: "", draftSide: "long", hintDone: false };
  function addTick(t, p) {
    var last = TK[TK.length - 1];
    while (last && last.t > t + 2000) { TK.pop(); last = TK[TK.length - 1]; }   // a point from the future (clock jump / seed)
    if (last && t <= last.t) { if (last.p === p) return; t = last.t + 1; }
    TK.push({ t: t, p: p });
    var cut = t - 6 * 60000, k = 0;
    while (k < TK.length - 2 && TK[k].t < cut) k++;
    if (k > 0) TK.splice(0, k);
    if (TK.length > 4000) TK.splice(0, TK.length - 4000);
  }
  function seedTicks() {
    if (TK.length > 2 || (!CH.candles.length && !CH.candles5.length)) return;
    var seed = [];
    var limit = nowS() - 1500;
    if (CH.candles5.length) {
      CH.candles5.slice(-36).forEach(function (c) {
        if (c.t < limit) seed.push({ t: c.t, p: c.o, seed: true });
        if (c.t + 4900 < limit) seed.push({ t: c.t + 4900, p: c.c, seed: true });
      });
    } else {
      CH.candles.slice(-7).forEach(function (c) {
        if (c.t < limit) seed.push({ t: c.t, p: c.o, seed: true });
        if (c.t + 59000 < limit) seed.push({ t: c.t + 59000, p: c.c, seed: true });
      });
    }
    var firstLive = TK.length ? TK[0].t : Infinity;
    TK = seed.filter(function (s) { return s.t < firstLive - 1000; }).concat(TK);
  }
  function setCandles(arr) {
    if (!Array.isArray(arr) || !arr.length) return;
    var out = [];
    arr.forEach(function (c) {
      if (c && isFinite(c.t) && isFinite(c.o) && isFinite(c.h) && isFinite(c.l) && isFinite(c.c) && c.c > 0)
        out.push({ t: +c.t, o: +c.o, h: +c.h, l: +c.l, c: +c.c });
    });
    if (!out.length) return;
    out.sort(function (a, b) { return a.t - b.t; });
    CH.candles = out.slice(-1000);
    if (!CH.disp) { CH.disp = CH.target = CH.candles[CH.candles.length - 1].c; }
    seedTicks();
  }
  // Real 5s history from the server (1s klines aggregated server-side,
  // then live buckets). Merged with any locally-built live bucket: server
  // open/range win, the newest local close wins for the current bucket.
  function setCandles5(arr) {
    if (!Array.isArray(arr) || !arr.length) return;
    var byT = {};
    CH.candles5.forEach(function (c) { byT[c.t] = c; });
    var lastLocalT = CH.candles5.length ? CH.candles5[CH.candles5.length - 1].t : -1;
    arr.forEach(function (c) {
      if (!c || !isFinite(c.t) || !isFinite(c.o) || !isFinite(c.h) || !isFinite(c.l) || !isFinite(c.c) || c.c <= 0) return;
      var t = Math.floor(+c.t / 5000) * 5000, live = byT[t];
      if (live) {
        live.o = +c.o; live.h = Math.max(+c.h, live.h); live.l = Math.min(+c.l, live.l);
        if (t < lastLocalT) live.c = +c.c;
      } else {
        byT[t] = { t: t, o: +c.o, h: +c.h, l: +c.l, c: +c.c };
      }
    });
    CH.candles5 = Object.keys(byT).map(function (k) { return byT[k]; })
      .sort(function (a, b) { return a.t - b.t; }).slice(-240);
    seedTicks();
  }
  function setPrice(p, ts, fresh) {
    if (typeof fresh === "boolean") S.fresh = fresh;
    if (!p || !isFinite(p) || p <= 0) return;
    var dir = S.price ? (p > S.price ? 1 : p < S.price ? -1 : 0) : 0;
    S.lastPriceDir = dir || S.lastPriceDir;
    S.price = p; CH.target = p;
    if (!CH.disp) CH.disp = p;
    var t = (ts && isFinite(ts)) ? ts : nowS();
    addTick(t, p);
    var minute = Math.floor(t / 60000) * 60000;
    var last = CH.candles[CH.candles.length - 1];
    if (!last || last.t < minute) {
      CH.candles.push({ t: minute, o: p, h: p, l: p, c: p });
      if (CH.candles.length > 1000) CH.candles.splice(0, CH.candles.length - 1000);
    } else if (last.t === minute) {
      last.c = p; if (p > last.h) last.h = p; if (p < last.l) last.l = p;
    }
    var b5 = Math.floor(t / 5000) * 5000;
    var last5 = CH.candles5[CH.candles5.length - 1];
    if (!last5 || last5.t < b5) {
      CH.candles5.push({ t: b5, o: p, h: p, l: p, c: p });
      if (CH.candles5.length > 240) CH.candles5.splice(0, CH.candles5.length - 240);
    } else if (last5.t === b5) {
      last5.c = p; if (p > last5.h) last5.h = p; if (p < last5.l) last5.l = p;
    }
  }
  function change1m() {
    var n = CH.candles.length;
    if (!n || !S.price) return null;
    var ref = n >= 2 ? CH.candles[n - 2].c : CH.candles[n - 1].o;
    if (!ref) return null;
    return (S.price - ref) / ref * 100;
  }

  /* ---------- lobby rendering ---------- */
  function renderSetup() {
    var inMatch = inArena();
    $q("trSetup").hidden = inMatch;
    $q("trArena").hidden = !inMatch;
    $q("trBal").textContent = usd(bal());
    $q("trSetupPrice").textContent = fmtPrice(S.price);
    $q("trSetupDot").className = "tr-dot" + (S.fresh ? "" : " down");
    var lock = S.queued || !!S.room;
    var normal = CFG.kind === "normal";
    [].forEach.call($q("trKind").children, function (b) {
      b.classList.toggle("sel", b.getAttribute("data-kind") === CFG.kind);
      b.setAttribute("aria-selected", b.getAttribute("data-kind") === CFG.kind ? "true" : "false");
      b.disabled = lock;
    });
    $q("trKindTag").textContent = normal ? "ترید نرمال · BTC" : "باینری آپشن · BTC";
    $q("trHeroTitle").textContent = normal ? "از ۱۰۰ دلار به ۱۱۰ دلار برس" : "دوئل ۶۰ ثانیه‌ای بیت‌کوین";
    $q("trHeroText").textContent = normal
      ? "با موجودی مجازی ۱۰۰ دلار و اهرم تا ۱۰۰ روی بیت‌کوین ترید کن؛ اولین نفری که به ۱۱۰ دلار برسد کل پات را می‌برد، لیکویید شدن یعنی باخت. سقف مسابقه ۲ ساعت است."
      : "بالا می‌رود یا پایین؟ جهت را حدس بزن؛ اولین نفری که ۳ حدس درست داشته باشد، کل پات را می‌برد.";
    $q("trSteps").innerHTML = normal
      ? "<li><i>۱</i><span>نمودار را تحلیل کن</span></li><li><i>۲</i><span>لانگ یا شورت با اهرم</span></li><li><i>۳</i><span>زودتر به ۱۱۰ دلار برس</span></li>"
      : "<li><i>۱</i><span>نمودار را بخوان</span></li><li><i>۲</i><span>بالا یا پایین را بزن</span></li><li><i>۳</i><span>۶۰ ثانیه صبر کن</span></li>";
    $q("trRulesNormal").hidden = !normal;
    $q("trRulesBinary").hidden = normal;
    [].forEach.call($q("trKind").children, function (b) {
      b.addEventListener("click", function () {
        if (S.queued || S.room) return;
        CFG.kind = b.getAttribute("data-kind");
        lsSet("tr_kind", CFG.kind);
        var sv = +lsGet("tr_stake_" + CFG.kind);
        CFG.stake = STAKES[CFG.kind].indexOf(sv) >= 0 ? sv : (sv === 0 && CFG.mode === "bot" ? 0 : defaultStake(CFG.kind));
        tSend({ type: "trade_lobby" });
        renderSetup(); sfx("tick");
      });
    });
    [].forEach.call($q("trMode").children, function (b) {
      b.classList.toggle("sel", b.getAttribute("data-mode") === CFG.mode);
      b.setAttribute("aria-selected", b.getAttribute("data-mode") === CFG.mode ? "true" : "false");
      b.disabled = lock;
    });
    var stakeList = STAKES[CFG.kind], stakeIdx = 0;
    [].forEach.call($q("trBets").children, function (b) {
      if (b.id !== "trBetFree") {
        var sv2 = stakeList[stakeIdx++];
        b.setAttribute("data-bet", String(sv2));
        b.textContent = usd(sv2);
      }
      b.classList.toggle("sel", +b.getAttribute("data-bet") === CFG.stake);
      b.disabled = lock;
      if (+b.getAttribute("data-bet") === 0) b.hidden = CFG.mode !== "bot";
    });
    [].forEach.call($q("trDiffSeg").children, function (b) {
      b.classList.toggle("sel", b.getAttribute("data-diff") === CFG.difficulty);
      b.disabled = lock;
    });
    var pl = $q("trPayLine");
    pl.innerHTML = CFG.stake === 0 ? "بازی تمرینی؛ چیزی از موجودی‌ات کم یا زیاد نمی‌شود"
      : "برنده <b>" + ltr(usd(CFG.stake * 2)) + "</b> را می‌برد · سود خالص <b>" + ltr("+" + usd(CFG.stake)) + "</b>";
    var onl = CFG.mode === "online", bot = CFG.mode === "bot";
    $q("trOnlInfo").hidden = !onl;
    $q("trBotInfo").hidden = !bot;
    $q("trFriend").hidden = onl || bot;
    $q("trStartBtn").parentNode.hidden = !(onl || bot);
    if (onl) {
      var l = null;
      S.lobbies.forEach(function (x) { if (x.stake === CFG.stake && (x.mode || "binary") === CFG.kind) l = x; });
      $q("trOnlLine").textContent = l
        ? (fa(l.waiting || 0) + " نفر منتظر · " + fa(l.playing || 0) + " مسابقه در جریان")
        : "به یک حریف واقعی با همین شرط وصل می‌شوی";
      $q("trQueue").hidden = !S.queued;
      $q("trQueueTxt").textContent = "در انتظار حریف برای شرط " + ltr(usd(S.queueStake || CFG.stake)) + "…";
      var btn = $q("trStartBtn");
      btn.disabled = bal() < CFG.stake || S.queued;
      btn.textContent = bal() < CFG.stake ? "موجودی کافی نیست" : (S.queued ? "در حال جستجو…" : "پیدا کردن حریف");
    } else if (bot) {
      var bbtn = $q("trStartBtn");
      bbtn.disabled = bal() < CFG.stake;
      bbtn.textContent = bal() < CFG.stake ? "موجودی کافی نیست"
        : (CFG.stake === 0 ? "شروع بازی تمرینی با ربات" : "شروع بازی با ربات · پات " + ltr(usd(CFG.stake * 2)));
    } else {
      renderRoom();
      $q("trRoomCreate").disabled = bal() < CFG.stake;
      $q("trRoomCreate").textContent = bal() < CFG.stake ? "موجودی کافی نیست" : "ساخت اتاق و دعوت دوست";
    }
    drawSpark();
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
    var text = "بیا مسابقه ترید " + (r.mode === "normal" ? "نرمال " : "") + "بازی کنیم! 📈 شرط هر نفر " + ltr(usd(r.stake)) + (r.inviteUrl ? "" : " — کد اتاق: " + r.code);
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
  // little live sparkline on the lobby hero
  function drawSpark() {
    var c = $q("trSpark"); if (!c || !S.inView || inArena()) return;
    var g = c.getContext("2d"), dpr = Math.min(2.5, window.devicePixelRatio || 1);
    var w = 120, h = 36;
    if (c.width !== w * dpr) { c.width = w * dpr; c.height = h * dpr; }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    var sn = nowS(), pts = TK.filter(function (t) { return t.t > sn - 180000; });
    if (pts.length < 2) return;
    var mn = Infinity, mx = -Infinity;
    pts.forEach(function (t) { if (t.p < mn) mn = t.p; if (t.p > mx) mx = t.p; });
    var sp = Math.max(mx - mn, 1), t0 = pts[0].t, t1 = pts[pts.length - 1].t || 1;
    var up = pts[pts.length - 1].p >= pts[0].p, col = up ? TR_UP : TR_DN;
    function X(t) { return 2 + (t - t0) / Math.max(1, t1 - t0) * (w - 8); }
    function Y(p) { return 4 + (mx - p) / sp * (h - 8); }
    g.beginPath();
    pts.forEach(function (t, i) { if (i) g.lineTo(X(t.t), Y(t.p)); else g.moveTo(X(t.t), Y(t.p)); });
    g.strokeStyle = col; g.lineWidth = 1.8; g.lineJoin = "round"; g.stroke();
    g.beginPath(); g.arc(X(t1), Y(pts[pts.length - 1].p), 2.6, 0, 6.283); g.fillStyle = col; g.fill();
  }

  /* ---------- arena rendering ---------- */
  function pips(el, points, target, prev) {
    el.innerHTML = "";
    for (var i = 0; i < target; i++) {
      var s = document.createElement("span");
      s.className = "tr-pip" + (i < points ? " on" : "") + (i < points && i >= prev && !REDUCED ? " pop" : "");
      el.appendChild(s);
    }
  }
  function playerStatus(p, isMe, sn) {
    if (!p) return "—";
    if (p.connected === false) return "قطع شده…";
    if (isNormalMatch()) return p.inPosition ? "در پوزیشن" : "در حال تحلیل…";
    if (p.open && p.open.expiresAt) {
      var sec = Math.max(0, Math.ceil((p.open.expiresAt - sn) / 1000));
      // Short on purpose: the duel-header status box is narrow and the
      // seconds must never be clipped by the ellipsis (Amir 2026-12-15).
      return "معامله " + fa(sec) + "ث";
    }
    return "در حال تحلیل…";
  }
  function renderArena() {
    var m = S.match; if (!m) return;
    var me = myP(), opp = oppP(), sn = nowS(), target = m.target || 3;
    $q("trOppName").textContent = (opp && opp.name) || "حریف";
    $q("trMeName").textContent = (me && me.name) || "تو";
    var oppAv = $q("trOppAv"), meAv = $q("trMeAv");
    oppAv.textContent = opp && opp.isBot ? "🤖" : (((opp && opp.name) || "؟").trim().charAt(0) || "؟");
    oppAv.classList.toggle("bot", !!(opp && opp.isBot));
    meAv.textContent = (((me && me.name) || "تو").trim().charAt(0)) || "تو";
    var normal = isNormalMatch();
    $q("trMePips").hidden = normal; $q("trOppPips").hidden = normal;
    $q("trMeProg").hidden = !normal; $q("trOppProg").hidden = !normal;
    $q("trNormalDock").hidden = !normal;
    $q("trDock").hidden = normal;
    if (normal) {
      var tb = m.targetBalance || 110;
      $q("trMeProgFill").style.transform = "scaleX(" + Math.max(0, Math.min(1, ((me ? me.equity : 100) - 100) / (tb - 100))).toFixed(3) + ")";
      $q("trOppProgFill").style.transform = "scaleX(" + Math.max(0, Math.min(1, ((opp ? opp.equity : 100) - 100) / (tb - 100))).toFixed(3) + ")";
      $q("trMeEquity").textContent = "$" + (me ? me.equity : 100).toFixed(2);
      $q("trOppEquity").textContent = "$" + (opp ? opp.equity : 100).toFixed(2);
    } else {
      var mp = me ? me.points || 0 : 0, op = opp ? opp.points || 0 : 0;
      pips($q("trOppPips"), op, target, PREV.oppPoints);
      pips($q("trMePips"), mp, target, PREV.myPoints);
      PREV.oppPoints = op; PREV.myPoints = mp;
    }
    $q("trPot").textContent = usd(m.pot != null ? m.pot : m.stake * 2);
    $q("trStakeTxt").textContent = normal
      ? ((m.stake ? "" : "تمرینی · ") + "تارگت $" + fa(m.targetBalance || 110))
      : (m.stake ? ("اولین " + fa(target) + " امتیاز") : ("تمرینی · " + fa(target) + " امتیاز"));
    paintNormal();
    paintStatuses(sn);
    paintPriceHead();
    paintFeed();
    paintEntry();
    paintHistory();
    paintButtons();
    paintResult();
    paintCountdown(sn);
    paintChartMode();
  }
  /* ---------- normal trading: order form + position card ---------- */
  function fmtLevel(p) { return p == null ? "—" : p.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function bdi(t) { return "<bdi dir=\"ltr\">" + t + "</bdi>"; }
  function nVals() {
    var lev = Math.max(1, Math.min(100, Math.round(Number($q("trLev").value) || 10)));
    var margin = Number($q("trMargin").value);
    return { lev: lev, margin: margin, tp: numOrNull("trTp"), sl: numOrNull("trSl") };
  }
  // ---- entry mode: market vs order at a chosen price ----
  function limitOn() { return V.entryMode === "limit"; }
  function limitPrice() { var v = Number($q("trLimitPrice").value); return isFinite(v) && v > 0 ? v : null; }
  function limitGap(lp, P) { return P ? Math.abs(lp / P - 1) : 0; }
  function limitErr(lp, P) {
    if (lp == null) return "قیمت سفارش را وارد کن";
    var g = limitGap(lp, P);
    if (g < 0.0001) return "قیمت سفارش باید حداقل ۰٫۰۱٪ با قیمت فعلی فاصله داشته باشد؛ برای ورود فوری «قیمت بازار» را بزن";
    if (g > 0.3) return "قیمت سفارش بیشتر از ۳۰٪ با قیمت فعلی فاصله دارد";
    return "";
  }
  function sideSign(dir) { return dir === "long" ? 1 : -1; }
  // Mirrors the server's rule: TP/SL are judged against the CURRENT price.
  function validateLevels(dir, ref, tp, sl) {
    if (tp != null) {
      if (dir === "long" && tp <= ref) return "حد سود لانگ باید بالاتر از قیمت فعلی باشد";
      if (dir === "short" && tp >= ref) return "حد سود شورت باید پایین‌تر از قیمت فعلی باشد";
    }
    if (sl != null) {
      if (dir === "long" && sl >= ref) return "حد ضرر لانگ باید پایین‌تر از قیمت فعلی باشد";
      if (dir === "short" && sl <= ref) return "حد ضرر شورت باید بالاتر از قیمت فعلی باشد";
    }
    return null;
  }
  function draftDir(v, P) {
    var votes = [];
    if (v.tp != null) votes.push(v.tp > P ? "long" : "short");
    if (v.sl != null) votes.push(v.sl < P ? "long" : "short");
    if (votes.length === 2 && votes[0] !== votes[1]) return "conflict";
    return votes[0] || null;
  }
  function roePrice(base, dir, lev, roePct, profit) {
    // price at which the position makes roePct% of its margin (profit) or loses it
    var move = roePct / 100 / lev;
    return base * (1 + sideSign(dir) * (profit ? 1 : -1) * move);
  }
  function setWarn(id, text, info) {
    var el = $q(id);
    if (!text) { el.hidden = true; return; }
    el.hidden = false; el.textContent = text; el.classList.toggle("info", !!info);
  }
  // The order/position panel is in normal flow below the chart, so it can
  // never cover candles; the page scrolls instead. Nothing to fit.
  function fitChart() {}
  // Price at which equity hits the game target ($110): mirrors the server.
  function gameTargetPrice(entry, dir, margin, lev, balance, targetBal) {
    if (!entry || !margin || !lev) return null;
    var f = 1 + sideSign(dir) * ((targetBal - balance) / (margin * lev));
    return f > 0 ? entry * f : 0;
  }
  function formOpen() { return !$q("trNForm").hidden; }
  function setForm(on) {
    $q("trNForm").hidden = !on;
    $q("trNSum").setAttribute("aria-expanded", on ? "true" : "false");
    lsSet("tr_nform", on ? "1" : "0");
    paintNormalForm();
    if (!on) setTimeout(fitChart, 60);
  }
  function paintNormalForm() {
    if (!isNormalMatch() || !S.match) return;
    var me = myP(), m = S.match; if (!me || me.position) return;
    var P = S.price || CH.disp || 0, balN = me.balance, v = nVals();
    $q("trLevVal").textContent = v.lev + "x";
    [].forEach.call($q("trLevChips").children, function (b) { b.classList.toggle("on", +b.getAttribute("data-lev") === v.lev); });
    $q("trMarginMax").textContent = "حداکثر $" + balN.toFixed(2);
    var okMargin = isFinite(v.margin) && v.margin >= 1 && v.margin <= balN + 1e-9;
    $q("trNSumTxt").textContent = (limitOn() && limitPrice() != null ? "سفارش در " + "\u2066" + fmtLevel(limitPrice()) + "\u2069 · " : "") + "اهرم \u2066" + v.lev + "x\u2069 · مارجین $" + (isFinite(v.margin) ? v.margin : 0) + (okMargin ? " · ارزش $" + (v.margin * v.lev).toFixed(0) : "") +
      (v.tp != null || v.sl != null ? " · TP/SL" : "");
    var lim = limitOn(), lp = lim ? limitPrice() : null, ref = lim && lp != null && !limitErr(lp, P) ? lp : P;
    [].forEach.call($q("trEntryMode").children, function (b) { b.classList.toggle("on", (b.getAttribute("data-em") === "limit") === lim); });
    $q("trLimitBox").hidden = !lim;
    $q("trLimitPrice").classList.toggle("bad", lim && !!limitErr(lp, P) && $q("trLimitPrice").value !== "");
    $q("trEntryHint").textContent = lim ? "وقتی قیمت به عدد تو رسید وارد می‌شوی" : "با قیمت بازار، همین حالا";
    if (lim) {
      $q("trLimitNote").innerHTML = lp == null ? "قیمت فعلی " + bdi(fmtLevel(P)) + " · یکی از چیپ‌ها را بزن یا عدد بنویس."
        : limitErr(lp, P) ? "" : "قیمت فعلی " + bdi(fmtLevel(P)) + " · " + (lp < P ? "وقتی قیمت پایین بیاید و به " : "وقتی قیمت بالا برود و به ") + bdi(fmtLevel(lp)) + " برسد، با اولین قیمتی که به آن می‌رسد وارد می‌شوی (" + bdi((lp < P ? "−" : "+") + (limitGap(lp, P) * 100).toFixed(2) + "%") + ").";
    }
    var dd = draftDir(v, ref), side = dd && dd !== "conflict" ? dd : V.draftSide;
    [].forEach.call($q("trDraftDir").children, function (b) { b.classList.toggle("on", b.getAttribute("data-dir") === side); });
    var parts = [];
    if (v.tp != null) parts.push("TP " + fmtLevel(v.tp));
    if (v.sl != null) parts.push("SL " + fmtLevel(v.sl));
    $q("trNTpslSum").textContent = parts.length ? parts.join(" · ") : "اختیاری";
    $q("trTp").classList.toggle("bad", dd === "conflict");
    $q("trSl").classList.toggle("bad", dd === "conflict");
    // preview
    var pv = $q("trNPreview");
    if (!okMargin || !P) pv.innerHTML = "—";
    else {
      var N = v.margin * v.lev, a = balN / N * 100, need = Math.max(0, (m.targetBalance || 110) - me.equity), b = need / N * 100;
      var cls = a < 0.5 ? "bad" : a < 1.5 ? "hot" : "";
      var goalP = gameTargetPrice(ref, side, v.margin, v.lev, me.balance, m.targetBalance || 110);
      pv.innerHTML = "ارزش پوزیشن <b>" + bdi("$" + N.toFixed(N < 100 ? 2 : 0)) + "</b> · لیکویید با حرکت <b class=\"" + cls + "\">" + bdi(a.toFixed(a < 1 ? 2 : 1) + "%") + "</b> خلاف جهت" +
        "<br>🎯 تارگت بازی $" + (m.targetBalance || 110) + " با " + (side === "long" ? "لانگ" : "شورت") + " در قیمت " + bdi(fmtLevel(goalP)) +
        " (حرکت ≈ " + bdi(b.toFixed(b < 1 ? 2 : 1) + "%") + " به نفع تو)";
    }
    // warnings / button state
    var w = "", info = false;
    if (!isFinite(v.margin) || v.margin <= 0) w = "مارجین را وارد کن";
    else if (v.margin < 1) w = "حداقل مارجین ۱ دلار است";
    else if (v.margin > balN + 1e-9) w = "مارجین از موجودی‌ات ($" + balN.toFixed(2) + ") بیشتر است";
    else if (dd === "conflict") w = "حد سود و حد ضرر با هم جور نیستند: برای لانگ سود بالاتر و ضرر پایین‌تر از قیمت فعلی است (شورت برعکس).";
    else if (lim && limitErr(lp, P)) w = limitErr(lp, P);
    else if (dd === "long" || dd === "short") { w = "حد سود/ضرر فعلی مخصوص " + (dd === "long" ? "لانگ" : "شورت") + " است."; info = true; }
    setWarn("trNWarn", w, info);
    var canOpen = m.phase === "playing" && feedFresh() && Date.now() >= S.introUntil && okMargin && dd !== "conflict" && !(lim && limitErr(lp, P));
    [["trLongBtn", "لانگ ▲", "خرید"], ["trShortBtn", "شورت ▼", "فروش"]].forEach(function (d) {
      var b = $q(d[0]); b.querySelector(".tr-dir-lbl").textContent = lim ? "سفارش " + d[1] : d[1];
      b.querySelector("small").textContent = lim && lp != null && !limitErr(lp, P) ? "ورود در " + fmtLevel(lp) : lim ? "قیمت را بنویس" : d[2];
    });
    $q("trLongBtn").disabled = !canOpen || dd === "short";
    $q("trShortBtn").disabled = !canOpen || dd === "long";
  }
  function paintNormal() {
    if (!isNormalMatch()) return;
    var m = S.match, me = myP(), sn = nowS();
    $q("trNBalance").textContent = "$" + (me ? me.equity : 100).toFixed(2);
    $q("trNTarget").textContent = "$" + (m.targetBalance || 110);
    $q("trNClock").textContent = fmtClock((m.endsAt || sn) - sn);
    var pos = me && me.position, playing = m.phase === "playing";
    if (!!pos !== !!S.hadPos) { S.hadPos = !!pos; if (pos) $q("trClosePct").value = 100; setTimeout(fitChart, 80); }
    var ord = me && me.order;
    $q("trNOpen").hidden = !!pos || !!ord || !playing;
    $q("trNOrder").hidden = !ord || !!pos || !playing;
    if (ord && !pos) paintOrderCard(ord);
    if (!S.formInit) { S.formInit = true; var fo = lsGet("tr_nform") === "1"; $q("trNForm").hidden = !fo; $q("trNSum").setAttribute("aria-expanded", fo ? "true" : "false"); }
    $q("trNPosition").hidden = !pos;
    var arena = $q("trArena");
    if (!pos) { arena.classList.remove("win", "lose"); paintNormalForm(); return; }
    var P = S.price || pos.entryPrice, s = sideSign(pos.dir);
    var pnl = pos.margin * pos.leverage * s * (P / pos.entryPrice - 1);
    var roe = pos.margin ? pnl / pos.margin * 100 : 0;
    var dirEl = $q("trNDir");
    dirEl.textContent = (pos.dir === "long" ? "لانگ ▲ " : "شورت ▼ ") + "\u2066" + pos.leverage + "x\u2069";
    dirEl.className = "tr-ndir " + pos.dir;
    var pe = $q("trNPnl");
    pe.textContent = (pnl >= 0 ? "+" : "−") + "$" + Math.abs(pnl).toFixed(2);
    pe.className = pnl >= 0 ? "pos" : "neg";
    var re = $q("trNRoe");
    re.textContent = (roe >= 0 ? "+" : "−") + Math.abs(roe).toFixed(1) + "%";
    re.className = "tr-nroe " + (roe >= 0 ? "pos" : "neg");
    $q("trNCard").className = "tr-ncard " + (pnl > 0.004 ? "win" : pnl < -0.004 ? "lose" : "");
    $q("trNPosInfo").innerHTML = "ورود " + bdi(fmtLevel(pos.entryPrice)) + " · الان " + bdi(fmtLevel(P)) + " · مارجین " + bdi("$" + pos.margin.toFixed(2)) +
      " · ارزش " + bdi("$" + (pos.margin * pos.leverage).toFixed(0));
    // gauge: entry in the middle; left = how far to the stop (SL, else liquidation), right = to the target
    var liq = pos.liquidationPrice, lossB = pos.sl != null ? pos.sl : liq;
    var lossD = lossB != null ? Math.abs(pos.entryPrice - lossB) : pos.entryPrice * 0.01;
    var goalP2 = pos.targetPrice != null ? pos.targetPrice
      : gameTargetPrice(pos.entryPrice, pos.dir, pos.margin, pos.leverage, me.balance, m.targetBalance || 110);
    var goal = pos.tp != null ? pos.tp : (goalP2 || pos.entryPrice + s * lossD), goalD = Math.max(1e-9, Math.abs(goal - pos.entryPrice));
    var mv = (P - pos.entryPrice) * s;
    var f = mv >= 0 ? 0.5 + 0.5 * Math.min(1, mv / goalD) : 0.5 - 0.5 * Math.min(1, -mv / Math.max(1e-9, lossD));
    $q("trNGaugeNow").style.left = (f * 100).toFixed(1) + "%";
    $q("trNGauge").querySelector(".entry").style.left = "50%";
    $q("trNGaugeL").textContent = (pos.sl != null ? "SL " : "LIQ ") + fmtLevel(lossB);
    $q("trNGaugeR").textContent = pos.tp != null ? "TP " + fmtLevel(goal) : "🎯 " + fmtLevel(goalP2);
    var dl = liq ? Math.abs(P - liq) / P * 100 : 0;
    var dt = goalP2 ? s * (goalP2 - P) / P * 100 : 0;
    $q("trNTargetPrice").innerHTML = goalP2
      ? "🎯 تارگت بازی $" + (m.targetBalance || 110) + " در قیمت " + bdi(fmtLevel(goalP2)) +
        (dt > 0.0001 ? " (" + bdi(dt.toFixed(dt < 1 ? 2 : 1) + "%") + " حرکت به نفع تو)" : " (رسیدی!)")
      : "🎯 تارگت بازی: —";
    $q("trNLiq").innerHTML = "لیکویید " + bdi(fmtLevel(liq)) + " (" + bdi(dl.toFixed(dl < 1 ? 2 : 1) + "%") + " فاصله)" + (pos.sl == null ? " · بدون حد ضرر" : "");
    $q("trNPosTpslSum").textContent = (pos.tp != null ? "TP " + fmtLevel(pos.tp) : "TP —") + " · " + (pos.sl != null ? "SL " + fmtLevel(pos.sl) : "SL —");
    arena.classList.toggle("win", pnl > 0.004); arena.classList.toggle("lose", pnl < -0.004);
    paintClosePanel(pos, pnl);
    paintAddPanel(myP(), pos, P);
    $q("trCloseBtn").disabled = !feedFresh();
    // TP/SL editors: follow the server unless the user is typing or has unsaved edits
    var key = pos.openedAt + "|" + pos.tp + "|" + pos.sl;
    var ae = document.activeElement, typing = ae === $q("trTp2") || ae === $q("trSl2");
    var tpE = $q("trTp2"), slE = $q("trSl2");
    if (V.posKey !== key && !typing) {
      V.posKey = key;
      tpE.value = pos.tp != null ? pos.tp.toFixed(2) : "";
      slE.value = pos.sl != null ? pos.sl.toFixed(2) : "";
    }
    var tpv = numOrNull("trTp2"), slv = numOrNull("trSl2");
    var dirty = (tpv || null) !== (pos.tp != null ? +pos.tp.toFixed(2) : null) || (slv || null) !== (pos.sl != null ? +pos.sl.toFixed(2) : null);
    var err = dirty ? validateLevels(pos.dir, P, tpv, slv) : null;
    tpE.classList.toggle("bad", !!err); slE.classList.toggle("bad", !!err);
    setWarn("trNWarn2", err || "", false);
    $q("trTpslBtn").disabled = !dirty || !!err || !feedFresh();
  }
  function paintStatuses(sn) {
    var me = myP(), opp = oppP();
    var os = $q("trOppStatus"), ms = $q("trMeStatus");
    os.textContent = playerStatus(opp, false, sn);
    os.className = opp && opp.open ? "hot" : "";
    ms.textContent = playerStatus(me, true, sn);
    ms.className = me && me.open ? "hot" : "";
  }
  function paintPriceHead() {
    var pe = $q("trPrice");
    var txt = fmtPrice(S.price);
    if (pe.textContent !== txt) {
      pe.textContent = txt;
      if (!REDUCED && S.lastPriceDir) {
        pe.classList.remove("tick-up", "tick-down"); void pe.offsetWidth;
        pe.classList.add(S.lastPriceDir > 0 ? "tick-up" : "tick-down");
      }
    }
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
    $q("trLiveChip").classList.toggle("down", !fresh);
  }
  function canEnter() {
    var m = S.match, me = myP();
    return !!m && m.phase === "playing" && !!me && !me.open && feedFresh() && !S.enterPending && Date.now() >= S.introUntil;
  }
  function paintButtons() {
    if (isNormalMatch()) { paintNormal(); $q("trResignBtn").disabled = !S.match || S.match.phase !== "playing"; return; }
    var ok = canEnter();
    $q("trUpBtn").disabled = !ok;
    $q("trDownBtn").disabled = !ok;
    var m = S.match;
    $q("trResignBtn").disabled = !m || m.phase !== "playing";
    var me = myP();
    $q("trActions").hidden = !!(me && me.open && m && m.phase === "playing");
  }
  function paintEntry() {
    if (isNormalMatch()) { $q("trCountWrap").hidden = true; return; }
    var me = myP(), wrap = $q("trCountWrap");
    var open = me && me.open && S.match && S.match.phase === "playing";
    if (!open) {
      wrap.hidden = true;
      $q("trArena").classList.remove("win", "lose");
      wrap.classList.remove("winning", "losing", "urgent");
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
    info.appendChild(document.createTextNode(" · ورود "));
    var b = document.createElement("b");
    b.setAttribute("dir", "ltr");
    b.textContent = fmtPrice(me.open.entryPrice);
    info.appendChild(b);
    paintDiff();
  }
  function paintDiff() {
    if (isNormalMatch()) { paintNormal(); return; }
    var me = myP(), el = $q("trDiff"), arena = $q("trArena"), wrap = $q("trCountWrap"), vd = $q("trVerdict");
    if (!me || !me.open || !S.price) { el.textContent = "—"; el.className = "tr-diff"; return; }
    var entry = me.open.entryPrice, diff = S.price - entry;
    var pct = entry ? diff / entry * 100 : 0;
    var winning = me.open.dir === "up" ? diff > 0 : diff < 0;
    var flat = diff === 0;
    el.textContent = (diff >= 0 ? "+" : "−") + "$" + Math.abs(diff).toFixed(2) + "  (" + (pct >= 0 ? "+" : "−") + Math.abs(pct).toFixed(3) + "%)";
    el.className = "tr-diff" + (flat ? "" : winning ? " win" : " lose");
    wrap.classList.toggle("winning", !flat && winning);
    wrap.classList.toggle("losing", !flat && !winning);
    vd.textContent = flat ? "برابر" : winning ? "داری می‌بری" : "داری می‌بازی";
    arena.classList.toggle("win", !flat && winning);
    arena.classList.toggle("lose", !flat && !winning);
  }
  function chipText(h) {
    if (h.pnl != null) return (h.dir === "long" ? "▲" : "▼") + " " + (h.pnl >= 0 ? "+" : "−") + "$" + Math.abs(h.pnl).toFixed(2);
    var kind = h.result === "win" ? "win" : h.result === "lose" ? "lose" : "void";
    return (h.dir === "up" ? "▲" : "▼") + " " + (kind === "win" ? "✓" : kind === "lose" ? "✗" : "—");
  }
  function chipDetail(h) {
    if (h.pnl != null) return (h.dir === "long" ? "لانگ" : "شورت") + " " + fa(h.leverage) + "x · ورود " + fmtPrice(h.entryPrice) +
      " ← خروج " + fmtPrice(h.exitPrice) + " · سود/ضرر " + fmtMoney(h.pnl) + " · موجودی $" + (h.balanceAfter || 0).toFixed(2);
    var base = (h.dir === "up" ? "بالا" : "پایین") + " · ورود " + fmtPrice(h.entryPrice);
    if (h.exitPrice == null) return base + " · باطل (قیمت در دسترس نبود)";
    var d = h.exitPrice - h.entryPrice;
    return base + " ← خروج " + fmtPrice(h.exitPrice) + " (" + fmtMoney(d) + ")" +
      (h.result === "win" ? " · درست ✓" : h.result === "lose" ? " · غلط ✗" : " · باطل (برابر)");
  }
  function chipEl(h) {
    var kind = h.pnl != null ? (h.pnl >= 0 ? "win" : "lose") : h.result === "win" ? "win" : h.result === "lose" ? "lose" : "void";
    var c = document.createElement("button");
    c.type = "button";
    c.className = "tr-chip " + kind;
    c.textContent = chipText(h);
    c.setAttribute("aria-label", chipDetail(h));
    c.addEventListener("click", function () { tToast(chipDetail(h)); });
    return c;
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
    hist.slice(-8).forEach(function (h) { box.appendChild(chipEl(h)); });
  }
  function paintCountdown(sn) {
    var me = myP(), wrap = $q("trCountWrap");
    if (!me || !me.open || !me.open.expiresAt) { PREV.countSec = -1; return; }
    var total = (S.match && S.match.expiryMs) || 60000;
    var left = Math.max(0, me.open.expiresAt - sn);
    var frac = Math.max(0, Math.min(1, left / total));
    $q("trRingFg").style.strokeDashoffset = String((150.8 * (1 - frac)).toFixed(1));
    $q("trCountFill").style.transform = "scaleX(" + frac.toFixed(3) + ")";
    var sec = Math.ceil(left / 1000);
    wrap.classList.toggle("urgent", left <= 10000 && left > 0);
    if (sec !== PREV.countSec) {
      PREV.countSec = sec;
      $q("trCountSec").textContent = fa(sec);
      if (S.inView && sec <= 5 && sec >= 1 && S.match && S.match.phase === "playing") sfx("count");
      else if (S.inView && sec === 10) sfx("beep");
    }
  }
  function howText(m, won) {
    var how = (m.result && m.result.how) || "points";
    if (m.mode === "normal") {
      if (how === "target") return won ? "زودتر از حریف به تارگت $" + fa(m.targetBalance || 110) + " رسیدی. آفرین!" : "حریف زودتر به تارگت رسید.";
      if (how === "liquidation") return won ? "حریف لیکویید شد!" : "لیکویید شدی؛ موجودی‌ات به صفر رسید.";
      if (how === "timecap") return won ? "وقت تمام شد و موجودی تو بیشتر بود." : "وقت تمام شد و موجودی حریف بیشتر بود.";
      if (how === "timecap-draw") return "وقت تمام شد و موجودی‌ها برابر بود؛ شرط‌ها برگشت.";
      if (how === "resign") return won ? "حریف تسلیم شد." : "تسلیم شدی.";
      if (how === "left") return won ? "حریف مسابقه را ترک کرد." : "از مسابقه خارج شدی.";
    }
    if (how === "resign") return won ? "حریف تسلیم شد." : "تسلیم شدی.";
    if (how === "left" || how === "disconnect" || how === "timeout")
      return won ? "حریف مسابقه را ترک کرد." : "از مسابقه خارج شدی.";
    return won ? "زودتر از حریف به " + fa(m.target || 3) + " امتیاز رسیدی. آفرین!" :
                 "حریف زودتر به " + fa(m.target || 3) + " امتیاز رسید. دفعهٔ بعد جبران می‌کنی.";
  }
  function paintResult() {
    var m = S.match, box = $q("trResult");
    if (!m || m.phase !== "finished" || S.resultDismissedFor === m.matchId) { box.hidden = true; stopConfetti(); return; }
    var wasHidden = box.hidden;
    var won = m.winner === m.myIdx, me = myP(), opp = oppP();
    var draw = m.winner === -2;
    box.hidden = false;
    $q("trResultCard").className = "tr-result-card" + (won ? "" : " lose");
    $q("trResultBadge").textContent = won ? "🏆" : "🎯";
    var t = $q("trResultTitle");
    t.textContent = draw ? "مساوی شد" : won ? "بردی!" : "این دور را باختی";
    t.className = "tr-result-title " + (won ? "win" : "lose");
    var amt = $q("trResultAmt");
    var profit = won ? ((m.pot != null ? m.pot : m.stake * 2) - m.stake) : m.stake;
    amt.textContent = draw ? "شرط برگشت" : m.stake ? ((won ? "+" : "−") + usd(profit)) : "تمرینی رایگان";
    amt.className = "tr-result-amt " + (won ? "pos" : "neg");
    $q("trResultWhy").textContent = howText(m, won);
    $q("trResultScore").textContent = m.mode === "normal"
      ? ("موجودی نهایی: تو $" + (me ? me.equity : 100).toFixed(2) + " — $" + (opp ? opp.equity : 100).toFixed(2) + " " + ((opp && opp.name) || "حریف") +
        (!m.stake ? " · بازی تمرینی" : m.vsBot ? " · بازی با ربات" : m.priv ? " · بازی دوستانه" : ""))
      : ("امتیاز نهایی: تو " + fa(me ? me.points || 0 : 0) + " — " + fa(opp ? opp.points || 0 : 0) + " " +
      ((opp && opp.name) || "حریف") +
      (!m.stake ? " · بازی تمرینی" : m.vsBot ? " · بازی با ربات" : m.priv ? " · بازی دوستانه" : ""));
    var rr = $q("trResultRounds");
    rr.innerHTML = "";
    ((me && me.history) || []).slice(-8).forEach(function (h) { rr.appendChild(chipEl(h)); });
    var again = $q("trAgainBtn");
    again.hidden = !!m.priv && !m.vsBot;
    again.disabled = bal() < m.stake;
    again.textContent = bal() < m.stake ? "موجودی کافی نیست" : "مسابقهٔ دوباره";
    $q("trReplayBtn").hidden = !(m.mode === "normal" && m.replay && m.replay.trace && m.replay.trace.length >= 2);
    if (wasHidden && won) startConfetti();
  }
  /* ---------- replay of a finished normal race: price path, both equities, every entry and exit ---------- */
  var RP = { data: null, my: 0, names: ["", ""], t: 0, dur: 1000, play: false, last: 0, raf: 0, len: 30 };
  function rpRate() { return Math.max(1, RP.dur / (RP.len * 1000)); }
  function rpTime(ms) { var q = Math.max(0, Math.round(ms / 1000)), h = Math.floor(q / 3600), mi = Math.floor(q % 3600 / 60), x = q % 60; return (h ? h + ":" + (mi < 10 ? "0" : "") : "") + mi + ":" + (x < 10 ? "0" : "") + x; }
  function rpLoad() {
    var m = S.match, r = m && m.replay;
    if (!r || !r.trace || r.trace.length < 2) return false;
    RP.data = r; RP.my = m.myIdx; RP.names = r.names || ["", ""];
    RP.dur = Math.max(1000, r.trace[r.trace.length - 1][0]);
    return true;
  }
  function rpAt(t) { // last trace row at or before t
    var tr = RP.data.trace, lo = 0, hi = tr.length - 1;
    while (lo < hi) { var mid = (lo + hi + 1) >> 1; if (tr[mid][0] <= t) lo = mid; else hi = mid - 1; }
    return tr[lo];
  }
  function rpWho(i) { return i === RP.my ? "تو" : (RP.names[i] || "حریف"); }
  function rpEventText(e) {
    var d = e.dir === "long" ? "لانگ" : "شورت", who = rpWho(e.i), sg = function (n) { return (n >= 0 ? "+" : "−") + "$" + Math.abs(n).toFixed(2); };
    if (e.type === "open") return who + ": " + d + " " + "\u2066" + e.leverage + "x\u2069" + " در " + bdi(fmtLevel(e.price)) + (e.via === "limit" ? " (از سفارش)" : "");
    if (e.type === "add") return who + ": به پوزیشن " + bdi("$" + e.margin.toFixed(2)) + " اضافه کرد";
    if (e.type === "order") return who + ": سفارش " + d + " در " + bdi(fmtLevel(e.price)) + " گذاشت";
    if (e.type === "cancel") return who + ": سفارش لغو شد";
    var why = e.reason === "tp" ? "حد سود" : e.reason === "sl" ? "حد ضرر" : e.reason === "liquidation" ? "لیکوئید" : e.reason === "target" ? "رسید به تارگت" : e.partial ? "بستن بخشی" : "بستن";
    return who + ": " + why + " " + bdi(sg(e.pnl || 0));
  }
  function rpDraw() {
    var cv = $q("trRpCanvas"), dpr = Math.min(2, window.devicePixelRatio || 1), W = cv.clientWidth, H = cv.clientHeight;
    if (!W || !H) return;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
    var g = cv.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = "#000"; g.fillRect(0, 0, W, H);
    var tr = RP.data.trace, ev = RP.data.events, dur = RP.dur, t = RP.t, i, e;
    var padL = 8, padR = 56, x0 = padL, x1 = W - padR, pw = x1 - x0;
    var pT = 10, pB = Math.round(H * 0.6), eT = pB + 16, eB = H - 20;
    function X(tt) { return x0 + Math.min(1, tt / dur) * pw; }
    var lo = Infinity, hi = -Infinity;
    for (i = 0; i < tr.length; i++) { lo = Math.min(lo, tr[i][1]); hi = Math.max(hi, tr[i][1]); }
    ev.forEach(function (q) { if (q.price) { lo = Math.min(lo, q.price); hi = Math.max(hi, q.price); } });
    var sp = Math.max(hi - lo, hi * 0.0004); lo -= sp * 0.08; hi += sp * 0.08;
    function Y(p) { return pT + (hi - p) / (hi - lo) * (pB - pT); }
    // price axis labels
    g.font = "700 10px system-ui, sans-serif"; g.fillStyle = "#6f7b86"; g.textAlign = "left";
    [hi, (hi + lo) / 2, lo].forEach(function (p) { g.fillText(Math.round(p).toLocaleString("en-US"), x1 + 5, Y(p) + 3.5); });
    // candles (or a path when the race was short)
    if (tr.length >= 24) {
      var nb = Math.max(8, Math.min(64, Math.floor(pw / 6), Math.floor(tr.length / 2))), bk = [];
      for (i = 0; i < tr.length; i++) {
        var k = Math.min(nb - 1, Math.floor(tr[i][0] / dur * nb)), pr = tr[i][1];
        if (!bk[k]) bk[k] = { o: pr, h: pr, l: pr, c: pr }; else { bk[k].h = Math.max(bk[k].h, pr); bk[k].l = Math.min(bk[k].l, pr); bk[k].c = pr; }
      }
      var cw = pw / nb, prev = null;
      for (var b = 0; b < nb; b++) {
        var c = bk[b]; if (!c) continue;
        if (prev) c.o = prev.c; prev = c;
        var up = c.c >= c.o, bx = x0 + b * cw + cw * .5, shown = (b * dur / nb) <= t;
        g.globalAlpha = shown ? 1 : .22; g.strokeStyle = g.fillStyle = up ? TR_UP : TR_DN; g.lineWidth = 1;
        g.beginPath(); g.moveTo(bx, Y(c.h)); g.lineTo(bx, Y(c.l)); g.stroke();
        var by = Y(Math.max(c.o, c.c)), bh = Math.max(1.5, Math.abs(Y(c.o) - Y(c.c)));
        g.fillRect(bx - cw * .32, by, cw * .64, bh);
      }
      g.globalAlpha = 1;
    } else {
      [[0, 1, .25], [1, 0, 1]].forEach(function (pass) {
        g.strokeStyle = "#cfd8dc"; g.globalAlpha = pass[2]; g.lineWidth = 1.6; g.beginPath(); var started = false;
        for (i = 0; i < tr.length; i++) {
          var ok = pass[2] === 1 ? tr[i][0] <= t : true; if (!ok) break;
          var px = X(tr[i][0]), py = Y(tr[i][1]); if (!started) { g.moveTo(px, py); started = true; } else g.lineTo(px, py);
        }
        g.stroke(); g.globalAlpha = 1;
      });
    }
    // entries / exits
    ev.forEach(function (q) {
      if (q.t > t || !q.price) return;
      var mine = q.i === RP.my, x = X(q.t), y = Y(q.price), col = mine ? "#00ff7f" : "#ffb02e", r = mine ? 6.5 : 5;
      if (q.type === "open") {
        g.fillStyle = col; g.beginPath();
        if (q.dir === "long") { g.moveTo(x, y - r); g.lineTo(x + r, y + r * .8); g.lineTo(x - r, y + r * .8); } else { g.moveTo(x, y + r); g.lineTo(x + r, y - r * .8); g.lineTo(x - r, y - r * .8); }
        g.closePath(); g.fill();
      } else if (q.type === "add") {
        g.strokeStyle = col; g.lineWidth = 2; g.beginPath(); g.moveTo(x - r * .7, y); g.lineTo(x + r * .7, y); g.moveTo(x, y - r * .7); g.lineTo(x, y + r * .7); g.stroke();
      } else if (q.type === "close") {
        var win = (q.pnl || 0) >= 0; g.fillStyle = win ? TR_UP : TR_DN; g.beginPath(); g.arc(x, y, r, 0, 6.283); g.fill();
        g.lineWidth = 2; g.strokeStyle = col; g.beginPath(); g.arc(x, y, r + 1.5, 0, 6.283); g.stroke();
        g.fillStyle = "#001"; g.font = "900 9px system-ui, sans-serif"; g.textAlign = "center"; g.fillText(win ? "✓" : "✗", x, y + 3.2);
      } else if (q.type === "order") {
        g.strokeStyle = "#4ad8ff"; g.lineWidth = 1.6; g.beginPath(); g.moveTo(x, y - r); g.lineTo(x + r, y); g.lineTo(x, y + r); g.lineTo(x - r, y); g.closePath(); g.stroke();
      }
    });
    // playhead
    var px0 = X(t); g.strokeStyle = "rgba(255,255,255,.55)"; g.lineWidth = 1; g.beginPath(); g.moveTo(px0, pT - 4); g.lineTo(px0, eB); g.stroke();
    // equities
    var emin = Infinity, emax = -Infinity;
    tr.forEach(function (r) { emin = Math.min(emin, r[2], r[3]); emax = Math.max(emax, r[2], r[3]); });
    emin = Math.min(emin, 100); emax = Math.max(emax, 110); var es = Math.max(emax - emin, 1); emin -= es * .08; emax += es * .08;
    function EY(v) { return eT + (emax - v) / (emax - emin) * (eB - eT); }
    g.strokeStyle = "rgba(255,255,255,.16)"; g.lineWidth = 1; g.setLineDash([3, 4]);
    [100, 110].forEach(function (lv) { g.beginPath(); g.moveTo(x0, EY(lv)); g.lineTo(x1, EY(lv)); g.stroke(); });
    g.setLineDash([]); g.fillStyle = "#6f7b86"; g.font = "700 10px system-ui, sans-serif"; g.textAlign = "left";
    g.fillText("$110", x1 + 5, EY(110) + 3.5); g.fillText("$100", x1 + 5, EY(100) + 3.5);
    [[2, RP.my === 0 ? "#00ff7f" : "#ffb02e"], [3, RP.my === 1 ? "#00ff7f" : "#ffb02e"]].forEach(function (cfg) {
      g.strokeStyle = cfg[1]; g.lineWidth = 2; g.beginPath();
      var started = false, last = null;
      for (i = 0; i < tr.length; i++) { if (tr[i][0] > t) break; var qx = X(tr[i][0]), qy = EY(tr[i][cfg[0]]); if (!started) { g.moveTo(qx, qy); started = true; } else g.lineTo(qx, qy); last = [qx, qy]; }
      g.stroke();
      if (last) { g.fillStyle = cfg[1]; g.beginPath(); g.arc(last[0], last[1], 3.5, 0, 6.283); g.fill(); g.fillText("$" + rpAt(t)[cfg[0]].toFixed(2), x1 + 5, Math.max(eT + 8, Math.min(eB, last[1])) + 3.5); }
    });
    g.fillStyle = "#6f7b86"; g.textAlign = "left"; g.fillText("موجودی", x0, eT - 4);
    g.textAlign = "left"; g.fillText("0:00", x0, H - 5); g.textAlign = "right"; g.fillText(rpTime(dur), x1, H - 5);
    // time + seek + log
    $q("trRpTime").textContent = rpTime(t);
    $q("trRpSeek").value = String(Math.round(t / dur * 1000));
    var shownEv = ev.filter(function (q) { return q.t <= t; }).slice(-4), log = $q("trRpLog");
    var html = shownEv.map(function (q) { return "<div class=\"" + (q.i === RP.my ? "me" : "opp") + "\">" + bdi(rpTime(q.t)) + " · " + rpEventText(q) + "</div>"; }).join("");
    if (html !== RP.logHtml) { RP.logHtml = html; log.innerHTML = html || "<div class=\"empty\">هنوز رویدادی نیست؛ پخش را شروع کن.</div>"; }
  }
  function rpFrame(ts) {
    RP.raf = 0;
    if ($q("trReplay").hidden) return;
    if (RP.play) {
      var dt = RP.last ? Math.min(100, ts - RP.last) : 16; RP.last = ts;
      RP.t = Math.min(RP.dur, RP.t + dt * rpRate());
      if (RP.t >= RP.dur) { RP.play = false; $q("trRpPlay").textContent = "↻"; }
    } else RP.last = 0;
    rpDraw();
    if (RP.play) RP.raf = requestAnimationFrame(rpFrame);
  }
  function rpKick() { if (!RP.raf && !$q("trReplay").hidden) RP.raf = requestAnimationFrame(rpFrame); }
  function openReplay() {
    if (!rpLoad()) { tToast("داده‌ای برای بازپخش نیست"); return; }
    RP.t = 0; RP.play = true; RP.last = 0; RP.logHtml = null;
    $q("trRpOppName").textContent = "● " + (RP.names[1 - RP.my] || "حریف");
    $q("trRpPlay").textContent = "⏸";
    $q("trReplay").hidden = false; sfx("tick"); haptic("light");
    rpDraw(); rpKick();
  }
  function closeReplay() { RP.play = false; if (RP.raf) cancelAnimationFrame(RP.raf); RP.raf = 0; $q("trReplay").hidden = true; }
  function wireReplay() {
    $q("trReplayBtn").addEventListener("click", openReplay);
    $q("trRpClose").addEventListener("click", closeReplay);
    $q("trRpPlay").addEventListener("click", function () {
      if (!RP.data) return;
      if (RP.t >= RP.dur) RP.t = 0;
      RP.play = !RP.play; $q("trRpPlay").textContent = RP.play ? "⏸" : "▶"; rpKick(); if (!RP.play) rpDraw();
    });
    $q("trRpSeek").addEventListener("input", function () {
      if (!RP.data) return;
      RP.t = Number(this.value) / 1000 * RP.dur; RP.play = false; $q("trRpPlay").textContent = "▶"; rpDraw();
    });
    [].forEach.call($q("trRpLen").children, function (b) {
      b.addEventListener("click", function () {
        RP.len = Number(b.getAttribute("data-len")) || 30;
        [].forEach.call($q("trRpLen").children, function (x) { x.classList.toggle("on", x === b); });
      });
    });
    window.addEventListener("keydown", function (ev) { if (ev.key === "Escape" && !$q("trReplay").hidden) closeReplay(); });
    window.addEventListener("resize", function () { if (!$q("trReplay").hidden && RP.data) rpDraw(); });
  }
  function dismissResult() {
    closeReplay();
    if (S.match) S.resultDismissedFor = S.match.matchId;
    S.match = null;
    PREV.matchId = null; PREV.finishedId = null; PREV.myResolvedAt = 0; PREV.oppPoints = 0; PREV.myPoints = 0; PREV.oppOpenAt = 0;
    stopConfetti();
    clearIntro();
    renderSetup();
    tSend({ type: "trade_lobby" });
  }

  /* ---------- result pop + particles ---------- */
  function showPop(text, kind) {
    var el = $q("trPop");
    clearTimeout(S.popTimer);
    el.hidden = true; void el.offsetWidth;
    el.textContent = text; el.className = "tr-pop " + kind; el.hidden = false;
    S.popTimer = setTimeout(function () { el.hidden = true; }, 2300);
  }
  function burst(x, y, kind) {
    if (REDUCED) return;
    var n = kind === "win" ? 34 : 14;
    var cols = kind === "win" ? ["#00ff7f", "#ffd470", "#ffffff", "#ffb02e"] : ["#ff2b4a", "#ff8fa3"];
    for (var i = 0; i < n; i++) {
      var a = kind === "win" ? Math.random() * 6.283 : (Math.PI / 2 + (Math.random() - 0.5) * 1.6);
      var sp = (kind === "win" ? 1.2 + Math.random() * 3.6 : 0.8 + Math.random() * 2);
      CH.parts.push({ x: x, y: y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - (kind === "win" ? 1.2 : 0), life: 1, d: 0.012 + Math.random() * 0.014,
        s: 2 + Math.random() * 2.6, c: cols[i % cols.length], g: kind === "win" ? 0.05 : 0.09 });
    }
  }
  var conf = { raf: 0, parts: [], c: null, g: null, w: 0, h: 0 };
  function startConfetti() {
    if (REDUCED) return;
    var c = $q("trConfetti"); if (!c) return;
    var box = $q("trResult"), dpr = Math.min(2, window.devicePixelRatio || 1);
    conf.w = box.clientWidth || 340; conf.h = box.clientHeight || 500;
    c.width = conf.w * dpr; c.height = conf.h * dpr;
    conf.c = c; conf.g = c.getContext("2d"); conf.g.setTransform(dpr, 0, 0, dpr, 0, 0);
    conf.parts = [];
    var cols = ["#00ff7f", "#ff2b4a", "#ffb02e", "#ffd470", "#ffffff"];
    for (var i = 0; i < 90; i++) {
      conf.parts.push({ x: Math.random() * conf.w, y: -20 - Math.random() * conf.h * 0.6, vx: (Math.random() - 0.5) * 1.6, vy: 1.6 + Math.random() * 2.6,
        r: Math.random() * 6.283, vr: (Math.random() - 0.5) * 0.3, w: 5 + Math.random() * 6, h: 3 + Math.random() * 4, c: cols[i % cols.length] });
    }
    cancelAnimationFrame(conf.raf);
    var t0 = performance.now();
    (function loop(t) {
      conf.g.clearRect(0, 0, conf.w, conf.h);
      var alive = 0;
      conf.parts.forEach(function (p) {
        p.x += p.vx; p.y += p.vy; p.r += p.vr; p.vy += 0.015;
        if (p.y < conf.h + 20) alive++;
        conf.g.save(); conf.g.translate(p.x, p.y); conf.g.rotate(p.r);
        conf.g.fillStyle = p.c; conf.g.fillRect(-p.w / 2, -p.h / 2, p.w, p.h); conf.g.restore();
      });
      if (alive && t - t0 < 6000) conf.raf = requestAnimationFrame(loop);
      else { conf.g.clearRect(0, 0, conf.w, conf.h); conf.raf = 0; }
    })(t0);
  }
  function stopConfetti() {
    if (conf.raf) cancelAnimationFrame(conf.raf);
    conf.raf = 0;
    if (conf.g) conf.g.clearRect(0, 0, conf.w, conf.h);
  }

  /* ---------- intro splash ---------- */
  function clearIntro() {
    S.introTimers.forEach(clearTimeout); S.introTimers = [];
    S.introUntil = 0;
    var el = $q("trIntro"); if (el) el.hidden = true;
  }
  function runIntro(m) {
    clearIntro();
    var me = myP(), opp = oppP();
    $q("trIntroMe").textContent = (me && me.name) || "تو";
    $q("trIntroOpp").textContent = (opp && opp.name) || "حریف";
    $q("trIntroMeAv").textContent = ((me && me.name) || "تو").trim().charAt(0) || "تو";
    var oa = $q("trIntroOppAv");
    oa.textContent = opp && opp.isBot ? "🤖" : (((opp && opp.name) || "؟").trim().charAt(0) || "؟");
    oa.classList.toggle("bot", !!(opp && opp.isBot));
    $q("trIntroPot").textContent = m.stake ? ("پات " + ltr(usd(m.pot != null ? m.pot : m.stake * 2))) : "بازی تمرینی";
    var cnt = $q("trIntroCount"), steps = ["۳", "۲", "۱", "شروع!"], el = $q("trIntro");
    el.hidden = false;
    S.introUntil = Date.now() + 2800;
    cnt.textContent = "";
    steps.forEach(function (s, i) {
      S.introTimers.push(setTimeout(function () {
        cnt.textContent = s; cnt.classList.remove("beat"); void cnt.offsetWidth; cnt.classList.add("beat");
        sfx(i === 3 ? "go" : "count"); if (i === 3) haptic("heavy");
      }, 500 + i * 640));
    });
    S.introTimers.push(setTimeout(finishIntro, 2800));
    el.onclick = finishIntro;
  }
  function finishIntro() {
    S.introTimers.forEach(clearTimeout); S.introTimers = [];
    S.introUntil = 0;
    $q("trIntro").hidden = true;
    if (S.match) paintButtons();
    showCoach();
    setTimeout(fitChart, 120);
  }
  function showCoach() {
    var c = $q("trCoach");
    var key = isNormalMatch() ? "tr_coach_normal" : "tr_coach";
    if (lsGet(key) === "1" || !S.match || S.match.phase !== "playing") { c.hidden = true; return; }
    c.querySelector("span").textContent = isNormalMatch()
      ? "با ۱۰۰ دلار شروع می‌کنی؛ لانگ یا شورت با اهرم بزن و زودتر از حریف به ۱۱۰ دلار برس. لیکویید شدن یعنی باخت؛ سقف مسابقه ۲ ساعت است."
      : "نمودار را نگاه کن و بالا یا پایین را بزن. ۶۰ ثانیه بعد، قیمت با لحظهٔ ورود مقایسه می‌شود؛ درست = ۱ امتیاز.";
    c.hidden = false;
  }
  function hideCoach(save) {
    $q("trCoach").hidden = true;
    if (save) lsSet(isNormalMatch() ? "tr_coach_normal" : "tr_coach", "1");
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
    CH.bgGrad = "#000000";
  }
  function rr(g, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    g.beginPath();
    g.moveTo(x + r, y);
    g.arcTo(x + w, y, x + w, y + h, r);
    g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r);
    g.arcTo(x, y, x + w, y, r);
    g.closePath();
  }
  function tag(g, text, x, y, fill, ink, align) {
    g.font = "800 10.5px system-ui, sans-serif";
    var w = g.measureText(text).width + 12;
    var x0 = align === "right" ? x - w : x;
    g.fillStyle = fill; rr(g, x0, y, w, 18, 6); g.fill();
    g.fillStyle = ink; g.textAlign = "left"; g.fillText(text, x0 + 6, y + 12.8);
    return w;
  }
  function openTrade() {
    var me = myP();
    if (!S.match || S.match.phase !== "playing" || !me) return null;
    if (isNormalMatch()) {
      if (!me.position) return null;
      return { dir: me.position.dir === "long" ? "up" : "down", entryPrice: me.position.entryPrice,
        enteredAt: me.position.openedAt, expiresAt: null, tp: me.position.tp, sl: me.position.sl, normal: true };
    }
    return me.open || null;
  }
  function tpSlLines(g, geo, ys, open) {
    if (!open || !open.normal) return;
    g.save(); g.beginPath(); g.rect(geo.padL, geo.padT, geo.plotW, geo.plotH); g.clip();
    if (open.tp) { g.strokeStyle = "rgba(0,255,127,.5)"; g.lineWidth = 1;
      g.beginPath(); g.moveTo(geo.padL, ys.Y(open.tp)); g.lineTo(geo.plotR, ys.Y(open.tp)); g.stroke(); }
    if (open.sl) { g.strokeStyle = "rgba(255,43,74,.5)"; g.lineWidth = 1;
      g.beginPath(); g.moveTo(geo.padL, ys.Y(open.sl)); g.lineTo(geo.plotR, ys.Y(open.sl)); g.stroke(); }
    g.restore();
    if (open.tp) tag(g, "TP " + Math.round(open.tp).toLocaleString("en-US"), geo.plotR - 4, Math.max(geo.padT, ys.Y(open.tp) - 19), "rgba(0,60,30,.92)", TR_UP, "right");
    if (open.sl) tag(g, "SL " + Math.round(open.sl).toLocaleString("en-US"), geo.plotR - 4, Math.min(geo.padT + geo.plotH - 18, ys.Y(open.sl) + 2), "rgba(70,0,16,.92)", "#ff8fa3", "right");
  }
  function frame(now) {
    if (!cctx || !CH.w) return;
    var g = cctx, w = CH.w, h = CH.h;
    try { g.direction = "ltr"; } catch (e) {}
    g.fillStyle = CH.bgGrad || "#000000";
    g.fillRect(0, 0, w, h);
    var geo = { padL: 6, padR: 72, padT: 14, padB: 20 };
    geo.plotW = w - geo.padL - geo.padR; geo.plotH = h - geo.padT - geo.padB; geo.plotR = geo.padL + geo.plotW;
    if (!CH.disp) {
      g.fillStyle = "rgba(200,200,200,.75)"; g.font = "700 13px system-ui, sans-serif"; g.textAlign = "center";
      g.fillText(S.fresh ? "در حال دریافت قیمت…" : "اتصال قیمت قطع است", w / 2, h / 2);
      return;
    }
    if (S.chartMode === "tick") drawTicks(g, geo, now); else drawCandles(g, geo, now);
    drawParts(g);
    if (!S.fresh) { g.fillStyle = "rgba(0,0,0,.45)"; g.fillRect(0, 0, w, h); }
  }
  function yScale(geo, lo, hi, target) {
    // smooth the visible range so the chart never jumps
    var span = Math.max(hi - lo, CH.disp * 0.00035);
    var mid = (hi + lo) / 2;
    lo = mid - span * 0.64; hi = mid + span * 0.64;
    if (!CH.dMin || !CH.dMax) { CH.dMin = lo; CH.dMax = hi; }
    else { var k = REDUCED ? 1 : 0.1; CH.dMin += (lo - CH.dMin) * k; CH.dMax += (hi - CH.dMax) * k; }
    var dm = CH.dMin, dx = CH.dMax;
    return {
      Y: function (p) { return geo.padT + (dx - p) / (dx - dm) * geo.plotH; },
      span: dx - dm, min: dm, max: dx
    };
  }
  function gridY(g, geo, ys) {
    var f = axisFmt(ys.span);
    g.font = "600 10px system-ui, sans-serif"; g.textAlign = "left";
    for (var i = 0; i <= 4; i++) {
      var p = ys.min + ys.span * i / 4, y = ys.Y(p);
      g.fillStyle = "rgba(160,160,160,.85)";
      g.fillText(f(p), geo.plotR + 6, y + 3.5);
    }
  }
  function dirCol(dir) { return dir === "up" ? TR_UP : TR_DN; }
  function dirRgba(dir, a) { return dir === "up" ? "rgba(0,255,127," + a + ")" : "rgba(255,43,74," + a + ")"; }
  function entryShadow(g, geo, xs, xe, nowX, ey, dir) {
    // Binary-options style (Quotex/Pocket Option, Amir 2026-12-15):
    // NO frame/ring around the entry candle, NO band, NO arrow over
    // the candles. Just a solid transparent horizontal entry-price
    // line across the chart (direction-tinted) and a vertical expiry
    // line, both drawn BEFORE the candles/line so the data always
    // renders crisply on top. Entry price + direction live on the
    // right-axis tag; the countdown sits on the expiry line.
    g.save();
    g.beginPath(); g.rect(geo.padL, geo.padT, geo.plotW, geo.plotH); g.clip();
    g.lineWidth = 1;
    // vertical entry line, faint direction-tinted shadow
    g.strokeStyle = dirRgba(dir, 0.2);
    g.beginPath(); g.moveTo(xs, geo.padT); g.lineTo(xs, geo.padT + geo.plotH); g.stroke();
    // vertical expiry line, neutral shadow (binary only)
    if (isFinite(xe)) {
      g.strokeStyle = "rgba(255,255,255,.3)";
      g.beginPath(); g.moveTo(xe, geo.padT); g.lineTo(xe, geo.padT + geo.plotH); g.stroke();
    }
    // horizontal entry-price line across the chart, behind the data
    g.strokeStyle = dirRgba(dir, 0.45);
    g.beginPath(); g.moveTo(geo.padL, ey); g.lineTo(geo.plotR, ey); g.stroke();
    g.restore();
  }
  function entryMarker(g, x, y, dir) {
    // Tiny marker ON the entry line at the entry point only (binary-
    // options style): a small direction triangle sitting on the line,
    // drawn on the top layer so later candles never cover it, small
    // enough not to cover the entry candle body.
    g.save();
    g.fillStyle = dirCol(dir); g.strokeStyle = "rgba(0,0,0,.85)"; g.lineWidth = 1; g.lineJoin = "round";
    g.beginPath();
    if (dir === "up") { g.moveTo(x, y - 5); g.lineTo(x - 4, y + 2); g.lineTo(x + 4, y + 2); }
    else { g.moveTo(x, y + 5); g.lineTo(x - 4, y - 2); g.lineTo(x + 4, y - 2); }
    g.closePath(); g.fill(); g.stroke();
    g.restore();
  }
  function expiryTimerTag(g, geo, xe, secL) {
    // Countdown pill at the top of the expiry line (binary-options
    // style), clamped inside the plot so it never spills over the
    // price axis.
    var txt = "⏱ " + fa(secL) + "ث";
    g.font = "800 10.5px system-ui, sans-serif";
    var w = g.measureText(txt).width + 12;
    var x0 = Math.max(geo.padL + 2, Math.min(geo.plotR - w - 2, xe - w / 2));
    g.fillStyle = "rgba(20,20,20,.92)"; rr(g, x0, geo.padT + 3, w, 18, 6); g.fill();
    g.strokeStyle = "rgba(255,255,255,.55)"; g.lineWidth = 1; rr(g, x0 + 0.5, geo.padT + 3.5, w - 1, 17, 6); g.stroke();
    g.fillStyle = "#ffffff"; g.textAlign = "center"; g.fillText(txt, x0 + w / 2, geo.padT + 15.8);
  }
  function entryTag(g, geo, ys, open, lastY) {
    // Entry price sits on the right price axis, never over the candles
    // (the old in-plot flag pill covered them). The full entry info is
    // also shown in the count panel below the chart.
    var ey = ys.Y(open.entryPrice);
    var txt = (open.dir === "up" ? "▲" : "▼") + Math.round(open.entryPrice).toLocaleString("en-US");
    g.font = "800 10.5px system-ui, sans-serif";
    var w = Math.min(geo.padR - 2, g.measureText(txt).width + 10);
    var ty = Math.max(geo.padT, Math.min(geo.padT + geo.plotH - 18, ey - 9));
    // keep clear of the live price tag on the same axis
    var py = Math.max(geo.padT, Math.min(geo.padT + geo.plotH - 19, lastY - 9.5));
    if (Math.abs(ty - py) < 20) ty = py >= geo.padT + 20 ? py - 20 : py + 20;
    ty = Math.max(geo.padT, Math.min(geo.padT + geo.plotH - 18, ty));
    g.fillStyle = "rgba(20,20,20,.92)"; rr(g, geo.plotR + 3, ty, w, 18, 6); g.fill();
    g.strokeStyle = dirRgba(open.dir, 0.85); g.lineWidth = 1; rr(g, geo.plotR + 3.5, ty + 0.5, w - 1, 17, 6); g.stroke();
    g.fillStyle = dirCol(open.dir); g.textAlign = "center"; g.fillText(txt, geo.plotR + 3 + w / 2, ty + 12.8);
  }
  function priceTag(g, geo, ys, lastY, winning, open) {
    var ptag = CH.disp.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    g.font = "800 10.5px system-ui, sans-serif";
    var pw = Math.min(geo.padR - 2, g.measureText(ptag).width + 10);
    var py = Math.max(geo.padT, Math.min(geo.padT + geo.plotH - 19, lastY - 9.5));
    g.fillStyle = !S.fresh ? "#555555" : open ? (winning ? TR_UP : TR_DN) : "#ffffff";
    rr(g, geo.plotR + 3, py, pw, 19, 6); g.fill();
    g.fillStyle = open ? (winning ? "#04150a" : "#fff") : "#000000"; g.textAlign = "center";
    g.fillText(ptag, geo.plotR + 3 + pw / 2, py + 13.5);
  }
  function liveDot(g, x, y, open, winning, now) {
    if (open && open.expiresAt) {
      var total = (S.match && S.match.expiryMs) || 60000;
      var frac = Math.max(0, Math.min(1, (open.expiresAt - nowS()) / total));
      g.strokeStyle = winning ? TR_UP : TR_DN; g.lineWidth = 3; g.lineCap = "round";
      g.beginPath(); g.arc(x, y, 10, -Math.PI / 2, -Math.PI / 2 + frac * 6.283); g.stroke(); g.lineCap = "butt";
    }
    g.fillStyle = "#ffffff"; g.beginPath(); g.arc(x, y, 4.3, 0, 6.283); g.fill();
    g.strokeStyle = "#ffb02e"; g.lineWidth = 2; g.stroke();
  }
  function drawTicks(g, geo, now) {
    var sn = nowS(), open = openTrade(), span = 120000 / (S.zoom || 1);
    var wantPad = open && open.expiresAt ? Math.max(8000, open.expiresAt - sn + 6000) : 16000;
    if (!CH.padInit) { CH.pad = wantPad; CH.padInit = true; } else CH.pad += (wantPad - CH.pad) * (REDUCED ? 1 : 0.07);
    var tR = sn + CH.pad, tL = tR - span;
    function X(t) { return geo.padL + (t - tL) / span * geo.plotW; }
    var pts = [], i;
    for (i = TK.length - 1; i >= 0; i--) { pts.push(TK[i]); if (TK[i].t < tL - 4000) break; }
    pts.reverse();
    var lo = Infinity, hi = -Infinity;
    pts.forEach(function (t) { if (t.t >= tL && t.p < lo) lo = t.p; if (t.t >= tL && t.p > hi) hi = t.p; });
    if (!isFinite(lo)) { lo = hi = CH.disp; }
    lo = Math.min(lo, CH.disp); hi = Math.max(hi, CH.disp);
    if (open) { lo = Math.min(lo, open.entryPrice); hi = Math.max(hi, open.entryPrice);
      if (open.tp) { lo = Math.min(lo, open.tp); hi = Math.max(hi, open.tp); }
      if (open.sl) { lo = Math.min(lo, open.sl); hi = Math.max(hi, open.sl); } }
    var ys = yScale(geo, lo, hi), Y = ys.Y;
    gridY(g, geo, ys);
    // time grid: every 15s, label every 30s (moves with the data)
    g.font = "600 9.5px system-ui, sans-serif"; g.textAlign = "center";
    for (var t = Math.ceil(tL / 15000) * 15000; t < tR; t += 15000) {
      var x = X(t); if (x < geo.padL + 14 || x > geo.plotR - 14) continue;
      var lab = (Math.round(t / 15000) % 2 === 0);
      if (lab) { g.fillStyle = "rgba(140,140,140,.8)"; g.fillText(clock2(t), x, geo.padT + geo.plotH + 14); }
    }
    var nowX = X(sn);
    // price path (decimated to ~1.5px, smoothed through midpoints)
    var path = [], lastx = -9;
    pts.forEach(function (p) { var px = X(p.t); if (px - lastx >= 1.5 || p === pts[pts.length - 1]) { path.push([px, Y(p.p)]); lastx = px; } });
    path.push([nowX, Y(CH.disp)]);
    var lastY = Y(CH.disp);
    function trace(close) {
      g.beginPath();
      path.forEach(function (q, k) {
        if (!k) { g.moveTo(q[0], q[1]); return; }
        var pr = path[k - 1], mx = (pr[0] + q[0]) / 2, my = (pr[1] + q[1]) / 2;
        g.quadraticCurveTo(pr[0], pr[1], mx, my);
      });
      g.lineTo(nowX, lastY);
    }
    if (open) { entryShadow(g, geo, X(open.enteredAt), open.expiresAt ? X(open.expiresAt) : NaN, nowX, Y(open.entryPrice), open.dir); tpSlLines(g, geo, ys, open); }
    g.save(); g.beginPath(); g.rect(geo.padL, geo.padT - 2, geo.plotW, geo.plotH + 4); g.clip();
    trace();
    g.strokeStyle = "#ffffff"; g.lineWidth = 2; g.lineJoin = "round"; g.lineCap = "round"; g.stroke();
    g.restore(); g.lineCap = "butt";
    var winning = false;
    if (open) {
      winning = open.dir === "up" ? CH.disp > open.entryPrice : CH.disp < open.entryPrice;
      var ey = Y(open.entryPrice), xs = X(open.enteredAt), xe2 = open.expiresAt ? X(open.expiresAt) : -9999;
      // Binary-options style: lines behind the data (entryShadow
      // above); on top only the tiny on-line entry marker, the
      // expiry countdown pill, axis tags and the bottom chip.
      g.strokeStyle = dirCol(open.dir); g.lineWidth = 2.5;
      g.beginPath(); g.moveTo(geo.plotR - 5, ey); g.lineTo(geo.plotR, ey); g.stroke();
      if (xs >= geo.padL - 4 && xs <= geo.plotR) entryMarker(g, xs, ey, open.dir);
      if (xe2 <= geo.plotR + 2 && xe2 >= geo.padL) {
        g.strokeStyle = "#ffffff"; g.lineWidth = 2.5;
        g.beginPath(); g.moveTo(xe2, geo.padT + geo.plotH); g.lineTo(xe2, geo.padT + geo.plotH + 5); g.stroke();
        var secL = Math.max(0, Math.ceil((open.expiresAt - sn) / 1000));
        tag(g, "⏱ " + fa(secL) + "ث", Math.min(xe2 + 4, geo.plotR - 4), geo.padT + geo.plotH + 6, "#ffffff", "#000000", xe2 + 70 > geo.plotR ? "right" : "left");
        expiryTimerTag(g, geo, xe2, secL);
      }
      entryTag(g, geo, ys, open, lastY);
    }
    // my last resolved trade: exit marker for a few seconds
    var mk = CH.marks.filter(function (m) { return performance.now() - m.born < 7000; });
    CH.marks = mk;
    mk.forEach(function (m) {
      var age = (performance.now() - m.born) / 7000, mx2 = X(m.t), my2 = Y(m.price);
      if (mx2 < geo.padL || mx2 > geo.plotR) return;
      g.globalAlpha = Math.max(0, 1 - age * age);
      g.fillStyle = m.kind === "win" ? TR_UP : m.kind === "lose" ? TR_DN : "#ffd470";
      g.beginPath(); g.arc(mx2, my2, 8, 0, 6.283); g.fill();
      g.fillStyle = "#06141a"; g.font = "900 11px system-ui, sans-serif"; g.textAlign = "center";
      g.fillText(m.kind === "win" ? "✓" : m.kind === "lose" ? "✗" : "=", mx2, my2 + 4);
      g.globalAlpha = 1;
    });
    liveDot(g, nowX, lastY, open, winning, now);
    priceTag(g, geo, ys, lastY, winning, open);
  }
  /* ---------- candlestick chart (plain green/red on black) ----------
     Time-based: 24 slots of history, the "now" line, then 12 slots of future where the
     finish line of your open trade stands. 5s/15s candles come from the server's real
     5s history (aggregated 1s klines + live buckets, extended locally from ticks);
     1m from the server's 1-minute candles. Nothing is invented: seeded 1m open/close
     points never become fake sub-minute candles (Amir 2026-12-15 sparse-dash bug). */
  var IVS = { c5: 5000, c15: 15000, c60: 60000, c600: 600000, c1800: 1800000, c3600: 3600000 };
  function buildCandles(iv, tFrom) {
    var out = [], i, c;
    if (iv >= 60000) {
      // 1m from server; 10m/30m/1h aggregated from the 1m series.
      var aggM = {};
      for (i = 0; i < CH.candles.length; i++) {
        c = CH.candles[i];
        var btM = Math.floor(c.t / iv) * iv;
        if (btM + iv < tFrom) continue;
        var curM = aggM[btM];
        if (!curM) aggM[btM] = { t: btM, o: c.o, h: c.h, l: c.l, c: c.c };
        else { curM.h = Math.max(curM.h, c.h); curM.l = Math.min(curM.l, c.l); curM.c = c.c; }
      }
      return Object.keys(aggM).map(function (k) { return aggM[k]; })
        .sort(function (a, b) { return a.t - b.t; });
    }
    if (CH.candles5.length) {
      var agg = {};
      for (i = 0; i < CH.candles5.length; i++) {
        c = CH.candles5[i];
        var bt5 = Math.floor(c.t / iv) * iv;
        if (bt5 + iv < tFrom) continue;
        var cur5 = agg[bt5];
        if (!cur5) agg[bt5] = { t: bt5, o: c.o, h: c.h, l: c.l, c: c.c };
        else { cur5.h = Math.max(cur5.h, c.h); cur5.l = Math.min(cur5.l, c.l); cur5.c = c.c; }
      }
      return Object.keys(agg).map(function (k) { return agg[k]; })
        .sort(function (a, b) { return a.t - b.t; });
    }
    var cur = null;
    for (i = 0; i < TK.length; i++) {
      var q = TK[i]; if (q.seed || q.t < tFrom - iv) continue;
      var bt = Math.floor(q.t / iv) * iv;
      if (!cur || cur.t !== bt) { cur = { t: bt, o: q.p, h: q.p, l: q.p, c: q.p }; out.push(cur); }
      else { cur.c = q.p; if (q.p > cur.h) cur.h = q.p; if (q.p < cur.l) cur.l = q.p; }
    }
    return out;
  }
  function capsule(g, x, yT, yB, w, up, alpha, glow) {
    var h = Math.max(2, yB - yT);
    g.save(); g.globalAlpha = alpha;
    g.fillStyle = up ? TR_UP : TR_DN;
    g.fillRect(x - w / 2, yT, w, h);
    g.restore();
  }
  function chartSlots() {
    var slots = Math.max(12, Math.min(90, Math.round(36 / (S.zoom || 1))));
    return { slots: slots, hist: Math.round(slots * 2 / 3) };
  }
  function earliestT(iv) {
    var t = Infinity;
    if (iv >= 60000 && CH.candles.length) t = CH.candles[0].t;
    else if (CH.candles5.length) t = CH.candles5[0].t;
    else if (TK.length) t = TK[0].t;
    return isFinite(t) ? t : nowS();
  }
  function clampPan(pan) {
    var iv = IVS[S.chartMode] || 5000, cs = chartSlots();
    var max = Math.max(0, nowS() - earliestT(iv) - cs.hist * iv * 0.35);
    var min = -(cs.slots - cs.hist - 3) * iv;
    return Math.max(min, Math.min(max, pan));
  }
  // The levels shown on the chart: the open position's TP/SL/liquidation, or the draft typed into the form.
  function normalLines() {
    if (!isNormalMatch() || !S.match || S.match.phase !== "playing") return null;
    var me = myP(); if (!me) return null;
    var o;
    if (me.position) {
      var p = me.position;
      o = { mode: "pos", openedAt: p.openedAt, dir: p.dir, entry: p.entryPrice, tp: p.tp, sl: p.sl, liq: p.liquidationPrice, lev: p.leverage, margin: p.margin,
        goal: p.targetPrice != null ? p.targetPrice : gameTargetPrice(p.entryPrice, p.dir, p.margin, p.leverage, me.balance, S.match.targetBalance || 110) };
      if (V.opt && Date.now() - V.opt.t < 1500) { o.tp = V.opt.tp; o.sl = V.opt.sl; }
    } else {
      var od = me.order;
      if (od) {
        o = { mode: "draft", pending: true, dir: od.dir, entry: od.price, tp: od.tp, sl: od.sl, liq: null, lev: od.leverage, margin: od.margin, ordPrice: od.price };
      } else {
        var v = nVals(), P = CH.disp || S.price, lp = limitOn() ? limitPrice() : null;
        var okLp = lp != null && !limitErr(lp, P);
        var ref = okLp ? lp : P, dd = draftDir(v, ref), side = dd && dd !== "conflict" ? dd : V.draftSide;
        if (v.tp == null && v.sl == null && !okLp && !V.drag) return null;
        o = { mode: "draft", dir: side, entry: ref, tp: v.tp, sl: v.sl, liq: null, lev: v.lev, margin: isFinite(v.margin) && v.margin > 0 ? v.margin : 1, ordPrice: okLp ? lp : null };
      }
    }
    if (V.drag && V.drag.val != null) o[V.drag.kind] = V.drag.val;
    return o;
  }
  function lvlPnl(L, q) { return L.margin * L.lev * sideSign(L.dir) * (q / L.entry - 1); }
  function pillAt(g, x, y, text, col, ink, border) {
    g.font = "800 10.5px system-ui, sans-serif";
    var w = g.measureText(text).width + 14;
    g.fillStyle = "rgba(10,10,10,.92)"; rr(g, x, y - 9, w, 18, 6); g.fill();
    g.strokeStyle = border || col; g.lineWidth = 1; rr(g, x + .5, y - 8.5, w - 1, 17, 6); g.stroke();
    g.fillStyle = ink || col; g.textAlign = "left"; g.fillText(text, x + 7, y + 3.8);
    return w;
  }
  // x-axis label spacing that never lets labels touch (>= ~64px apart)
  var NICE = [5e3, 1e4, 15e3, 3e4, 6e4, 12e4, 3e5, 6e5, 9e5, 18e5, 36e5, 72e5, 108e5, 216e5];
  function niceStep(pxPerMs) { for (var i = 0; i < NICE.length; i++) if (NICE[i] * pxPerMs >= 66) return NICE[i]; return NICE[NICE.length - 1]; }
  function drawCandles(g, geo, now) {
    var iv = IVS[S.chartMode] || 5000, sn = nowS(), open = openTrade(), normal = isNormalMatch();
    var cs = chartSlots(), slots = cs.slots, histSlots = cs.hist;
    if (!normal) V.pan = 0;
    var ref = sn - V.pan;
    var slot = geo.plotW / slots, nowX = geo.padL + histSlots * slot;
    function X(t) { return nowX + (t - ref) / iv * slot; }
    var tFrom = ref - (histSlots + 1) * iv;
    var all = buildCandles(iv, tFrom), vis = [], i, c;
    var liveT = Math.floor(sn / iv) * iv;
    var lastC = all[all.length - 1];
    if (!lastC || lastC.t < liveT) { lastC = { t: liveT, o: CH.disp, h: CH.disp, l: CH.disp, c: CH.disp }; all.push(lastC); }
    for (i = 0; i < all.length; i++) { c = all[i]; var cx0 = X(c.t + iv / 2); if (cx0 > geo.padL - slot && cx0 < geo.plotR + slot) vis.push(c); }
    var lo = Infinity, hi = -Infinity;
    vis.forEach(function (k) { var cl = (k === lastC) ? CH.disp : k.c; lo = Math.min(lo, k.l, cl); hi = Math.max(hi, k.h, cl); });
    if (!isFinite(lo)) { lo = hi = CH.disp; }
    var L = normal ? normalLines() : null;
    if (open) { lo = Math.min(lo, open.entryPrice); hi = Math.max(hi, open.entryPrice); }
    if (L) {
      // include TP/SL only when they are close; far levels get an edge marker so they never flatten the candles
      var sp0 = Math.max(hi - lo, CH.disp * 0.0006);
      [L.tp, L.sl, L.goal, L.ordPrice].forEach(function (q) { if (q != null && q > lo - sp0 * 1.6 && q < hi + sp0 * 1.6) { lo = Math.min(lo, q); hi = Math.max(hi, q); } });
    }
    var ys = yScale(geo, lo, hi), Y = ys.Y;
    function invY(y) { return ys.max - (y - geo.padT) / geo.plotH * (ys.max - ys.min); }
    gridY(g, geo, ys);
    // time labels (only where they fit)
    var every = niceStep(slot / iv);
    g.font = "600 9.5px system-ui, sans-serif"; g.textAlign = "center"; g.fillStyle = "rgba(140,140,140,.8)";
    for (var t = Math.ceil((ref - (histSlots + 1) * iv) / every) * every; t < ref + (slots - histSlots + 1) * iv; t += every) {
      var gx = X(t); if (gx < geo.padL + 22 || gx > geo.plotR - 22) continue;
      g.fillText(every < 60000 ? clock2(t) : clock2(t).slice(0, 5), gx, geo.padT + geo.plotH + 14);
    }
    var lx = Math.min(geo.plotR - slot * 0.4, Math.max(geo.padL, X(liveT + iv / 2)));
    var bw = Math.max(3, Math.min(slot * 0.78, 17)), n = vis.length;
    if (open && !open.normal) entryShadow(g, geo, X(open.enteredAt), open.expiresAt ? X(open.expiresAt) : NaN, nowX, Y(open.entryPrice), open.dir);
    // closed trades of this race (entry -> exit), behind the candles
    var me0 = myP();
    if (normal && me0 && me0.history) {
      g.save(); g.beginPath(); g.rect(geo.padL, geo.padT, geo.plotW, geo.plotH); g.clip();
      me0.history.forEach(function (h) {
        if (!h.openedAt || !h.closedAt) return;
        var x0 = X(h.openedAt), x1 = X(h.closedAt);
        if (x1 < geo.padL - 20 || x0 > geo.plotR + 20) return;
        var col = h.pnl >= 0 ? TR_UP : TR_DN, y0 = Y(h.entryPrice), y1 = Y(h.exitPrice);
        g.strokeStyle = h.pnl >= 0 ? "rgba(0,255,127,.55)" : "rgba(255,43,74,.55)"; g.lineWidth = 1.5; g.setLineDash([3, 3]);
        g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke(); g.setLineDash([]);
        g.fillStyle = col; g.beginPath(); g.arc(x0, y0, 3, 0, 6.283); g.fill();
        g.beginPath(); g.arc(x1, y1, 4.5, 0, 6.283); g.fill();
        g.fillStyle = "#000"; g.font = "900 7px system-ui, sans-serif"; g.textAlign = "center";
        g.fillText(h.dir === "long" ? "▲" : "▼", x1, y1 + 2.6);
        g.font = "800 9.5px system-ui, sans-serif"; g.fillStyle = col; g.textAlign = "left";
        g.fillText((h.pnl >= 0 ? "+" : "−") + "$" + Math.abs(h.pnl).toFixed(2), x1 + 7, y1 + (h.pnl >= 0 ? -5 : 12));
      });
      g.restore();
    }
    g.save(); g.beginPath(); g.rect(geo.padL, geo.padT - 2, geo.plotW, geo.plotH + 6); g.clip();
    for (i = 0; i < n; i++) {
      c = vis[i];
      var isLive = c === lastC, close = isLive ? CH.disp : c.c;
      var hh = Math.max(c.h, close), ll = Math.min(c.l, close), up = close >= c.o;
      var cx = X(c.t + iv / 2);
      g.save(); g.strokeStyle = up ? TR_UP : TR_DN; g.lineWidth = 1.5; g.lineCap = "butt";
      g.beginPath(); g.moveTo(cx, Y(hh)); g.lineTo(cx, Y(ll)); g.stroke(); g.restore();
      capsule(g, cx, Y(Math.max(c.o, close)), Y(Math.min(c.o, close)), bw, up, 1, false);
    }
    g.restore();
    if (n < 4) {
      g.fillStyle = "rgba(160,160,160,.8)"; g.font = "700 11px system-ui, sans-serif"; g.textAlign = "left";
      g.fillText("شمع‌ها همزمان با قیمت ساخته می‌شوند…", geo.padL + 8, geo.padT + 20);
    }
    var lastY = Y(CH.disp), winning = false;
    CH.ghosts = [];
    if (open && !open.normal) {
      winning = open.dir === "up" ? CH.disp > open.entryPrice : CH.disp < open.entryPrice;
      var ey = Y(open.entryPrice), xs = X(open.enteredAt), xe = open.expiresAt ? X(open.expiresAt) : -9999;
      g.strokeStyle = dirCol(open.dir); g.lineWidth = 2.5;
      g.beginPath(); g.moveTo(geo.plotR - 5, ey); g.lineTo(geo.plotR, ey); g.stroke();
      if (xs >= geo.padL - 4 && xs <= geo.plotR) entryMarker(g, xs, ey, open.dir);
      if (xe <= geo.plotR + 2 && xe >= geo.padL) {
        g.strokeStyle = "#ffffff"; g.lineWidth = 2.5;
        g.beginPath(); g.moveTo(xe, geo.padT + geo.plotH); g.lineTo(xe, geo.padT + geo.plotH + 5); g.stroke();
        var secL = Math.max(0, Math.ceil((open.expiresAt - sn) / 1000));
        tag(g, "⏱ " + fa(secL) + "ث", Math.min(xe + 4, geo.plotR - 4), geo.padT + geo.plotH + 6, "#ffffff", "#000000", xe + 70 > geo.plotR ? "right" : "left");
        expiryTimerTag(g, geo, xe, secL);
      }
      entryTag(g, geo, ys, open, lastY);
    }
    if (L) {
      // ---- normal trading overlay: entry / TP / SL / liquidation, with live PnL on each ----
      var items = [], clipT = geo.padT, clipB = geo.padT + geo.plotH;
      g.save(); g.beginPath(); g.rect(geo.padL, geo.padT, geo.plotW, geo.plotH); g.clip();
      if (L.mode === "pos") {
        var eY = Y(L.entry), pnlNow = lvlPnl(L, CH.disp), win = pnlNow >= 0;
        winning = win;
        g.strokeStyle = win ? "rgba(0,255,127,.75)" : "rgba(255,43,74,.75)"; g.lineWidth = 1.6; g.setLineDash([7, 4]);
        g.beginPath(); g.moveTo(geo.padL, eY); g.lineTo(geo.plotR, eY); g.stroke(); g.setLineDash([]);
        // profit/loss ribbon between entry and the live price
        g.fillStyle = win ? "rgba(0,255,127,.07)" : "rgba(255,43,74,.08)";
        g.fillRect(geo.padL, Math.min(eY, lastY), geo.plotW, Math.abs(lastY - eY));
        var xs2 = X(L.openedAt || (me0 && me0.position && me0.position.openedAt) || sn);
        if (xs2 >= geo.padL - 4 && xs2 <= geo.plotR) entryMarker(g, xs2, eY, L.dir === "long" ? "up" : "down");
        items.push({ k: "entry", y: eY, col: win ? TR_UP : TR_DN,
          text: (L.dir === "long" ? "▲ " : "▼ ") + fmtLevel(L.entry) + "  " + (pnlNow >= 0 ? "+" : "−") + "$" + Math.abs(pnlNow).toFixed(2) });
        if (L.liq != null && L.liq > 0) {
          var lY = Y(L.liq);
          if (lY > clipT && lY < clipB) {
            g.strokeStyle = "rgba(255,43,74,.9)"; g.lineWidth = 1.4; g.setLineDash([2, 4]);
            g.beginPath(); g.moveTo(geo.padL, lY); g.lineTo(geo.plotR, lY); g.stroke(); g.setLineDash([]);
            items.push({ k: "liq", y: lY, col: TR_DN, text: "LIQ " + Math.round(L.liq).toLocaleString("en-US") });
          } else items.push({ k: "liqedge", y: lY <= clipT ? clipT + 10 : clipB - 10, col: TR_DN, text: (lY <= clipT ? "▲ " : "▼ ") + "LIQ " + Math.round(L.liq).toLocaleString("en-US") });
        }
      }
      if (L.mode === "pos" && L.goal != null && L.goal > 0) {
        var gY = Y(L.goal);
        if (gY > clipT && gY < clipB) {
          g.strokeStyle = "rgba(255,176,46,.95)"; g.lineWidth = 1.6; g.setLineDash([10, 4]);
          g.beginPath(); g.moveTo(geo.padL, gY); g.lineTo(geo.plotR, gY); g.stroke(); g.setLineDash([]);
          items.push({ k: "goal", y: gY, col: "#ffb02e", text: "🎯 $" + (S.match.targetBalance || 110) + " · " + Math.round(L.goal).toLocaleString("en-US") });
        } else items.push({ k: "goaledge", y: gY <= clipT ? clipT + 10 : clipB - 10, col: "#ffb02e", text: (gY <= clipT ? "▲ " : "▼ ") + "🎯 " + Math.round(L.goal).toLocaleString("en-US") });
      }
      if (L.ordPrice != null) {
        var oY = Y(L.ordPrice), oc = "#4ad8ff", otxt = "ORDER " + (L.dir === "long" ? "▲ " : "▼ ") + Math.round(L.ordPrice * 100) / 100;
        if (oY < clipT || oY > clipB) items.push({ k: "ordedge", y: oY < clipT ? clipT + 10 : clipB - 10, col: oc, text: (oY < clipT ? "▲ " : "▼ ") + otxt });
        else {
          g.strokeStyle = oc; g.lineWidth = 1.5; g.globalAlpha = L.pending ? .95 : .6; g.setLineDash([3, 5]);
          g.beginPath(); g.moveTo(geo.padL, oY); g.lineTo(geo.plotR, oY); g.stroke(); g.setLineDash([]); g.globalAlpha = 1;
          items.push({ k: "ord", y: oY, col: oc, text: (L.pending ? "⏳ " : "") + otxt });
        }
      }
      [["tp", "TP", TR_UP], ["sl", "SL", TR_DN]].forEach(function (d) {
        var q = L[d[0]]; if (q == null) return;
        var y = Y(q), dragging = V.drag && V.drag.kind === d[0];
        if (y < clipT || y > clipB) {
          items.push({ k: d[0] + "edge", y: y < clipT ? clipT + 10 : clipB - 10, col: d[2], text: (y < clipT ? "▲ " : "▼ ") + d[1] + " " + Math.round(q).toLocaleString("en-US") });
          return;
        }
        var err = L.mode === "pos" ? validateLevels(L.dir, CH.disp, d[0] === "tp" ? q : null, d[0] === "sl" ? q : null) : null;
        var colr = err ? "#ffb02e" : d[2];
        g.strokeStyle = colr; g.globalAlpha = dragging ? 1 : .8; g.lineWidth = dragging ? 2 : 1.3; g.setLineDash(dragging ? [] : [8, 4]);
        g.beginPath(); g.moveTo(geo.padL, y); g.lineTo(geo.plotR, y); g.stroke(); g.setLineDash([]); g.globalAlpha = 1;
        var pn = lvlPnl(L, q);
        items.push({ k: d[0], y: y, col: colr, grip: !L.pending, text: d[1] + " " + Math.round(q).toLocaleString("en-US") + " · " + (pn >= 0 ? "+" : "−") + "$" + Math.abs(pn).toFixed(2) + " (" + (pn >= 0 ? "+" : "−") + Math.abs(pn / L.margin * 100).toFixed(Math.abs(pn / L.margin * 100) < 10 ? 1 : 0) + "%)" });
      });
      g.restore();
      // pills on the left, pushed apart so they never overlap
      items.sort(function (a, b) { return a.y - b.y; });
      for (i = 0; i < items.length; i++) {
        var pyy = Math.max(clipT + 11, Math.min(clipB - 11, items[i].y - 12));
        if (i > 0 && pyy < items[i - 1].py + 20) pyy = items[i - 1].py + 20;
        items[i].py = Math.min(clipB - 11, pyy);
      }
      items.forEach(function (it) {
        pillAt(g, geo.padL + 4, it.py, it.text, it.col);
        if (it.grip) {
          var gxx = geo.plotR - 30;
          g.fillStyle = it.col; rr(g, gxx, it.y - 8, 26, 16, 5); g.fill();
          g.fillStyle = "#000"; g.font = "900 11px system-ui, sans-serif"; g.textAlign = "center"; g.fillText("≡", gxx + 13, it.y + 4);
        }
      });
      if (L.mode === "pos") {
        // one-tap ghosts for the missing TP / SL
        var topY = geo.padT + 14, botY = geo.padT + geo.plotH - 14;
        [["tp", L.dir === "long" ? topY : botY], ["sl", L.dir === "long" ? botY : topY]].forEach(function (d) {
          if (L[d[0]] != null) return;
          var txt = d[0] === "tp" ? "＋ TP" : "＋ SL", gw = 56, gx2 = geo.plotR - gw - 6, col2 = d[0] === "tp" ? TR_UP : TR_DN;
          g.fillStyle = "rgba(10,10,10,.8)"; rr(g, gx2, d[1] - 10, gw, 20, 7); g.fill();
          g.strokeStyle = col2; g.globalAlpha = .7; g.setLineDash([3, 3]); g.lineWidth = 1; rr(g, gx2 + .5, d[1] - 9.5, gw - 1, 19, 7); g.stroke(); g.setLineDash([]); g.globalAlpha = 1;
          g.fillStyle = col2; g.font = "800 10.5px system-ui, sans-serif"; g.textAlign = "center"; g.fillText(txt, gx2 + gw / 2, d[1] + 3.8);
          CH.ghosts.push({ k: d[0], x: gx2, y: d[1] - 12, w: gw, h: 24 });
        });
      }
    }
    var mk = CH.marks.filter(function (m) { return performance.now() - m.born < 7000; });
    CH.marks = mk;
    mk.forEach(function (m) {
      var age2 = (performance.now() - m.born) / 7000, mx2 = X(m.t), my2 = Y(m.price);
      if (mx2 < geo.padL || mx2 > geo.plotR) return;
      g.globalAlpha = Math.max(0, 1 - age2 * age2);
      g.fillStyle = m.kind === "win" ? TR_UP : m.kind === "lose" ? TR_DN : "#ffd470";
      g.beginPath(); g.arc(mx2, my2, 8, 0, 6.283); g.fill();
      g.fillStyle = "#06141a"; g.font = "900 11px system-ui, sans-serif"; g.textAlign = "center";
      g.fillText(m.kind === "win" ? "✓" : m.kind === "lose" ? "✗" : "=", mx2, my2 + 4);
      g.globalAlpha = 1;
    });
    CH.dotX = lx; CH.dotY = lastY;
    priceTag(g, geo, ys, lastY, winning, open);
    // crosshair (touch: long-press; mouse: hover)
    if (normal && V.cross && V.cross.x >= geo.padL && V.cross.x <= geo.plotR && V.cross.y >= geo.padT && V.cross.y <= geo.padT + geo.plotH) {
      var cxp = V.cross.x, cyp = V.cross.y, price = invY(cyp);
      g.save(); g.strokeStyle = "rgba(255,255,255,.45)"; g.lineWidth = 1; g.setLineDash([4, 4]);
      g.beginPath(); g.moveTo(cxp, geo.padT); g.lineTo(cxp, geo.padT + geo.plotH); g.moveTo(geo.padL, cyp); g.lineTo(geo.plotR, cyp); g.stroke(); g.setLineDash([]); g.restore();
      tag(g, fmtLevel(price), geo.plotR + 3, Math.max(geo.padT, Math.min(geo.padT + geo.plotH - 18, cyp - 9)), "#ffffff", "#000000", "left");
      var tt = ref + (cxp - nowX) / slot * iv - iv / 2, bt = Math.round(tt / iv) * iv, found = null;
      for (i = 0; i < vis.length; i++) if (vis[i].t === bt) found = vis[i];
      var key = found ? (found.t + "|" + found.o + "|" + found.h + "|" + found.l + "|" + (found === lastC ? CH.disp.toFixed(2) : found.c)) : "none";
      if (V.xkey !== key) {
        V.xkey = key;
        var xh = $q("trXhair");
        if (found) {
          var cc = found === lastC ? CH.disp : found.c, chg = (cc - found.o) / found.o * 100, f2 = function (v) { return v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); };
          xh.innerHTML = "<span class=\"m\">" + clock2(found.t) + "</span><br>O " + f2(found.o) + " &nbsp;H " + f2(found.h) + "<br>L " + f2(found.l) + " &nbsp;C " + f2(cc) +
            " <span class=\"" + (chg >= 0 ? "u" : "d") + "\">" + (chg >= 0 ? "+" : "") + chg.toFixed(3) + "%</span>";
          xh.hidden = false;
        } else xh.hidden = true;
      }
    } else if (V.xkey) { V.xkey = ""; $q("trXhair").hidden = true; }
    CH.map = { geo: geo, ys: ys, Y: Y, invY: invY, X: X, nowX: nowX, slot: slot, iv: iv, ref: ref, vis: vis };
    var lb = $q("trLiveBtn");
    if (lb) { var far = normal && Math.abs(V.pan) > iv * 0.6; if (lb.hidden === far) lb.hidden = !far; }
  }
  function drawParts(g) {
    if (!CH.parts.length) return;
    var keep = [];
    CH.parts.forEach(function (p) {
      p.x += p.vx; p.y += p.vy; p.vy += p.g; p.life -= p.d;
      if (p.life <= 0) return;
      g.globalAlpha = Math.max(0, p.life); g.fillStyle = p.c;
      g.beginPath(); g.arc(p.x, p.y, p.s * (0.5 + p.life * 0.5), 0, 6.283); g.fill();
      keep.push(p);
    });
    g.globalAlpha = 1;
    CH.parts = keep;
  }
  function liveDotPos() {
    // where the live dot sits (for particle bursts)
    if (S.chartMode !== "tick" && CH.dotX) return { x: CH.dotX, y: CH.dotY };
    return { x: CH.w - 72 - CH.pad / 120000 * (CH.w - 78), y: CH.h * 0.5 };
  }
  function rafLoop(t) {
    CH.raf = 0;
    if (!S.inView || !inArena()) return;
    var dt = CH.lastT ? Math.min(100, t - CH.lastT) : 16;
    CH.lastT = t;
    if (CH.target && CH.disp) {
      var k = REDUCED ? 1 : 1 - Math.exp(-dt / 100);
      CH.disp += (CH.target - CH.disp) * k;
      if (Math.abs(CH.target - CH.disp) < 0.004) CH.disp = CH.target;
    }
    if (V.panTarget != null) {
      V.pan += (V.panTarget - V.pan) * (REDUCED ? 1 : 1 - Math.exp(-dt / 90));
      if (Math.abs(V.panTarget - V.pan) < 40) { V.pan = V.panTarget; V.panTarget = null; }
    }
    frame(t);
    CH.raf = requestAnimationFrame(rafLoop);
  }
  function startRaf() {
    if (CH.raf || !S.inView || !inArena()) return;
    resizeChart();
    CH.lastT = 0;
    CH.raf = requestAnimationFrame(rafLoop);
  }
  function stopRaf() {
    if (CH.raf) cancelAnimationFrame(CH.raf);
    CH.raf = 0; CH.lastT = 0;
  }
  function paintChartMode() {
    var normal = isNormalMatch();
    if (!normal && ["c600", "c1800", "c3600"].indexOf(S.chartMode) >= 0) S.chartMode = "c60";
    [].forEach.call($q("trChartMode").children, function (b) {
      var cm = b.getAttribute("data-cm");
      if (cm) {
        b.hidden = !normal && ["c600", "c1800", "c3600"].indexOf(cm) >= 0;
        var on = cm === S.chartMode;
        b.classList.toggle("sel", on);
        b.setAttribute("aria-pressed", on ? "true" : "false");
      }
    });
    $q("trTools").hidden = !normal;
    $q("trStage").classList.toggle("nrm", normal);
    if (!normal) { V.pan = 0; V.panTarget = null; V.cross = null; }
  }
  function setZoom(f) {
    S.zoom = Math.max(0.4, Math.min(3, (S.zoom || 1) * f));
    V.pan = clampPan(V.pan);
    CH.dMin = CH.dMax = 0;
  }

  /* ---------- 250ms ticker (countdown text etc.) ---------- */
  var tickTimer = 0;
  function startTicker() {
    if (tickTimer) return;
    tickTimer = setInterval(function () {
      if (!S.inView) return;
      if (S.room) paintRoomClock();
      if (!inArena()) { drawSpark(); return; }
      var sn = nowS();
      if (isNormalMatch()) { paintNormal(); paintStatuses(sn); return; }
      paintCountdown(sn);
      paintStatuses(sn);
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
    tSend({ type: "trade_join", stake: CFG.stake, mode: CFG.kind });   // 'trade_queued' confirms
  }
  function botJoin() {
    if (S.room) { tToast("اول اتاق دوستانه‌ات را ببند"); return; }
    if (S.match && S.match.phase === "playing") { tToast("الان در یک مسابقه هستی"); return; }
    if (bal() < CFG.stake) { tToast("موجودی کافی نیست؛ شرط کوچکتری انتخاب کن"); return; }
    ctx();
    tSend({ type: "trade_bot_join", stake: CFG.stake, difficulty: CFG.difficulty, mode: CFG.kind });
  }
  function createRoom() {
    if (S.match && S.match.phase === "playing") { tToast("الان در یک مسابقه هستی"); return; }
    if (bal() < CFG.stake) { tToast("موجودی کافی نیست؛ شرط کوچکتری انتخاب کن"); return; }
    ctx();
    tSend({ type: "trade_create_room", stake: CFG.stake, mode: CFG.kind });
  }
  function joinByCode() {
    if (S.match && S.match.phase === "playing") { tToast("الان در یک مسابقه هستی"); return; }
    var code = String($q("trJoinCode").value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (code.length !== 6) { tToast("کد اتاق ۶ حرف است"); $q("trJoinCode").focus(); return; }
    ctx();
    tSend({ type: "trade_join_room", code: code });
  }
  function enter(dir) {
    if (!canEnter()) {
      if (S.match && S.match.phase === "playing" && !feedFresh()) tToast("قیمت قطع است؛ ورود موقتاً بسته است");
      return;
    }
    ctx();
    S.enterPending = true;
    paintButtons();
    hideCoach(true);
    setStatus(dir === "up" ? "در حال ثبت پیش‌بینی «بالا»…" : "در حال ثبت پیش‌بینی «پایین»…");
    if (!tSend({ type: "trade_enter", dir: dir })) {
      S.enterPending = false;
      paintButtons();
      setStatus("اتصال برقرار نیست؛ چند لحظه دیگر دوباره تلاش کن.");
      return;
    }
    var btn = $q(dir === "up" ? "trUpBtn" : "trDownBtn");
    if (!REDUCED) { btn.classList.remove("hit"); void btn.offsetWidth; btn.classList.add("hit"); }
    sfx(dir === "up" ? "enterUp" : "enterDown");
    haptic("light");
    clearTimeout(S.enterTimer);
    S.enterTimer = setTimeout(function () {
      if (S.enterPending) { S.enterPending = false; paintButtons(); setStatus("ورود تأیید نشد؛ دوباره تلاش کن."); }
    }, 4000);
  }
  function numOrNull(id) {
    var v = $q(id).value;
    if (v === "" || v == null) return null;
    var n = Number(v);
    return isFinite(n) && n > 0 ? n : null;
  }
  function openNormal(dir) {
    if (!isNormalMatch() || S.match.phase !== "playing") return;
    if (!feedFresh()) { tToast("قیمت قطع است؛ باز کردن پوزیشن موقتاً بسته است"); return; }
    var v = nVals(), me = myP(), P = S.price || CH.disp;
    if (!isFinite(v.margin) || v.margin < 1) { tToast("حداقل مارجین ۱ دلار است"); return; }
    if (me && v.margin > me.balance + 1e-9) { tToast("مارجین از موجودی‌ات بیشتر است"); return; }
    var lim = limitOn(), lp = lim ? limitPrice() : null;
    if (lim) { var le = limitErr(lp, P); if (le) { tToast(le); return; } }
    var ref = lim ? lp : P;
    var dd = draftDir(v, ref);
    if (dd === "conflict" || (dd && dd !== dir)) { tToast("حد سود/ضرر با جهت " + (dir === "long" ? "لانگ" : "شورت") + " جور نیست"); return; }
    var err = validateLevels(dir, ref, v.tp, v.sl);
    if (err) { tToast(err); return; }
    ctx(); hideCoach(true);
    if (lim) {
      if (!tSend({ type: "trade_order", dir: dir, leverage: v.lev, margin: v.margin, price: lp, tp: v.tp, sl: v.sl })) { tToast("اتصال برقرار نیست"); return; }
      sfx("tick"); haptic("light");
      $q("trLongBtn").disabled = true; $q("trShortBtn").disabled = true;
      $q("trTp").value = ""; $q("trSl").value = ""; $q("trLimitPrice").value = "";
      setStatus("در حال ثبت سفارش " + (dir === "long" ? "لانگ" : "شورت") + " در " + fmtLevel(lp) + "…");
      return;
    }
    if (!tSend({ type: "trade_open", dir: dir, leverage: v.lev, margin: v.margin, tp: v.tp, sl: v.sl })) {
      tToast("اتصال برقرار نیست"); return;
    }
    sfx(dir === "long" ? "enterUp" : "enterDown"); haptic("light");
    $q("trLongBtn").disabled = true; $q("trShortBtn").disabled = true;
    $q("trTp").value = ""; $q("trSl").value = "";
    setStatus("در حال باز کردن پوزیشن " + (dir === "long" ? "لانگ" : "شورت") + "…");
  }
  // ---- pro chart gestures: pan, pinch/wheel zoom, crosshair, drag TP/SL ----
  function chartPtr(e) { var r = $q("trChartWrap").getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
  function ptDist(a, b) { var dx = a.x - b.x, dy = a.y - b.y; return Math.sqrt(dx * dx + dy * dy); }
  function hitLine(pt) {
    var L = normalLines(), m = CH.map; if (!L || !m) return null;
    if (L.pending || pt.x < m.geo.padL || pt.x > m.geo.plotR + 10) return null;
    var best = null, bd = 20;
    ["tp", "sl"].forEach(function (k) {
      if (L[k] == null) return;
      var d = Math.abs(m.Y(L[k]) - pt.y);
      if (d < bd) { bd = d; best = k; }
    });
    return best;
  }
  function hitGhost(pt) {
    var gs = CH.ghosts || [];
    for (var i = 0; i < gs.length; i++) if (pt.x >= gs[i].x && pt.x <= gs[i].x + gs[i].w && pt.y >= gs[i].y && pt.y <= gs[i].y + gs[i].h) return gs[i];
    return null;
  }
  function sendTpsl(tp, sl, label) {
    V.opt = { tp: tp, sl: sl, t: Date.now() };
    if (tSend({ type: "trade_tpsl", tp: tp, sl: sl })) { sfx("tick"); haptic("light"); if (label) setStatus(label); }
  }
  function addGhost(k) {
    var me = myP(), p = me && me.position; if (!p) return;
    // a visible, draggable starting level: about a third of the chart's height away from the live price
    var P = S.price || CH.disp, m = CH.map, span = m ? m.ys.span : P * 0.0006;
    var off = Math.max(span * 0.33, P * 0.00025), up = (k === "tp") === (p.dir === "long");
    var lvl = Math.round((P + (up ? off : -off)) * 100) / 100;
    sendTpsl(k === "tp" ? lvl : p.tp, k === "sl" ? lvl : p.sl, (k === "tp" ? "حد سود" : "حد ضرر") + " گذاشته شد؛ خط را بکش تا جابه‌جا شود.");
  }
  function finishDrag() {
    var d = V.drag; V.drag = null;
    $q("trChartWrap").classList.remove("dragging-line");
    if (!d || d.val == null) return;
    var me = myP(), v = Math.round(d.val * 100) / 100;
    if (d.pos) {
      var p = me && me.position; if (!p) return;
      var tp = d.kind === "tp" ? v : p.tp, sl = d.kind === "sl" ? v : p.sl;
      var err = validateLevels(p.dir, CH.disp, d.kind === "tp" ? v : null, d.kind === "sl" ? v : null);
      if (err) { tToast(err); return; }
      sendTpsl(tp, sl, (d.kind === "tp" ? "حد سود" : "حد ضرر") + " به " + fmtLevel(v) + " رفت.");
    } else {
      $q(d.kind === "tp" ? "trTp" : "trSl").value = v.toFixed(2);
      $q("trNTpslBox").open = true;
      paintNormalForm(); sfx("tick"); haptic("light");
    }
  }
  function wireChartGestures() {
    var wrap = $q("trChartWrap");
    function active() { return isNormalMatch() && !!CH.map; }
    wrap.addEventListener("pointerdown", function (e) {
      if (!active()) return;
      var pt = chartPtr(e); V.ptrs[e.pointerId] = pt;
      try { wrap.setPointerCapture(e.pointerId); } catch (x) {}
      var ids = Object.keys(V.ptrs);
      if (ids.length === 2) {
        clearTimeout(V.longT); V.drag = null; V.ghost = null; V.cross = null; V.crossMode = false;
        V.pinch = { d: Math.max(10, ptDist(V.ptrs[ids[0]], V.ptrs[ids[1]])), z: S.zoom || 1 };
        return;
      }
      V.moved = false; V.start = pt; V.panStart = V.pan; V.crossMode = false; V.panTarget = null;
      var gh = hitGhost(pt);
      if (gh) { V.ghost = gh.k; return; }
      var k = hitLine(pt);
      if (k) {
        var L = normalLines(), me = myP();
        V.drag = { kind: k, val: L[k], pos: !!(me && me.position) };
        wrap.classList.add("dragging-line"); V.cross = null; haptic("light");
        return;
      }
      if (e.pointerType !== "mouse") {
        V.longT = setTimeout(function () { if (!V.moved && V.start) { V.crossMode = true; V.cross = V.start; haptic("light"); } }, 380);
      }
    });
    wrap.addEventListener("pointermove", function (e) {
      if (!active()) return;
      var pt = chartPtr(e), m = CH.map;
      if (V.ptrs[e.pointerId]) V.ptrs[e.pointerId] = pt;
      var ids = Object.keys(V.ptrs);
      if (V.pinch && ids.length >= 2) {
        S.zoom = Math.max(0.4, Math.min(3, V.pinch.z * ptDist(V.ptrs[ids[0]], V.ptrs[ids[1]]) / V.pinch.d));
        V.pan = clampPan(V.pan); CH.dMin = CH.dMax = 0;
        return;
      }
      if (V.drag) { V.drag.val = m.invY(pt.y); return; }
      if (V.ghost) { if (V.start && ptDist(pt, V.start) > 8) V.ghost = null; return; }
      var down = !!V.ptrs[e.pointerId] && V.start;
      if (down) {
        if (!V.moved && ptDist(pt, V.start) > 6) { V.moved = true; if (!V.crossMode) clearTimeout(V.longT); }
        if (V.crossMode) V.cross = pt;
        else if (V.moved) { V.pan = clampPan(V.panStart + (pt.x - V.start.x) / m.slot * m.iv); V.cross = null; }
      } else if (e.pointerType === "mouse") {
        V.cross = pt;
        wrap.classList.toggle("dragging-line", hitLine(pt) != null);
      }
    });
    function up(e) {
      if (!V.ptrs[e.pointerId] && !V.start) return;
      delete V.ptrs[e.pointerId];
      clearTimeout(V.longT);
      var left = Object.keys(V.ptrs).length;
      if (V.pinch) { if (left < 2) V.pinch = null; V.start = null; return; }
      if (V.drag) { finishDrag(); V.start = null; return; }
      if (V.ghost) { var k = V.ghost; V.ghost = null; if (e.type === "pointerup" && !V.moved) addGhost(k); V.start = null; return; }
      if (e.pointerType !== "mouse") {
        if (V.crossMode) { V.crossMode = false; clearTimeout(V.crossHide); V.crossHide = setTimeout(function () { V.cross = null; }, 2500); }
        else if (!V.moved && e.type === "pointerup") {
          var now = Date.now();
          if (now - V.lastTap < 320) { S.zoom = 1; V.panTarget = 0; CH.dMin = CH.dMax = 0; V.cross = null; }
          else V.cross = null;
          V.lastTap = now;
        }
      }
      V.start = null;
    }
    wrap.addEventListener("pointerup", up);
    wrap.addEventListener("pointercancel", up);
    wrap.addEventListener("pointerleave", function (e) { if (e.pointerType === "mouse" && !V.start) V.cross = null; });
    wrap.addEventListener("dblclick", function () { if (!active()) return; S.zoom = 1; V.panTarget = 0; CH.dMin = CH.dMax = 0; });
    wrap.addEventListener("wheel", function (e) {
      if (!active()) return;
      e.preventDefault();
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        var m = CH.map; V.pan = clampPan(V.pan + (e.deltaX || e.deltaY) / m.slot * m.iv * 0.5);
      } else setZoom(e.deltaY < 0 ? 1.15 : 1 / 1.15);
    }, { passive: false });
  }
  function closePct() { return Math.max(5, Math.min(100, Math.round(Number($q("trClosePct").value) || 100))); }
  function closeNormal() {
    if (!isNormalMatch()) return;
    var me = myP(), pos = me && me.position; if (!pos) return;
    var pct = closePct();
    ctx();
    var ok = pct >= 100 ? tSend({ type: "trade_close" }) : tSend({ type: "trade_close", percent: pct });
    if (ok) { sfx("tick"); haptic("light"); setStatus(pct >= 100 ? "در حال بستن پوزیشن…" : "در حال بستن " + fa(pct) + "٪ از پوزیشن…"); }
  }
  function paintOrderCard(o) {
    var P = S.price || CH.disp || o.price, d = o.price - P, pct = P ? Math.abs(d) / P * 100 : 0;
    var d1 = $q("trOrdDir"); d1.textContent = (o.dir === "long" ? "لانگ ▲ " : "شورت ▼ ") + "\u2066" + o.leverage + "x\u2069"; d1.className = "tr-ndir " + o.dir;
    $q("trOrdTitle").innerHTML = "⏳ منتظر " + bdi(fmtLevel(o.price));
    $q("trOrdInfo").innerHTML = "قیمت فعلی " + bdi(fmtLevel(P)) + " · " + bdi(pct.toFixed(pct < 1 ? 2 : 1) + "%") + (d < 0 ? " تا پایین‌تر آمدن" : " تا بالاتر رفتن") +
      "<br>مارجین " + bdi("$" + o.margin.toFixed(2)) + " · ارزش " + bdi("$" + (o.margin * o.leverage).toFixed(0)) +
      (o.tp != null || o.sl != null ? "<br>" + (o.tp != null ? "TP " + bdi(fmtLevel(o.tp)) : "") + (o.tp != null && o.sl != null ? " · " : "") + (o.sl != null ? "SL " + bdi(fmtLevel(o.sl)) : "") : "") +
      "<br>تا وقتی پر نشده می‌توانی لغوش کنی؛ با پایان مسابقه خودکار لغو می‌شود.";
    $q("trOrdCancel").disabled = false;
  }
  function addFree(me, pos) { return Math.max(0, Math.floor((me.balance - pos.margin) * 100) / 100); }
  function addAmount(free) {
    var v = Math.round(Number($q("trAddRange").value) || 0);
    return Math.min(free, Math.round(free * v) / 100);
  }
  function paintAddPanel(me, pos, P) {
    var free = addFree(me, pos), ok = free >= 1 && feedFresh();
    var r = $q("trAddRange"); r.disabled = !ok;
    [].forEach.call($q("trAddChips").children, function (b) { b.disabled = !ok; });
    var amt = ok ? addAmount(free) : 0, can = ok && amt >= 1;
    $q("trAddVal").textContent = "$" + amt.toFixed(2);
    $q("trNAddSum").textContent = free >= 1 ? "آزاد $" + free.toFixed(2) : "بدون موجودی آزاد";
    if (!can) {
      $q("trAddNote").textContent = free < 1 ? "همهٔ موجودی‌ات مارجین است؛ چیزی برای اضافه کردن نمانده." : amt > 0 ? "حداقل اضافه کردن ۱ دلار است." : "مقدار را با اسلایدر یا چیپ‌ها انتخاب کن.";
      $q("trAddBtn").disabled = true; $q("trAddBtn").textContent = "اضافه کن"; return;
    }
    var s = sideSign(pos.dir), n1 = pos.margin * pos.leverage, n2 = amt * pos.leverage;
    var ne = (n1 + n2) / (n1 / pos.entryPrice + n2 / P), nm = pos.margin + amt;
    var f = 1 - s * (me.balance / (nm * pos.leverage)), liq = f > 0 ? ne * f : 0, dl = liq ? Math.abs(P - liq) / P * 100 : 0;
    $q("trAddNote").innerHTML = "ورود میانگین " + bdi(fmtLevel(ne)) + " · مارجین " + bdi("$" + nm.toFixed(2)) + " · ارزش " + bdi("$" + (nm * pos.leverage).toFixed(0)) +
      "<br>لیکویید جدید " + bdi(fmtLevel(liq)) + " (" + bdi(dl.toFixed(dl < 1 ? 2 : 1) + "%") + " فاصله)";
    $q("trAddBtn").disabled = false; $q("trAddBtn").textContent = "اضافه کردن $" + amt.toFixed(2);
  }
  function addToPosition() {
    if (!isNormalMatch()) return;
    var me = myP(), pos = me && me.position; if (!pos) return;
    var amt = addAmount(addFree(me, pos)); if (amt < 1) return;
    ctx();
    if (tSend({ type: "trade_add", margin: amt })) { sfx("tick"); haptic("light"); setStatus("در حال اضافه کردن $" + amt.toFixed(2) + " به پوزیشن…"); $q("trAddRange").value = 0; }
  }
  function paintClosePanel(pos, pnl) {
    var pct = closePct(), cm = Math.round(pos.margin * pct) / 100, rest = Math.round((pos.margin - cm) * 100) / 100;
    var whole = pct >= 100 || rest < 1;
    $q("trClosePctVal").textContent = pct + "%";
    [].forEach.call($q("trClosePctChips").children, function (b) { b.classList.toggle("on", +b.getAttribute("data-cp") === pct); });
    var part = whole ? pnl : pnl * cm / pos.margin;
    var sg = part >= 0 ? "pos" : "neg", txt = (part >= 0 ? "+" : "−") + "$" + Math.abs(part).toFixed(2);
    $q("trCloseNote").innerHTML = whole
      ? "کل پوزیشن بسته می‌شود · " + "<span class=\"" + sg + "\">" + bdi(txt) + "</span> قطعی می‌شود" + (pct < 100 ? " (باقی‌مانده زیر $1 بود)" : "")
      : "$" + bdi(cm.toFixed(2)) + " مارجین بسته می‌شود · " + "<span class=\"" + sg + "\">" + bdi(txt) + "</span> قطعی می‌شود · $" + bdi(rest.toFixed(2)) + " باز می‌ماند";
    $q("trCloseBtn").textContent = whole ? "بستن کل پوزیشن" : "بستن " + fa(pct) + "٪ از پوزیشن";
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

  /* ---------- help sheet ---------- */
  function openHelp() {
    var normal = isNormalMatch() || CFG.kind === "normal";
    $q("trHelpNormal").hidden = !normal;
    document.querySelector("#trHelp .tr-help-list").hidden = normal;
    $q("trHelpTip").hidden = normal;
    var h = $q("trHelp"); h.hidden = false;
    setTimeout(function () { try { $q("trHelpOk").focus(); } catch (e) {} }, 30);
  }
  function closeHelp() { $q("trHelp").hidden = true; lsSet("tr_coach", "1"); }

  /* ---------- server messages ---------- */
  function flashArena(kind) {
    var a = $q("trArena");
    a.classList.remove("win", "lose");
    a.classList.add(kind === "win" ? "win" : "lose");
    setTimeout(function () { paintDiff(); if (!openTrade()) a.classList.remove("win", "lose"); }, 1300);
  }
  function onResolved(me, match) {
    var r = me.last.result, ex = me.last.exitPrice;
    var dot = liveDotPos();
    if (ex != null) CH.marks.push({ t: me.last.resolvedAt || nowS(), price: ex, kind: r, born: performance.now() });
    if (r === "win") {
      sfx("win"); haptic("ok"); setStatus("✓ درست حدس زدی؛ یک امتیاز گرفتی!");
      showPop("✓ درست بود! +۱ امتیاز", "win"); burst(dot.x, dot.y, "win"); flashArena("win");
    } else if (r === "lose") {
      sfx("lose"); haptic("bad"); setStatus("✗ این یکی نشد؛ معاملهٔ بعدی را بهتر بگیر.");
      showPop("✗ این بار نشد", "lose"); burst(dot.x, dot.y, "lose"); flashArena("lose");
    } else {
      sfx("voidS"); setStatus("— معامله باطل شد؛ امتیازی رد و بدل نشد. دوباره وارد شو.");
      showPop(me.last.result === "void-feed" ? "معامله باطل شد (قطع قیمت)" : "قیمت برابر ماند؛ باطل", "void");
    }
  }
  function onState(m) {
    syncClock(m.match && m.match.now);
    if (typeof m.coins === "number" && typeof pkCoins === "function") pkCoins(m.coins);
    if (Array.isArray(m.candles)) setCandles(m.candles);
    if (Array.isArray(m.candles5)) setCandles5(m.candles5);
    var match = m.match || null;
    S.enterPending = false;
    clearTimeout(S.enterTimer);
    if (!match) {
      S.match = null; PREV.matchId = null;
      stopRaf(); clearIntro(); renderSetup();
      return;
    }
    var isNew = PREV.matchId !== match.matchId;
    S.match = match;
    if (V.opt) {
      var mp0 = myP(), pp = mp0 && mp0.position;
      if (!pp || ((pp.tp == null ? null : +pp.tp.toFixed(2)) === (V.opt.tp == null ? null : +(+V.opt.tp).toFixed(2)) && (pp.sl == null ? null : +pp.sl.toFixed(2)) === (V.opt.sl == null ? null : +(+V.opt.sl).toFixed(2)))) V.opt = null;
    }
    if (typeof match.price === "number") setPrice(match.price, nowS(), match.feedFresh);
    else if (typeof match.feedFresh === "boolean") S.fresh = match.feedFresh;
    S.queued = false; S.room = null;
    if (isNew) {
      PREV.matchId = match.matchId;
      PREV.myResolvedAt = (myP() && myP().last && (myP().last.resolvedAt || myP().last.closedAt)) || 0;
      PREV.oppPoints = oppP() ? oppP().points || 0 : 0;
      PREV.myPoints = myP() ? myP().points || 0 : 0;
      PREV.oppOpenAt = 0; PREV.myOpenAt = 0;
      PREV.finishedId = null; PREV.countSec = -1;
      CH.dMin = CH.dMax = 0; CH.padInit = false; CH.marks = []; CH.parts = [];
      V.pan = 0; V.panTarget = null; V.cross = null; V.drag = null; V.opt = null; V.posKey = ""; V.draftSide = "long"; S.zoom = 1;
      if (match.mode === "normal") {
        var tpb = $q("trTp"), slb = $q("trSl"); if (tpb) { tpb.value = ""; slb.value = ""; }
        if (lsGet("tr_hint_n") !== "1") { var hh = $q("trChartHint"); hh.hidden = false; hh.style.animation = "none"; void hh.offsetWidth; hh.style.animation = ""; lsSet("tr_hint_n", "1"); setTimeout(function () { hh.hidden = true; }, 7200); }
      }
      $q("trPop").hidden = true;
      if (match.phase === "playing") {
        var fresh = (nowS() - (match.startedAt || 0)) < 8000;
        if (!S.inView) tToast("حریف پیدا شد! مسابقه ترید شروع شد");
        setStatus(match.mode === "normal"
          ? "مسابقه شروع شد! با ۱۰۰ دلار شروع می‌کنی؛ لانگ یا شورت بزن و زودتر از حریف به ۱۱۰ دلار برس."
          : "مسابقه شروع شد! نمودار را نگاه کن و هر وقت آماده بودی جهت را انتخاب کن — برای تحلیل وقت نامحدود داری.");
        if (S.inView && fresh) { sfx("start"); haptic("ok"); }
        if (fresh && S.inView && !REDUCED) runIntro(match); else { clearIntro(); showCoach(); }
      }
    } else if (match.mode === "normal") {
      var meN = myP();
      var closedAt = (meN && meN.last && meN.last.closedAt) || 0;
      if (closedAt && closedAt !== PREV.myResolvedAt) {
        PREV.myResolvedAt = closedAt;
        var rec = meN.last;
        var why = rec.reason === "tp" ? "حد سود خورد" : rec.reason === "sl" ? "حد ضرر خورد"
          : rec.reason === "liquidation" ? "لیکویید شدی" : rec.reason === "target" ? "به تارگت رسیدی"
          : rec.partial ? fa(Math.round(rec.margin / (rec.margin + (rec.remainingMargin || 0)) * 100)) + "٪ از پوزیشن بسته شد" : "پوزیشن بسته شد";
        if (rec.pnl >= 0) { sfx("win"); haptic("ok"); showPop("✓ " + why + " +" + "$" + rec.pnl.toFixed(2), "win"); }
        else { sfx("lose"); haptic("bad"); showPop("✗ " + why + " −" + "$" + Math.abs(rec.pnl).toFixed(2), "lose"); }
        setStatus(why + "؛ سود/ضرر " + fmtMoney(rec.pnl) + " و موجودی‌ات $" + rec.balanceAfter.toFixed(2) + " شد." + (rec.partial ? " باقی‌مانده با مارجین $" + rec.remainingMargin.toFixed(2) + " ادامه دارد." : ""));
      }
      var openedAt = (meN && meN.position && meN.position.openedAt) || 0;
      if (openedAt && openedAt !== PREV.myOpenAt) {
        PREV.myOpenAt = openedAt;
        setStatus("پوزیشن " + (meN.position.dir === "long" ? "لانگ" : "شورت") + " " + fa(meN.position.leverage) +
          "x در قیمت " + fmtPrice(meN.position.entryPrice) + " باز شد.");
      }
      var on = meN && meN.orderNote, onAt = on ? on.at : 0;
      if (PREV.myOrdAt === undefined) PREV.myOrdAt = onAt;
      if (onAt && onAt !== PREV.myOrdAt) {
        PREV.myOrdAt = onAt;
        if (on.status === "filled") { setStatus("سفارشت پر شد و پوزیشن در " + fmtPrice(on.price) + " باز شد."); sfx("enterUp"); haptic("ok"); tToast("سفارشت پر شد"); }
        else if (on.reason !== "manual" && on.reason !== "end") {
          var why = on.reason === "insufficient" ? "موجودی برای مارجین کافی نبود" : "قیمت از حد سود یا ضرر سفارش رد شده بود";
          setStatus("سفارشت لغو شد: " + why + "."); tToast("سفارش لغو شد");
        } else setStatus("سفارش لغو شد.");
      }
      if (!onAt) PREV.myOrdAt = 0;
      var adds = (meN && meN.position && meN.position.adds) || 0;
      if (openedAt && adds > (PREV.myAdds || 0) && PREV.myAddsAt === openedAt) {
        setStatus("به پوزیشن اضافه شد؛ ورود میانگین " + fmtPrice(meN.position.entryPrice) + " و مارجین $" + meN.position.margin.toFixed(2) + " شد.");
        sfx("start"); haptic("ok");
      }
      PREV.myAdds = adds; PREV.myAddsAt = openedAt;
      if (!openedAt) PREV.myOpenAt = 0;
    } else {
      var me = myP(), opp = oppP();
      var resAt = (me && me.last && me.last.resolvedAt) || 0;
      if (resAt && resAt !== PREV.myResolvedAt) {
        PREV.myResolvedAt = resAt;
        onResolved(me, match);
      }
      var mo = me && me.open ? me.open.enteredAt : 0;
      if (mo && mo !== PREV.myOpenAt) {
        PREV.myOpenAt = mo;
        setStatus("پیش‌بینی «" + (me.open.dir === "up" ? "بالا" : "پایین") + "» در قیمت " + fmtPrice(me.open.entryPrice) + " ثبت شد. ۶۰ ثانیه صبر کن؛ زیر نمودار می‌بینی داری می‌بری یا می‌بازی.");
      }
      if (!mo) PREV.myOpenAt = 0;
      var op = opp ? opp.points || 0 : 0;
      if (op > PREV.oppPoints) {
        sfx("opp");
        if (match.phase === "playing") { setStatus("حریف یک امتیاز گرفت؛ جبرانش کن!"); showPop("حریف امتیاز گرفت", "opp"); }
      }
      var oo = opp && opp.open ? opp.open.enteredAt : 0;
      if (oo && oo !== PREV.oppOpenAt) { PREV.oppOpenAt = oo; sfx("oppEnter"); }
      if (!oo) PREV.oppOpenAt = 0;
    }
    if (match.phase === "finished" && PREV.finishedId !== match.matchId) {
      PREV.finishedId = match.matchId;
      var won = match.winner === match.myIdx;
      sfx(won ? "matchWin" : "matchLose");
      haptic(won ? "ok" : "bad");
      setStatus(match.winner === -2 ? "مسابقه مساوی شد؛ شرط‌ها برگشت." : won ? "🏆 مسابقه تمام شد؛ برنده تویی!" : "مسابقه تمام شد.");
      if (!S.inView) tToast(won ? "مسابقه ترید را بردی! 🏆" : "مسابقه ترید تمام شد");
      clearIntro();
    }
    renderSetup();
    if (inArena()) {
      renderArena();
      if (S.inView) { resizeChart(); startRaf(); startTicker(); }
    }
  }
  window.tradeOnWs = function (m) {
    if (!m || !m.type) return;
    switch (m.type) {
      case "trade_lobby":
        syncClock(m.now);
        S.lobbies = Array.isArray(m.lobbies) ? m.lobbies : [];
        S.lobbySeen = true;
        if (Array.isArray(m.candles)) setCandles(m.candles);
    if (Array.isArray(m.candles5)) setCandles5(m.candles5);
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
          code: m.room.code, stake: m.room.stake, mode: m.room.mode || "binary", inviteUrl: m.room.inviteUrl || "",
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
        syncClock(m.now);
        if (Array.isArray(m.candles)) setCandles(m.candles);
    if (Array.isArray(m.candles5)) setCandles5(m.candles5);
        var wasFresh = S.fresh;
        setPrice(m.price, m.ts, m.fresh);
        if (inArena()) {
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
          setStatus("ورود انجام نشد: " + (m.error || "دوباره تلاش کن."));
        }
        break;
    }
  };

  /* ---------- view enter / leave ---------- */
  function onViewChange() {
    var view = $q("view-trade");
    var nowIn = view.classList.contains("on");
    if (nowIn === S.inView) { if (nowIn) { renderSetup(); if (inArena()) renderArena(); } return; }
    S.inView = nowIn;
    if (nowIn) {
      tSend({ type: "trade_watch" });
      tSend({ type: "trade_lobby" });
      renderSetup();
      if (inArena()) renderArena();
      resizeChart();
      startRaf();
      startTicker();
    } else {
      tSend({ type: "trade_unwatch" });
      stopRaf();
      stopTicker();
      closeHelpQuiet();
    }
  }
  function closeHelpQuiet() { var h = $q("trHelp"); if (h) h.hidden = true; }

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
        if (CFG.mode !== "bot" && CFG.stake === 0) CFG.stake = defaultStake(CFG.kind); // free stake is bot-only
        lsSet("tr_mode", CFG.mode);
        if (CFG.mode === "online") tSend({ type: "trade_lobby" });
        renderSetup(); sfx("tick");
      });
    });
    [].forEach.call($q("trBets").children, function (b) {
      b.addEventListener("click", function () {
        if (S.queued || S.room) return;
        CFG.stake = +b.getAttribute("data-bet");
        lsSet("tr_stake_" + CFG.kind, String(CFG.stake));
        renderSetup(); sfx("tick");
      });
    });
    [].forEach.call($q("trDiffSeg").children, function (b) {
      b.addEventListener("click", function () {
        if (S.queued || S.room) return;
        CFG.difficulty = b.getAttribute("data-diff");
        lsSet("tr_diff", CFG.difficulty);
        renderSetup(); sfx("tick");
      });
    });
    [].forEach.call($q("trChartMode").children, function (b) {
      b.addEventListener("click", function () {
        var cm = b.getAttribute("data-cm");
        S.chartMode = (["c5","c15","c60","c600","c1800","c3600","tick"].indexOf(cm) >= 0) ? cm : "c5";
        lsSet("tr_cm2", S.chartMode);
        CH.dMin = CH.dMax = 0;
        paintChartMode(); sfx("tick");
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
    $q("trLongBtn").addEventListener("click", function () { openNormal("long"); });
    $q("trShortBtn").addEventListener("click", function () { openNormal("short"); });
    $q("trCloseBtn").addEventListener("click", closeNormal);
    [].forEach.call($q("trEntryMode").children, function (b) {
      b.addEventListener("click", function () {
        V.entryMode = b.getAttribute("data-em"); sfx("tick"); haptic("light");
        if (V.entryMode === "limit" && !$q("trLimitPrice").value) { var P0 = S.price || CH.disp; if (P0) $q("trLimitPrice").value = (Math.round(P0 * 0.997 * 100) / 100).toString(); }
        paintNormalForm();
      });
    });
    $q("trLimitPrice").addEventListener("input", function () { if (isNormalMatch()) paintNormalForm(); });
    [].forEach.call($q("trLimitChips").children, function (b) {
      b.addEventListener("click", function () {
        var P0 = S.price || CH.disp; if (!P0) return;
        $q("trLimitPrice").value = (Math.round(P0 * (1 + Number(b.getAttribute("data-lp")) / 100) * 100) / 100).toString();
        paintNormalForm(); sfx("tick"); haptic("light");
      });
    });
    $q("trOrdCancel").addEventListener("click", function () {
      if (!isNormalMatch()) return;
      if (tSend({ type: "trade_order_cancel" })) { sfx("tick"); haptic("light"); $q("trOrdCancel").disabled = true; setStatus("در حال لغو سفارش…"); }
    });
    $q("trTpslBtn").addEventListener("click", function () {
      var me = myP(), p = me && me.position; if (!p) return;
      var tp = numOrNull("trTp2"), sl = numOrNull("trSl2");
      var err = validateLevels(p.dir, S.price || CH.disp, tp, sl);
      if (err) { tToast(err); return; }
      sendTpsl(tp, sl, "حد سود/ضرر ثبت شد.");
      tToast("حد سود/ضرر ثبت شد");
    });
    ["trLev", "trMargin", "trTp", "trSl", "trTp2", "trSl2"].forEach(function (id) {
      $q(id).addEventListener("input", function () { if (isNormalMatch()) { paintNormalForm(); if (id.indexOf("2") > 0) paintNormal(); } });
    });
    $q("trMargin").addEventListener("blur", function () {
      var me = myP(); if (!me) return;
      var v = Number(this.value);
      if (isFinite(v) && v > me.balance) this.value = (Math.floor(me.balance * 100) / 100).toString();
      else if (isFinite(v) && v > 0 && v < 1) this.value = "1";
      paintNormalForm();
    });
    [].forEach.call($q("trLevChips").children, function (b) {
      b.addEventListener("click", function () { $q("trLev").value = b.getAttribute("data-lev"); paintNormalForm(); sfx("tick"); haptic("light"); });
    });
    [].forEach.call($q("trMarginPct").children, function (b) {
      b.addEventListener("click", function () {
        var me = myP(), balN = me ? me.balance : 100, pct = +b.getAttribute("data-pct");
        $q("trMargin").value = pct >= 100 ? (Math.floor(balN * 100) / 100).toString() : Math.max(1, Math.floor(balN * pct) / 100).toString();
        paintNormalForm(); sfx("tick");
      });
    });
    [].forEach.call($q("trDraftDir").children, function (b) {
      b.addEventListener("click", function () { V.draftSide = b.getAttribute("data-dir"); paintNormalForm(); sfx("tick"); });
    });
    // ROE chips: price levels at a given return on margin (draft: from the live price; position: from the entry)
    function roeChips(boxId, inputId, profit, isPos) {
      [].forEach.call($q(boxId).children, function (b) {
        b.addEventListener("click", function () {
          var roe = +b.getAttribute("data-roe"), inp = $q(inputId);
          if (!roe) { inp.value = ""; }
          else if (isPos) {
            var me = myP(), p = me && me.position; if (!p) return;
            inp.value = (Math.round(roePrice(p.entryPrice, p.dir, p.leverage, roe, profit) * 100) / 100).toFixed(2);
          } else {
            var v = nVals(), P = S.price || CH.disp, dd = draftDir(v, P), side = dd && dd !== "conflict" ? dd : V.draftSide;
            V.draftSide = side;
            inp.value = (Math.round(roePrice(P, side, v.lev, roe, profit) * 100) / 100).toFixed(2);
          }
          sfx("tick"); paintNormalForm(); if (isPos) paintNormal();
        });
      });
    }
    roeChips("trTpChips", "trTp", true, false); roeChips("trSlChips", "trSl", false, false);
    roeChips("trTp2Chips", "trTp2", true, true); roeChips("trSl2Chips", "trSl2", false, true);
    $q("trZoomIn").addEventListener("click", function () { setZoom(1.35); sfx("tick"); });
    $q("trZoomOut").addEventListener("click", function () { setZoom(1 / 1.35); sfx("tick"); });
    $q("trLiveBtn").addEventListener("click", function () { V.panTarget = 0; V.cross = null; sfx("tick"); });
    $q("trAddRange").addEventListener("input", function () { if (isNormalMatch()) paintNormal(); });
    [].forEach.call($q("trAddChips").children, function (b) {
      b.addEventListener("click", function () { $q("trAddRange").value = b.getAttribute("data-ap"); paintNormal(); sfx("tick"); haptic("light"); });
    });
    $q("trAddBtn").addEventListener("click", addToPosition);
    $q("trClosePct").addEventListener("input", function () { if (isNormalMatch()) paintNormal(); });
    [].forEach.call($q("trClosePctChips").children, function (b) {
      b.addEventListener("click", function () { $q("trClosePct").value = b.getAttribute("data-cp"); paintNormal(); sfx("tick"); haptic("light"); });
    });
    $q("trNSum").addEventListener("click", function () { setForm(!formOpen()); sfx("tick"); });
    wireChartGestures();
    $q("trCoachOk").addEventListener("click", function () { hideCoach(true); });
    $q("trHelpBtn").addEventListener("click", openHelp);
    $q("trHelpOk").addEventListener("click", closeHelp);
    $q("trHelp").addEventListener("click", function (e) { if (e.target === this) closeHelp(); });
    document.addEventListener("keydown", function (e) {
      if (!S.inView) return;
      if (e.key === "Escape" && !$q("trHelp").hidden) { closeHelp(); return; }
      var tn = (e.target && e.target.tagName) || "";
      if (tn === "INPUT" || tn === "TEXTAREA" || !inArena()) return;
      if (isNormalMatch()) return;
      if (e.key === "ArrowUp") { e.preventDefault(); enter("up"); }
      else if (e.key === "ArrowDown") { e.preventDefault(); enter("down"); }
    });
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
    wireReplay();
    $q("trAgainBtn").addEventListener("click", function () {
      var stake = S.match ? S.match.stake : CFG.stake;
      var vsBot = !!(S.match && S.match.vsBot);
      if (S.match && S.match.difficulty) CFG.difficulty = S.match.difficulty;
      CFG.mode = vsBot ? "bot" : "online"; CFG.stake = stake;
      if (S.match && S.match.mode) CFG.kind = S.match.mode;
      dismissResult();
      if (vsBot) botJoin(); else onlineJoin();
    });
    $q("trSndBtn").addEventListener("click", function () {
      soundOn = !soundOn;
      lsSet("tr_sound", soundOn ? "1" : "0");
      $q("trSndBtn").classList.toggle("off", !soundOn);
      tToast(soundOn ? "صدا روشن شد" : "صدا خاموش شد");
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
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden && S.inView) { CH.lastT = 0; if (inArena()) { resizeChart(); startRaf(); } }
    });
    new MutationObserver(onViewChange)
      .observe($q("view-trade"), { attributes: true, attributeFilter: ["class"] });
    if ($q("view-trade").classList.contains("on")) onViewChange();
  }
  init();
  window.__trade = { S: S, CFG: CFG, CH: CH, TK: TK, CK: CK };
})();
