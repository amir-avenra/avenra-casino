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
  function paintNormal() {
    if (!isNormalMatch()) return;
    var m = S.match, me = myP(), sn = nowS();
    $q("trNBalance").textContent = "$" + (me ? me.equity : 100).toFixed(2);
    $q("trNClock").textContent = fmtClock((m.endsAt || sn) - sn);
    var pos = me && me.position;
    $q("trNOpen").hidden = !!pos || m.phase !== "playing";
    $q("trNPosition").hidden = !pos;
    var canOpen = m.phase === "playing" && feedFresh() && Date.now() >= S.introUntil;
    $q("trLongBtn").disabled = !canOpen;
    $q("trShortBtn").disabled = !canOpen;
    if (pos) {
      var pnl = (S.price && pos.entryPrice)
        ? pos.margin * pos.leverage * (pos.dir === "long" ? 1 : -1) * (S.price / pos.entryPrice - 1)
        : (pos.pnl || 0);
      $q("trNPosInfo").textContent = (pos.dir === "long" ? "لانگ ▲" : "شورت ▼") + " · " + fa(pos.leverage) + "x · مارجین $" + pos.margin.toFixed(0) + " · ورود " + fmtPrice(pos.entryPrice);
      var pe = $q("trNPnl");
      pe.textContent = (pnl >= 0 ? "+" : "−") + "$" + Math.abs(pnl).toFixed(2);
      pe.className = pnl >= 0 ? "pos" : "neg";
      $q("trNLiq").textContent = "قیمت لیکویید: " + fmtPrice(pos.liquidationPrice) +
        (pos.tp ? " · حد سود: " + fmtPrice(pos.tp) : "") + (pos.sl ? " · حد ضرر: " + fmtPrice(pos.sl) : "");
      $q("trCloseBtn").disabled = !feedFresh();
      var arena = $q("trArena");
      arena.classList.toggle("win", pnl > 0); arena.classList.toggle("lose", pnl < 0);
    }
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
    if (wasHidden && won) startConfetti();
  }
  function dismissResult() {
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
  function drawCandles(g, geo, now) {
    var iv = IVS[S.chartMode] || 5000, sn = nowS(), open = openTrade();
    var slots = Math.max(12, Math.min(90, Math.round(36 / (S.zoom || 1))));
    var histSlots = Math.round(slots * 2 / 3);
    var slot = geo.plotW / slots, nowX = geo.padL + histSlots * slot;
    function X(t) { return nowX + (t - sn) / iv * slot; }
    var tFrom = sn - (histSlots + 1) * iv;
    var all = buildCandles(iv, tFrom), vis = [], i, c;
    var liveT = Math.floor(sn / iv) * iv;
    // make sure the live candle exists and closes on the smoothed price
    var lastC = all[all.length - 1];
    if (!lastC || lastC.t < liveT) { lastC = { t: liveT, o: CH.disp, h: CH.disp, l: CH.disp, c: CH.disp }; all.push(lastC); }
    for (i = 0; i < all.length; i++) { c = all[i]; if (X(c.t + iv / 2) > geo.padL - slot && X(c.t + iv / 2) < geo.plotR) vis.push(c); }
    var lo = CH.disp, hi = CH.disp;
    vis.forEach(function (k) { var cl = (k === lastC) ? CH.disp : k.c; lo = Math.min(lo, k.l, cl); hi = Math.max(hi, k.h, cl); });
    if (open) { lo = Math.min(lo, open.entryPrice); hi = Math.max(hi, open.entryPrice);
      if (open.tp) { lo = Math.min(lo, open.tp); hi = Math.max(hi, open.tp); }
      if (open.sl) { lo = Math.min(lo, open.sl); hi = Math.max(hi, open.sl); } }
    var ys = yScale(geo, lo, hi), Y = ys.Y;
    gridY(g, geo, ys);
    // time grid
    var every = iv === 5000 ? 30000 : iv === 15000 ? 60000 : iv === 60000 ? 300000 : iv === 600000 ? 3600000 : iv === 1800000 ? 10800000 : 21600000;
    g.font = "600 9.5px system-ui, sans-serif"; g.textAlign = "center";
    for (var t = Math.ceil((sn - (histSlots + 1) * iv) / every) * every; t < sn + (slots - histSlots + 1) * iv; t += every) {
      var gx = X(t); if (gx < geo.padL + 16 || gx > geo.plotR - 16) continue;
      g.fillStyle = "rgba(140,140,140,.8)"; g.fillText(iv <= 15000 ? clock2(t) : clock2(t).slice(0, 5), gx, geo.padT + geo.plotH + 14);
    }
    var lx = Math.min(geo.plotR - slot * 0.4, Math.max(geo.padL, X(liveT + iv / 2)));
    // candles
    var bw = Math.max(4, Math.min(slot * 0.78, 17)), n = vis.length;
    if (open) { entryShadow(g, geo, X(open.enteredAt), open.expiresAt ? X(open.expiresAt) : NaN, nowX, Y(open.entryPrice), open.dir); tpSlLines(g, geo, ys, open); }
    g.save(); g.beginPath(); g.rect(geo.padL, geo.padT - 2, geo.plotW, geo.plotH + 6); g.clip();
    for (i = 0; i < n; i++) {
      c = vis[i];
      var isLive = c === lastC, close = isLive ? CH.disp : c.c;
      var hh = Math.max(c.h, close), ll = Math.min(c.l, close), up = close >= c.o;
      var cx = X(c.t + iv / 2), age = n > 1 ? i / (n - 1) : 1;
      var alpha = 1;
      g.save(); g.globalAlpha = alpha; g.strokeStyle = up ? TR_UP : TR_DN; g.lineWidth = 1.5; g.lineCap = "butt";
      g.beginPath(); g.moveTo(cx, Y(hh)); g.lineTo(cx, Y(ll)); g.stroke(); g.restore();
      capsule(g, cx, Y(Math.max(c.o, close)), Y(Math.min(c.o, close)), bw, up, alpha, i >= n - 3);
    }
    g.restore();
    if (n < 4) {
      g.fillStyle = "rgba(160,160,160,.8)"; g.font = "700 11px system-ui, sans-serif"; g.textAlign = "left";
      g.fillText("شمع‌ها همزمان با قیمت ساخته می‌شوند…", geo.padL + 8, geo.padT + 20);
    }
    // opening + finish line
    var lastY = Y(CH.disp), winning = false;
    if (open) {
      winning = open.dir === "up" ? CH.disp > open.entryPrice : CH.disp < open.entryPrice;
      var ey = Y(open.entryPrice), xs = X(open.enteredAt), xe = open.expiresAt ? X(open.expiresAt) : -9999;
      // Binary-options style: lines behind the candles (entryShadow
      // above); on top only the tiny on-line entry marker, the
      // expiry countdown pill, axis tags and the bottom chip.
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
    // live price: tag on the axis only, no line across the candles
    CH.dotX = lx; CH.dotY = lastY;
    priceTag(g, geo, ys, lastY, winning, open);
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
    $q("trZoomIn").hidden = !normal;
    $q("trZoomOut").hidden = !normal;
  }
  function setZoom(f) {
    S.zoom = Math.max(0.4, Math.min(3, (S.zoom || 1) * f));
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
    var lev = Number($q("trLev").value) || 10;
    var margin = Number($q("trMargin").value);
    if (!isFinite(margin) || margin <= 0) { tToast("مارجین را درست وارد کن"); return; }
    ctx(); hideCoach(true);
    if (!tSend({ type: "trade_open", dir: dir, leverage: lev, margin: margin, tp: numOrNull("trTp"), sl: numOrNull("trSl") })) {
      tToast("اتصال برقرار نیست"); return;
    }
    sfx(dir === "long" ? "enterUp" : "enterDown"); haptic("light");
    setStatus("در حال باز کردن پوزیشن " + (dir === "long" ? "لانگ" : "شورت") + "…");
  }
  function closeNormal() {
    if (!isNormalMatch()) return;
    ctx();
    if (tSend({ type: "trade_close" })) { sfx("tick"); setStatus("در حال بستن پوزیشن…"); }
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
          : rec.reason === "liquidation" ? "لیکویید شدی" : rec.reason === "target" ? "به تارگت رسیدی" : "پوزیشن بسته شد";
        if (rec.pnl >= 0) { sfx("win"); haptic("ok"); showPop("✓ " + why + " +" + "$" + rec.pnl.toFixed(2), "win"); }
        else { sfx("lose"); haptic("bad"); showPop("✗ " + why + " −" + "$" + Math.abs(rec.pnl).toFixed(2), "lose"); }
        setStatus(why + "؛ سود/ضرر " + fmtMoney(rec.pnl) + " و موجودی‌ات $" + rec.balanceAfter.toFixed(2) + " شد.");
      }
      var openedAt = (meN && meN.position && meN.position.openedAt) || 0;
      if (openedAt && openedAt !== PREV.myOpenAt) {
        PREV.myOpenAt = openedAt;
        setStatus("پوزیشن " + (meN.position.dir === "long" ? "لانگ" : "شورت") + " " + fa(meN.position.leverage) +
          "x در قیمت " + fmtPrice(meN.position.entryPrice) + " باز شد.");
      }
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
    $q("trTpslBtn").addEventListener("click", function () {
      if (tSend({ type: "trade_tpsl", tp: numOrNull("trTp2"), sl: numOrNull("trSl2") })) tToast("حد سود/ضرر ثبت شد");
    });
    $q("trLev").addEventListener("input", function () { $q("trLevVal").textContent = this.value + "x"; });
    [].forEach.call($q("trMarginPct").children, function (b) {
      b.addEventListener("click", function () {
        var me = myP(), balN = me ? me.balance : 100;
        $q("trMargin").value = Math.max(1, Math.floor(balN * (+b.getAttribute("data-pct")) / 100));
        sfx("tick");
      });
    });
    $q("trZoomIn").addEventListener("click", function () { setZoom(1.35); sfx("tick"); });
    $q("trZoomOut").addEventListener("click", function () { setZoom(1 / 1.35); sfx("tick"); });
    // Free zoom on the chart: pinch (touch), wheel (desktop), double-tap reset.
    (function () {
      var wrap = $q("trChartWrap"), pinchD = 0, pinchZ = 1, lastTap = 0;
      function dist(t) { var dx = t[0].clientX - t[1].clientX, dy = t[0].clientY - t[1].clientY; return Math.sqrt(dx * dx + dy * dy); }
      wrap.addEventListener("touchstart", function (e) {
        if (!isNormalMatch()) return;
        if (e.touches.length === 2) { pinchD = dist(e.touches); pinchZ = S.zoom || 1; }
        else if (e.touches.length === 1) {
          var now = Date.now();
          if (now - lastTap < 320) { S.zoom = 1; CH.dMin = CH.dMax = 0; }
          lastTap = now;
        }
      }, { passive: true });
      wrap.addEventListener("touchmove", function (e) {
        if (!isNormalMatch() || e.touches.length !== 2 || !pinchD) return;
        e.preventDefault();
        S.zoom = Math.max(0.4, Math.min(3, pinchZ * dist(e.touches) / pinchD));
        CH.dMin = CH.dMax = 0;
      }, { passive: false });
      wrap.addEventListener("wheel", function (e) {
        if (!isNormalMatch()) return;
        e.preventDefault();
        setZoom(e.deltaY < 0 ? 1.15 : 1 / 1.15);
      }, { passive: false });
    })();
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
