/* shell v10 — level, badges, number format, skeleton release, aria */
(function(){
  "use strict";
  var $ = function(id){ return document.getElementById(id); };
  function lsGet(k){ try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v){ try { localStorage.setItem(k, v); } catch (e) {} }
  /* money with thousands separators: $1,234.50 */
  window.fmtUsd = function(c){ var n = Number(c) / 100; if (!isFinite(n)) n = 0; return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); };

  /* skeleton shimmer until the server answers (or 7 s) */
  var done = false;
  function ready(){ if (done) return; done = true; document.body.classList.remove("net-wait"); }
  document.body.classList.add("net-wait"); setTimeout(ready, 7000);
  var sp = window.shellProfile;
  window.shellProfile = function(){ ready(); return sp && sp.apply(this, arguments); };

  /* level + badges, derived only from real server stats */
  var RANKS = [[3, "تازه‌وارد"], [6, "بازیکن"], [10, "حرفه‌ای"], [15, "استاد"], [999, "افسانه"]];
  var IC = {
    star:  '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 3l2.4 5.2 5.6.7-4.2 3.8 1.2 5.6L12 15.6 7 18.3l1.2-5.6L4 8.9l5.6-.7z"/></svg>',
    dice:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="4" y="4" width="16" height="16" rx="4"/><circle cx="9" cy="9" r="1.3" fill="currentColor"/><circle cx="15" cy="15" r="1.3" fill="currentColor"/><circle cx="12" cy="12" r="1.3" fill="currentColor"/></svg>',
    chips: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><ellipse cx="12" cy="7" rx="7" ry="3"/><path d="M5 7v5c0 1.7 3.100 3 7 3s7-1.300 7-3V7M5 12v5c0 1.700 3.100 3 7 3s7-1.300 7-3v-5"/></svg>',
    crown: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 18l-1-10 5 4 4-7 4 7 5-4-1 10z"/></svg>',
    up:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 17l5-5 4 4 7-8"/><path d="M15 8h5v5"/></svg>',
    gem:   '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2l9 10-9 10L3 12z"/></svg>'
  };
  var BADGES = [
    { id: "first_win", t: "اولین برد",  d: "یک بازی را ببر",              ic: "star",  ok: function(s){ return s.wins >= 1; } },
    { id: "g10",       t: "۱۰ بازی",    d: "۱۰ بازی انجام بده",           ic: "dice",  ok: function(s){ return s.played >= 10; } },
    { id: "g50",       t: "۵۰ بازی",    d: "۵۰ بازی انجام بده",           ic: "chips", ok: function(s){ return s.played >= 50; } },
    { id: "w10",       t: "۱۰ برد",     d: "۱۰ بازی را ببر",              ic: "crown", ok: function(s){ return s.wins >= 10; } },
    { id: "profit",    t: "سودآور",     d: "با حداقل ۵ بازی، سود خالص مثبت داشته باش", ic: "up", ok: function(s){ return s.played >= 5 && s.net > 0; } },
    { id: "big",       t: "برد بزرگ",   d: "در شرط ۰٫۵۰$ یک بازی را ببر", ic: "gem",   ok: function(s){ return s.best >= 50; } }
  ];
  function calc(s){
    // A negative point costs 50 XP — about two and a half wins. It can drop
    // a level outright at low levels, and visibly shrinks the progress bar
    // at high ones. XP never goes below 0 (level 1 is the floor).
    var xp = Math.max(0, (s.played || 0) * 10 + (s.wins || 0) * 20 - (s.negatives || 0) * 50), L = Math.min(50, Math.floor(Math.sqrt(xp / 25)) + 1);
    var a = 25 * (L - 1) * (L - 1), b = 25 * L * L, rank = "";
    for (var i = 0; i < RANKS.length; i++) if (L < RANKS[i][0]) { rank = RANKS[i][1]; break; }
    return { xp: xp, L: L, a: a, b: b, p: L >= 50 ? 1 : (xp - a) / (b - a), rank: rank };
  }
  function note(msg){ try { if (typeof window.toast === "function") window.toast(msg); } catch (e) {} }
  function render(stats){
    var s = { played: 0, wins: 0, losses: 0, draws: 0, best: 0, net: 0, negatives: 0 };
    if (stats) for (var k in s) s[k] = Number(stats[k]) || 0;
    var c = calc(s);
    if (stats) ready();
    var hx = $("lvlNum"), rk = $("lvlRank"), sm = $("lvlSub"), bar = $("lvlBar"), xp = $("lvlXp"), mini = $("lvlHex");
    if (hx) hx.textContent = c.L;
    if (mini) mini.textContent = c.L;
    if (rk) rk.textContent = c.rank;
    if (sm) sm.textContent = (c.L >= 50 ? "بالاترین سطح" : "تا سطح " + (c.L + 1) + ": " + (c.b - c.xp) + " امتیاز") + (s.negatives > 0 ? " · امتیاز منفی: " + s.negatives : "");
    if (bar) bar.style.width = Math.round(c.p * 100) + "%";
    if (xp) xp.textContent = c.xp + " / " + c.b + " XP";
    var prevL = lsGet("shellLvl"), got = (lsGet("shellBadges") || "").split(",").filter(Boolean), have = [], fresh = [];
    var box = $("badgeGrid");
    if (box) box.innerHTML = "";
    BADGES.forEach(function(b){
      var on = b.ok(s); if (on) { have.push(b.id); if (got.indexOf(b.id) < 0) fresh.push(b); }
      if (!box) return;
      var el = document.createElement("button"); el.type = "button"; el.className = "bdg " + (on ? "on" : "lock");
      el.innerHTML = '<span class="ic">' + IC[b.ic] + '</span><b></b>'; el.lastChild.textContent = b.t;
      el.setAttribute("aria-label", b.t + (on ? " — باز شده" : " — قفل: " + b.d));
      el.addEventListener("click", function(){ note(on ? "«" + b.t + "» را گرفتی ✓" : "برای باز شدن: " + b.d); });
      box.appendChild(el);
    });
    if (stats) {   /* announce only real changes after the first run */
      if (prevL !== null && Number(prevL) > c.L) { note("امتیاز منفی ثبت شد — سطحت به " + c.L + " رسید"); }
      else if (prevL !== null && Number(prevL) < c.L) { note("سطح جدید: " + c.L + " — " + c.rank); if (window.SHELLSND) window.SHELLSND.win(); }
      else if (prevL !== null && got.length >= 0 && lsGet("shellBadges") !== null && fresh.length) { note("نشان جدید: «" + fresh[0].t + "»"); if (window.SHELLSND) window.SHELLSND.win(); }
      lsSet("shellLvl", String(c.L)); lsSet("shellBadges", have.join(","));
    }
  }
  var rs = window.shellRenderStats;
  if (typeof rs === "function") window.shellRenderStats = function(){ var r = rs.apply(this, arguments); try { render(typeof SHELL !== "undefined" ? SHELL.stats : null); } catch (e) {} return r; };
  render(null);

  /* aria: announce toasts / banner, mark the active tab */
  ["toast", "netBanner"].forEach(function(id){ var e = $(id); if (e) { e.setAttribute("role", "status"); e.setAttribute("aria-live", "polite"); } });
  var tabs = document.querySelectorAll(".tabbar button");
  function mark(){ tabs.forEach(function(b){ if (b.classList.contains("on")) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current"); }); }
  if (window.MutationObserver) tabs.forEach(function(b){ new MutationObserver(mark).observe(b, { attributes: true, attributeFilter: ["class"] }); });
  mark();
  document.querySelectorAll(".hud-btn:not([aria-label])").forEach(function(b){ if (!b.textContent.trim() || b.textContent.trim().length < 3) b.setAttribute("aria-label", b.title || "دکمه"); });
})();
