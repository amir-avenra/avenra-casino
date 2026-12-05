/* shell v9 — sound, cinematic entry, result FX */
(function(){
  "use strict";
  var $ = function(id){ return document.getElementById(id); };
  var reduced = false;
  try { reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch (e) {}
  function lsGet(k, d){ try { var v = localStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; } }
  function lsSet(k, v){ try { localStorage.setItem(k, v); } catch (e) {} }
  function hap(kind){
    try {
      var h = window.Telegram && window.Telegram.WebApp && window.Telegram.WebApp.HapticFeedback;
      if (!h) return;
      if (kind === "success" || kind === "error" || kind === "warning") h.notificationOccurred(kind);
      else if (kind === "select") h.selectionChanged();
      else h.impactOccurred(kind || "light");
    } catch (e) {}
  }

  /* ---------- sound engine (tiny WebAudio synth, no assets) ---------- */
  var SND = (function(){
    var ctx = null, master = null, on = lsGet("shellSnd", "1") !== "0", nbuf = null;
    function ensure(){
      if (ctx) return ctx;
      var AC = window.AudioContext || window.webkitAudioContext; if (!AC) return null;
      try { ctx = new AC(); master = ctx.createGain(); master.gain.value = 0.55; master.connect(ctx.destination); } catch (e) { ctx = null; }
      return ctx;
    }
    function unlock(){ var c = ensure(); if (c && c.state === "suspended") c.resume(); }
    function tone(f, d, type, vol, when, to){
      if (!on) return; var c = ensure(); if (!c) return;
      var t = c.currentTime + (when || 0), o = c.createOscillator(), g = c.createGain();
      o.type = type || "sine"; o.frequency.setValueAtTime(f, t);
      if (to) o.frequency.exponentialRampToValueAtTime(to, t + d);
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol || 0.1, t + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, t + d);
      o.connect(g); g.connect(master); o.start(t); o.stop(t + d + 0.03);
    }
    function noise(d, vol, when, f0, f1, q){
      if (!on) return; var c = ensure(); if (!c) return;
      if (!nbuf) { nbuf = c.createBuffer(1, c.sampleRate, c.sampleRate); var a = nbuf.getChannelData(0); for (var i = 0; i < a.length; i++) a[i] = Math.random() * 2 - 1; }
      var t = c.currentTime + (when || 0), s = c.createBufferSource(), fl = c.createBiquadFilter(), g = c.createGain();
      s.buffer = nbuf; s.loop = true; fl.type = "bandpass"; fl.Q.value = q || 1.2;
      fl.frequency.setValueAtTime(f0, t); if (f1) fl.frequency.exponentialRampToValueAtTime(f1, t + d);
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol, t + Math.min(0.04, d / 3)); g.gain.exponentialRampToValueAtTime(0.0001, t + d);
      s.connect(fl); fl.connect(g); g.connect(master); s.start(t); s.stop(t + d + 0.05);
    }
    var api = {
      unlock: unlock,
      enabled: function(){ return on; },
      set: function(v){ on = !!v; lsSet("shellSnd", on ? "1" : "0"); if (on) { unlock(); api.tap(); } },
      tap:  function(){ tone(900, 0.05, "sine", 0.07); noise(0.025, 0.04, 0, 4200, 0, 0.8); },
      tab:  function(){ tone(520, 0.07, "triangle", 0.08); tone(780, 0.09, "triangle", 0.07, 0.05); },
      chip: function(){ [0, 0.07, 0.13].forEach(function(w, i){ tone(1800 - i * 160, 0.03, "square", 0.025, w); noise(0.035, 0.07, w, 3800, 2600, 2); }); },
      coin: function(){ tone(1319, 0.14, "sine", 0.09); tone(1760, 0.32, "sine", 0.08, 0.08); },
      win:  function(){ [523, 659, 784, 1047].forEach(function(f, i){ tone(f, 0.26, "triangle", 0.09, i * 0.085); }); tone(1568, 0.5, "sine", 0.05, 0.34); },
      lose: function(){ tone(330, 0.42, "sawtooth", 0.05, 0, 190); tone(247, 0.5, "sine", 0.06, 0.08, 150); },
      tick: function(hi){ tone(hi ? 988 : 660, 0.09, "sine", 0.1); },
      go:   function(){ tone(784, 0.22, "triangle", 0.1); tone(1175, 0.3, "triangle", 0.09, 0.02); tone(1568, 0.36, "sine", 0.05, 0.05); },
      whoosh: function(){ noise(0.5, 0.16, 0, 260, 3400, 0.9); tone(120, 0.45, "sine", 0.06, 0, 420); },
      spin: function(){ var t = 0, gap = 0.05; for (var i = 0; i < 36 && t < 4.4; i++) { tone(1100 + (i % 2) * 90, 0.03, "square", 0.025, t); t += gap; gap *= 1.075; } }
    };
    return api;
  })();
  window.SHELLSND = SND;
  document.addEventListener("pointerdown", function(){ SND.unlock(); }, { capture: true, passive: true });

  /* delegated UI sounds (only for the lobby shell; games have their own) */
  var SHELL_SEL = ".tabbar button, #view-games button, #view-wallet button, #view-bonus button, #view-profile button, .ledger button, .snd-btn, .sw";
  document.addEventListener("pointerdown", function(e){
    var el = e.target && e.target.closest ? e.target.closest(SHELL_SEL) : null;
    if (!el || el.disabled) return;
    if (el.closest(".tabbar")) { SND.tab(); hap("select"); return; }
    if (el.closest("#view-games .tile, .hero8 .cta")) return;     /* the cinematic entry plays its own sound */
    if (el.id === "spinBtn") { SND.spin(); hap("medium"); return; }
    SND.tap(); hap("light");
  }, true);

  /* balance went up → little coin ding (not on first load / reconnect) */
  (function(){
    var el = $("balanceVal"), prev = null, born = Date.now(), last = 0;
    if (!el || !window.MutationObserver) return;
    function val(){ var n = parseFloat(String(el.textContent || "").replace(/[^0-9.\-]/g, "")); return isFinite(n) ? n : null; }
    new MutationObserver(function(){
      var n = val(); if (n === null) return;
      if (prev !== null && n > prev + 0.0049 && Date.now() - born > 3500 && Date.now() - last > 500) { last = Date.now(); SND.coin(); }
      prev = n;
    }).observe(el, { childList: true, characterData: true, subtree: true });
    prev = val();
  })();

  /* ---------- toggles (header button + profile switches) ---------- */
  var ICON_ON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z" fill="currentColor" fill-opacity=".2"/><path d="M15.5 9c1 .8 1.5 1.900 1.500 3s-.5 2.200-1.500 3M18 6.500c1.800 1.400 2.800 3.200 2.800 5.500s-1 4.100-2.800 5.500"/></svg>';
  var ICON_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z" fill="currentColor" fill-opacity=".2"/><path d="m16 9.500 5 5M21 9.500l-5 5"/></svg>';
  var introOn = lsGet("shellIntro", "1") !== "0";
  function paint(){
    var b = $("sndBtn"); if (b) { b.innerHTML = SND.enabled() ? ICON_ON : ICON_OFF; b.classList.toggle("off", !SND.enabled()); b.setAttribute("aria-pressed", SND.enabled() ? "true" : "false"); }
    var s1 = $("swSound"), s2 = $("swIntro");
    if (s1) s1.setAttribute("aria-checked", SND.enabled() ? "true" : "false");
    if (s2) s2.setAttribute("aria-checked", introOn ? "true" : "false");
  }
  function toggleSound(){ SND.set(!SND.enabled()); paint(); }
  var sb = $("sndBtn"); if (sb) sb.addEventListener("click", toggleSound);
  var w1 = $("swSound"); if (w1) w1.addEventListener("click", toggleSound);
  var w2 = $("swIntro"); if (w2) w2.addEventListener("click", function(){ introOn = !introOn; lsSet("shellIntro", introOn ? "1" : "0"); paint(); if (SND.enabled()) SND.tap(); });
  paint();

  /* ---------- cinematic entry ---------- */
  var GAMES = {
    poker:   { t: "پوکر هولدم",  s: "میز زنده، بازیکن واقعی" },
    penalty: { t: "پنالتی",       s: "دوئل ۵ ضربه‌ای، یک برنده" },
    race:    { t: "مسابقه ماشین", s: "۳ دور، اولین نفر همه‌چیز را می‌برد" },
    hokm:    { t: "حکم",          s: "حکم‌ات را بگو و دست را ببر" },
    crash:   { t: "کرش",          s: "قبل از انفجار برداشت کن" },
    nardi:   { t: "تخته‌نرد",     s: "تاس را بینداز" }
  };
  var intro = null, busy = false, timers = [];
  function build(){
    if (intro) return intro;
    intro = document.createElement("div"); intro.id = "intro"; intro.setAttribute("aria-hidden", "true");
    intro.innerHTML = '<span class="poster" id="introPoster"></span><div class="iv"></div><div class="ic"><div class="ih" id="introTitle"></div><div class="is" id="introSub"></div></div><div class="in" id="introNum"></div><div class="ik">برای رد شدن لمس کن</div>';
    document.body.appendChild(intro);
    intro.addEventListener("click", function(){ if (busy) finish(true); });
    return intro;
  }
  function later(fn, ms){ timers.push(setTimeout(fn, ms)); }
  var target = null;
  function finish(skip){
    timers.forEach(clearTimeout); timers = [];
    var g = target; target = null;
    if (!g) return;
    if (typeof window.showView === "function") window.showView(g);
    SND.go(); hap("success");
    intro.classList.add("out");
    setTimeout(function(){ intro.classList.remove("on", "out"); busy = false; }, skip ? 120 : 380);
  }
  function enter(g){
    var info = GAMES[g]; build(); busy = true; target = g;
    $("introPoster").className = "poster p-" + g;
    $("introTitle").textContent = info.t; $("introSub").textContent = info.s; $("introNum").textContent = "";
    intro.className = "on"; void intro.offsetWidth; intro.classList.add("run");
    SND.whoosh(); hap("medium");
    [["۳", 520], ["۲", 800], ["۱", 1080]].forEach(function(p, i){
      later(function(){ var n = $("introNum"); n.textContent = p[0]; n.classList.remove("pop"); void n.offsetWidth; n.classList.add("pop"); SND.tick(false); hap("light"); }, p[1]);
    });
    later(function(){ finish(false); }, 1400);
  }
  document.addEventListener("click", function(e){
    if (busy) {
      /* The intro itself must stay clickable: its own bubble handler on
         #intro is what skips it (finish(true)). This document capture
         handler runs FIRST, so swallowing the click here would make
         "tap to skip" a lie — the intro would only end on its 1400ms
         timer. (Fixed 2026-12-05 during the v9/v10 integration; the bug
         was proven with a DOM stub: a click on #intro never reached its
         own handler.) Clicks anywhere else while busy stay swallowed. */
      var onIntro = e.target && e.target.closest ? e.target.closest("#intro") : null;
      if (!onIntro) { e.stopPropagation(); e.preventDefault(); }
      return;
    }
    var t = e.target && e.target.closest ? e.target.closest("[data-goto]") : null;
    if (!t) return;
    var g = t.getAttribute("data-goto");
    if (!GAMES[g] || !introOn || reduced || !t.closest("#view-games")) return;
    e.stopPropagation(); e.preventDefault(); enter(g);
  }, true);

  /* ---------- result FX (confetti + count-up) ---------- */
  var COLORS = ["#2bff88", "#00e5c3", "#ffc94d", "#ffffff", "#7dffb8"];
  function confetti(box, n){
    var cv = document.createElement("canvas"); cv.className = "fxc"; box.insertBefore(cv, box.firstChild);
    var W = cv.width = box.clientWidth || 360, H = cv.height = box.clientHeight || 640, c = cv.getContext("2d"), ps = [], i;
    for (i = 0; i < n; i++) ps.push({ x: W / 2 + (Math.random() - .5) * 60, y: H * .42, vx: (Math.random() - .5) * 520, vy: -180 - Math.random() * 520, r: 3 + Math.random() * 4, a: Math.random() * 6.28, va: (Math.random() - .5) * 12, col: COLORS[i % COLORS.length] });
    var t0 = performance.now(), last = t0;
    (function f(now){
      var dt = Math.min(.04, (now - last) / 1000); last = now; c.clearRect(0, 0, W, H);
      var alive = 0;
      ps.forEach(function(p){
        p.vy += 900 * dt; p.vx *= .992; p.x += p.vx * dt; p.y += p.vy * dt; p.a += p.va * dt;
        if (p.y < H + 20) { alive++; c.save(); c.translate(p.x, p.y); c.rotate(p.a); c.fillStyle = p.col; c.globalAlpha = Math.max(0, 1 - (now - t0) / 3200); c.fillRect(-p.r, -p.r / 2, p.r * 2, p.r); c.restore(); }
      });
      if (alive && now - t0 < 3400) requestAnimationFrame(f); else if (cv.parentNode) cv.parentNode.removeChild(cv);
    })(t0);
  }
  function countUp(el){
    var m = /\$\s*([0-9][0-9,]*(?:\.[0-9]+)?)/.exec(el.textContent || ""); if (!m) return;
    var end = parseFloat(m[1].replace(/,/g, "")), txt = el.textContent, t0 = performance.now(), D = 950;
    (function f(now){
      var k = Math.min(1, (now - t0) / D), e = 1 - Math.pow(1 - k, 3);
      el.textContent = txt.replace(m[0], "$" + (end * e).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
      if (k < 1) requestAnimationFrame(f); else { el.textContent = txt; SND.coin(); }
    })(t0);
  }
  function watch(id, moneyId, isWin){
    var box = $(id); if (!box || !window.MutationObserver) return;
    var was = box.classList.contains("hidden");
    new MutationObserver(function(){
      var hidden = box.classList.contains("hidden");
      if (was && !hidden) {
        var card = box.querySelector(".pen-result-card, .race-res-card"), win = card ? isWin(card) : null;
        if (win === true && !reduced) { confetti(box, 110); hap("success"); }
        else if (win === false) hap("error");
        var money = moneyId ? $(moneyId) : box.querySelector(".race-res-sub");
        if (win === true && money && !reduced) countUp(money);
      }
      was = hidden;
    }).observe(box, { attributes: true, attributeFilter: ["class"] });
  }
  watch("penResult", "penResultMoney", function(c){ return c.classList.contains("win") ? true : (c.classList.contains("lose") ? false : null); });
  watch("raceResult", "raceResSub", function(c){ var t = ($("raceResTitle") || {}).textContent || ""; return /بردی/.test(t) ? true : (/باختی/.test(t) ? false : null); });
})();
