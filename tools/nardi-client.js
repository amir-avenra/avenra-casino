/* ================= BACKGAMMON (v2: full rules, vs computer) ================= */
(function () {
  "use strict";
  var E = NardiEngine;
  var $q = function (id) { return document.getElementById(id); };

  /* ---------- geometry (board units; everything is positioned in % of these) ---------- */
  var F = 22, PW = 62, BW = 46, TW = 54, GAP = 6, TH = 330, MG = 44, CD = 54;
  var W = F + 6 * PW + BW + 6 * PW + GAP + TW + F;       // 894
  var H = F + TH + MG + TH + F;                          // 748
  var BAR_X = F + 6 * PW, RIGHT_X = BAR_X + BW, TRAY_X = W - F - TW;
  var MID_Y = H / 2;
  function pct(v, total) { return (v / total * 100).toFixed(3) + "%"; }
  function place(el, x, y, w, h) {
    el.style.left = pct(x, W); el.style.top = pct(y, H);
    el.style.width = pct(w, W); el.style.height = pct(h, H);
  }
  function colX(idx) {
    if (idx <= 5) return RIGHT_X + (5 - idx) * PW;
    if (idx <= 11) return F + (11 - idx) * PW;
    if (idx <= 17) return F + (idx - 12) * PW;
    return RIGHT_X + (idx - 18) * PW;
  }
  function isTop(idx) { return idx >= 12; }

  /* ---------- prefs / sound / haptics ---------- */
  var PREF_KEY = "bg_prefs_v2";
  var prefs = { sound: true, numbers: true, autoEnd: false, autoForced: true, fast: false };
  try { var sv = JSON.parse(localStorage.getItem(PREF_KEY) || "null"); if (sv) for (var k in prefs) if (typeof sv[k] === "boolean") prefs[k] = sv[k]; } catch (e) {}
  function savePrefs() { try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch (e) {} }

  var actx = null;
  function ctx() {
    if (!actx) { try { actx = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { actx = null; } }
    if (actx && actx.state === "suspended") { try { actx.resume(); } catch (e) {} }
    return actx;
  }
  function burst(freq, dur, type, vol, delay) {
    var a = ctx(); if (!a) return;
    try {
      var t = a.currentTime + (delay || 0), o = a.createOscillator(), g = a.createGain();
      o.type = type || "triangle"; o.frequency.setValueAtTime(freq, t);
      o.frequency.exponentialRampToValueAtTime(Math.max(40, freq * 0.45), t + dur);
      g.gain.setValueAtTime(vol || 0.15, t); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g); g.connect(a.destination); o.start(t); o.stop(t + dur + 0.02);
    } catch (e) {}
  }
  function noise(dur, vol, delay) {
    var a = ctx(); if (!a) return;
    try {
      var n = Math.floor(a.sampleRate * dur), buf = a.createBuffer(1, n, a.sampleRate), d = buf.getChannelData(0);
      for (var i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / n);
      var s = a.createBufferSource(), g = a.createGain(), t = a.currentTime + (delay || 0);
      s.buffer = buf; g.gain.value = vol || 0.12; s.connect(g); g.connect(a.destination); s.start(t);
    } catch (e) {}
  }
  var SFX = {
    move: function () { burst(310, 0.07, "triangle", 0.2); noise(0.04, 0.07); },
    hit: function () { burst(150, 0.18, "sawtooth", 0.18); noise(0.1, 0.14); },
    off: function () { burst(520, 0.09, "triangle", 0.16); burst(700, 0.09, "triangle", 0.12, 0.07); },
    roll: function () { for (var i = 0; i < 7; i++) noise(0.05, 0.1, i * 0.07); burst(220, 0.05, "square", 0.05, 0.4); },
    tick: function () { burst(660, 0.04, "sine", 0.1); },
    bad: function () { burst(180, 0.12, "square", 0.08); },
    win: function () { [523, 659, 784, 1047].forEach(function (f, i) { burst(f, 0.22, "triangle", 0.16, i * 0.11); }); },
    lose: function () { [392, 330, 262].forEach(function (f, i) { burst(f, 0.28, "triangle", 0.14, i * 0.16); }); }
  };
  function sfx(name) { if (prefs.sound && SFX[name]) { try { SFX[name](); } catch (e) {} } }
  function haptic(kind) {
    try { var h = window.Telegram && Telegram.WebApp && Telegram.WebApp.HapticFeedback; if (h) { if (kind === "ok") h.notificationOccurred("success"); else if (kind === "bad") h.notificationOccurred("error"); else h.impactOccurred("light"); } } catch (e) {}
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, prefs.fast ? ms * 0.45 : ms); }); }
  function fa(n) { return faNum(n); }

  /* ---------- game state ---------- */
  var G = null;           // current game or null
  var UI = { selected: null, dests: [], busy: false, moving: false, lastTap: null, hint: null, drag: null };
  var CFG = { bet: 25, level: "normal", cube: true, mode: "local", ocube: false };
  try { CFG.ocube = localStorage.getItem("bg_ocube") === "1"; } catch (e) {}
  try { var sm = localStorage.getItem("bg_mode"); if (sm === "online" || sm === "friend") CFG.mode = sm; } catch (e) {}
  var ONL = { match: null, queued: false, queueStake: 0, lobby: [], queue: [], running: false, deadline: 0, forceSync: false, room: null, pendingCode: null };
  // Invite link: https://t.me/<bot>?startapp=nd_ABC123 reaches us as start_param.
  (function () {
    try {
      var tg = window.Telegram && window.Telegram.WebApp, p = (tg && tg.initDataUnsafe && tg.initDataUnsafe.start_param) || "";
      if (!p) {
        var q = new URLSearchParams(location.search); p = q.get("tgWebAppStartParam") || q.get("startapp") || "";
        if (!p && location.hash) { var hm = /tgWebAppStartParam=([^&]+)/.exec(location.hash); if (hm) p = decodeURIComponent(hm[1]); }
      }
      var mm = /^nd_([A-Za-z0-9]{6})$/.exec(p);
      if (mm) ONL.pendingCode = mm[1].toUpperCase();
    } catch (e) {}
  })();
  var SESS = { w: 0, l: 0 };
  var LEVEL_FA = { easy: "آسان", normal: "متوسط", pro: "حرفه‌ای" };
  var ckEls = {};         // id -> element
  var triEls = [], zoneEls = {}, cubeEl = null, diceEls = { w: null, b: null }, ghostEls = [];
  var boardEl = null;

  function newStacks() {
    var st = { pts: [], bar: { w: [], b: [] }, off: { w: [], b: [] } }, i, c, id = { w: 0, b: 0 };
    for (i = 0; i < 24; i++) st.pts.push([]);
    var s = E.newState();
    for (i = 0; i < 24; i++) {
      c = s.pts[i] > 0 ? "w" : "b";
      for (var k = 0; k < Math.abs(s.pts[i]); k++) st.pts[i].push(c + (id[c]++));
    }
    return st;
  }
  function copyStacks(st) {
    return { pts: st.pts.map(function (a) { return a.slice(); }),
      bar: { w: st.bar.w.slice(), b: st.bar.b.slice() }, off: { w: st.off.w.slice(), b: st.off.b.slice() } };
  }
  function colorOf(id) { return id.charAt(0); }

  /* ---------- board construction ---------- */
  function svgEl(tag, attrs) {
    var e = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }
  function buildBoard() {
    boardEl = $q("bgBoard");
    boardEl.innerHTML = "";
    boardEl.classList.toggle("nonum", !prefs.numbers);
    var svg = svgEl("svg", { "class": "bg-svg", viewBox: "0 0 " + W + " " + H, preserveAspectRatio: "none", "aria-hidden": "true" });
    var defs = svgEl("defs", {});
    defs.innerHTML =
      '<linearGradient id="bgWood" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#6b4626"/><stop offset="1" stop-color="#3b2412"/></linearGradient>' +
      '<radialGradient id="bgFelt" cx="50%" cy="50%" r="75%"><stop offset="0" stop-color="#14503b"/><stop offset="1" stop-color="#0a2a1f"/></radialGradient>' +
      '<linearGradient id="bgTraySh" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#241609"/><stop offset="1" stop-color="#3a2412"/></linearGradient>';
    svg.appendChild(defs);
    svg.appendChild(svgEl("rect", { x: 0, y: 0, width: W, height: H, rx: 26, fill: "url(#bgWood)" }));
    svg.appendChild(svgEl("rect", { x: F, y: F, width: BAR_X - F, height: H - 2 * F, fill: "url(#bgFelt)" }));
    svg.appendChild(svgEl("rect", { x: RIGHT_X, y: F, width: 6 * PW, height: H - 2 * F, fill: "url(#bgFelt)" }));
    svg.appendChild(svgEl("rect", { x: BAR_X, y: 0, width: BW, height: H, fill: "url(#bgWood)" }));
    svg.appendChild(svgEl("rect", { x: BAR_X + 3, y: F, width: BW - 6, height: H - 2 * F, fill: "rgba(0,0,0,.28)", rx: 4 }));
    svg.appendChild(svgEl("rect", { x: TRAY_X, y: F, width: TW, height: H - 2 * F, rx: 6, fill: "url(#bgTraySh)" }));
    svg.appendChild(svgEl("line", { x1: TRAY_X, y1: MID_Y, x2: TRAY_X + TW, y2: MID_Y, stroke: "rgba(255,255,255,.1)", "stroke-width": 2 }));
    for (var idx = 0; idx < 24; idx++) {
      var x0 = colX(idx), cx = x0 + PW / 2, top = isTop(idx);
      var y0 = top ? F : H - F, y1 = top ? F + TH : H - F - TH;
      var dark = (top ? idx - 12 : 11 - idx) % 2 === 0;
      svg.appendChild(svgEl("path", { d: "M" + (x0 + 3) + " " + y0 + "L" + (x0 + PW - 3) + " " + y0 + "L" + cx + " " + y1 + "Z",
        fill: dark ? "#7a2231" : "#dcc590", stroke: "rgba(0,0,0,.35)", "stroke-width": 1.2 }));
      var t = svgEl("text", { "class": "bg-num", x: cx, y: top ? 16 : H - 6 });
      t.textContent = String(idx + 1);
      svg.appendChild(t);
    }
    boardEl.appendChild(svg);

    var layer = document.createElement("div"); layer.className = "bg-layer"; boardEl.appendChild(layer);
    triEls = [];
    for (idx = 0; idx < 24; idx++) {
      var tri = document.createElement("div"); tri.className = "bg-tri " + (isTop(idx) ? "top" : "bot");
      place(tri, colX(idx) + 3, isTop(idx) ? F : H - F - TH, PW - 6, TH);
      layer.appendChild(tri); triEls.push(tri);
    }
    zoneEls = {};
    [["bar", BAR_X + 3, MID_Y + 6, BW - 6, TH - 10], ["off", TRAY_X, MID_Y + 4, TW, MID_Y - F - 4]].forEach(function (z) {
      var d = document.createElement("div"); d.className = "bg-zone"; place(d, z[1], z[2], z[3], z[4]);
      layer.appendChild(d); zoneEls[z[0]] = d;
    });
    ["w", "b"].forEach(function (c) {
      var wrap = document.createElement("div"); wrap.className = "bg-dice";
      var dw = 104;
      place(wrap, c === "w" ? RIGHT_X + 3 * PW - dw : F + 3 * PW - dw, MID_Y - 40, dw * 2, 80);
      wrap.style.display = "none";
      layer.appendChild(wrap); diceEls[c] = wrap;
    });
    cubeEl = document.createElement("div"); cubeEl.className = "bg-cube hidden"; layer.appendChild(cubeEl);
    place(cubeEl, TRAY_X + 4, MID_Y - 23, TW - 8, 46);
    ckEls = {};
    ["w", "b"].forEach(function (c) {
      for (var i = 0; i < 15; i++) {
        var el = document.createElement("div"); el.className = "bg-ck " + c;
        el.setAttribute("data-id", c + i);
        layer.appendChild(el); ckEls[c + i] = el;
      }
    });
    attachInput();
  }

  /* ---------- layout (positions of every checker) ---------- */
  function spacing(n) { return n <= 1 ? 0 : Math.min(CD, (TH - CD - 8) / (n - 1)); }
  function layout(stacks, animate) {
    var id, el, i, n, sp;
    function put(id, x, y, w, h, off) {
      var e = ckEls[id]; if (!e) return;
      e.classList.toggle("noanim", !animate);
      e.classList.toggle("is-off", !!off);
      place(e, x, y, w, h);
    }
    for (i = 0; i < 24; i++) {
      var stack = stacks.pts[i]; n = stack.length; sp = spacing(n);
      var cx = colX(i) + PW / 2;
      stack.forEach(function (cid, k) {
        var y = isTop(i) ? F + 4 + k * sp : H - F - 4 - CD - k * sp;
        put(cid, cx - CD / 2, y, CD, CD);
        var e = ckEls[cid]; var lab = e.querySelector(".cnt");
        if (k === n - 1 && n > 5) {
          if (!lab) { lab = document.createElement("span"); lab.className = "cnt"; e.appendChild(lab); }
          lab.textContent = String(n);
        } else if (lab) lab.remove();
        e.style.zIndex = String(2 + k);
      });
    }
    ["w", "b"].forEach(function (c) {
      var bs = stacks.bar[c]; n = bs.length;
      var bsp = n <= 1 ? 0 : Math.min(CD + 2, (TH - CD - 24) / (n - 1));
      bs.forEach(function (cid, k) {
        var y = c === "w" ? MID_Y + 12 + k * bsp : MID_Y - 12 - CD - k * bsp;
        put(cid, BAR_X + (BW - CD) / 2, y, CD, CD);
        var e = ckEls[cid]; var lab = e.querySelector(".cnt"); if (lab) lab.remove();
        e.style.zIndex = String(2 + k);
      });
      var os = stacks.off[c];
      os.forEach(function (cid, k) {
        var h = 15, y = c === "w" ? H - F - 6 - h - k * (h + 2) : F + 6 + k * (h + 2);
        put(cid, TRAY_X + 5, y, TW - 10, h, true);
        var e = ckEls[cid]; var lab = e.querySelector(".cnt"); if (lab) lab.remove();
        e.style.zIndex = String(2 + k);
      });
    });
    layoutCube();
  }
  function layoutCube() {
    if (!G || !G.cubeOn) { cubeEl.classList.add("hidden"); return; }
    cubeEl.classList.remove("hidden");
    var y = MID_Y - 23;
    if (G.cube.owner === "w") y = MID_Y + 46; else if (G.cube.owner === "b") y = MID_Y - 46 - 46;
    cubeEl.style.top = pct(y, H);
    cubeEl.textContent = fa(G.cube.owner || G.cube.value > 1 ? G.cube.value : 64);
    cubeEl.title = "مکعب دوبل: " + fa(G.cube.value);
  }

  /* ---------- dice ---------- */
  function dieEl(v, cls) {
    var d = document.createElement("div"); d.className = "bg-die " + (cls || "");
    for (var i = 0; i < 9; i++) { var p = document.createElement("i"); if (PIPS[v] && PIPS[v].indexOf(i) >= 0) p.className = "on"; d.appendChild(p); }
    return d;
  }
  function showDice(c, values, used, cls) {
    var wrap = diceEls[c], other = diceEls[E.opp(c)];
    other.style.display = "none";
    wrap.innerHTML = ""; wrap.style.display = "flex";
    if (!values || !values.length) { wrap.style.display = "none"; return; }
    var box = document.createElement("div"); box.className = "bg-dwrap";
    var dbl = values.length === 4;
    var shown = dbl ? [values[0], values[1]] : values;
    shown.forEach(function (v, i) {
      var d = dieEl(v, c === "b" ? "b" : ""); d.setAttribute("data-i", i);
      var isUsed = used ? (dbl ? (used >= 4 ? true : false) : used[i]) : false;
      if (isUsed) d.classList.add("used");
      if (cls) d.classList.add(cls);
      box.appendChild(d);
    });
    if (dbl) {
      var left = 4 - (typeof used === "number" ? used : 0);
      if (left > 0 && left < 4) { var x = document.createElement("span"); x.className = "x"; x.textContent = "×" + fa(left); box.appendChild(x); }
      else if (left === 4 || left === 0) { var x2 = document.createElement("span"); x2.className = "x"; x2.textContent = left === 4 ? "جفت ×۴" : "×۰"; box.appendChild(x2); }
    }
    wrap.appendChild(box);
  }
  function usedFlags() {
    if (!G || !G.diceVals) return null;
    if (G.diceVals.length === 4) return 4 - G.remaining.length;
    var rem = G.remaining.slice(), flags = [];
    G.diceVals.forEach(function (v) { var i = rem.indexOf(v); if (i >= 0) { rem.splice(i, 1); flags.push(false); } else flags.push(true); });
    return flags;
  }
  async function rollAnim(c, finalVals, vals1) {
    sfx("roll");
    var n = finalVals.length, rounds = 7, r, tmp;
    for (r = 0; r < rounds; r++) {
      tmp = []; for (var i = 0; i < n; i++) tmp.push(1 + Math.floor(Math.random() * 6));
      showDice(c, tmp, null, "rolling");
      await sleep(85);
    }
    showDice(c, finalVals, null, null);
    haptic("light");
  }

  /* ---------- info / banner / status ---------- */
  function setStatus(html) { $q("bgStatus").innerHTML = "<div>" + html + "</div>"; }
  var BN = { txt: "", kind: "" };
  function setBanner(txt, kind) { BN.txt = txt; BN.kind = kind || ""; paintBanner(); }
  function paintBanner() {
    var b = $q("bgBanner"), low = false;
    b.textContent = BN.txt;
    if (G && G.online && !G.over && ONL.deadline) {
      var sec = Math.max(0, Math.ceil((ONL.deadline - Date.now()) / 1000));
      var sp = document.createElement("span"); sp.className = "clk"; sp.textContent = "⏱ " + fa(sec); b.appendChild(sp);
      low = sec <= 10;
    }
    b.className = "bg-banner" + (BN.kind ? " " + BN.kind : "") + (low ? " low" : "");
  }
  function renderInfo() {
    var s = G ? G.state : E.newState();
    $q("bgPipW").textContent = fa(E.pips(s, "w")); $q("bgPipB").textContent = fa(E.pips(s, "b"));
    $q("bgOffW").textContent = fa(s.off.w); $q("bgOffB").textContent = fa(s.off.b);
    $q("bgMeStrip").classList.toggle("turn", !!G && G.turn === "w" && !G.over);
    $q("bgOppStrip").classList.toggle("turn", !!G && G.turn === "b" && !G.over);
    if (G && G.online) { $q("bgOppName").textContent = G.online.oppName; $q("bgOppSub").textContent = "حریف واقعی — مهره‌های مشکی"; $q("bgOppAv").textContent = G.online.oppName.trim().charAt(0) || "؟"; }
    else if (!G && CFG.mode !== "local") { $q("bgOppName").textContent = "حریف واقعی"; $q("bgOppSub").textContent = "مهره‌های مشکی"; $q("bgOppAv").textContent = "؟"; }
    else { $q("bgOppName").textContent = "حریف کامپیوتری · " + LEVEL_FA[(G ? G.level : CFG.level)]; $q("bgOppSub").textContent = "مهره‌های مشکی"; $q("bgOppAv").textContent = "PC"; }
  }
  function logMove(who, dice, moves) {
    var txt = moves.length ? moves.map(function (m) { return (m.from === "bar" ? "بار" : fa(m.from + 1)) + "←" + (m.to === "off" ? "بیرون" : fa(m.to + 1)); }).join("، ") : "حرکتی نداشت";
    var li = document.createElement("li");
    li.innerHTML = "<b>" + who + "</b> (" + dice.map(fa).join("-") + "): " + txt;
    var ol = $q("bgLog"); ol.insertBefore(li, ol.firstChild);
    while (ol.children.length > 40) ol.removeChild(ol.lastChild);
  }
  function moveText(m) { return (m.from === "bar" ? "بار" : fa(m.from + 1)) + " ← " + (m.to === "off" ? "بیرون" : fa(m.to + 1)); }

  /* ---------- highlight / selection ---------- */
  function clearMarks() {
    triEls.forEach(function (t) { t.className = "bg-tri " + (t.classList.contains("top") ? "top" : "bot"); });
    zoneEls.bar.className = "bg-zone"; zoneEls.off.className = "bg-zone";
    Object.keys(ckEls).forEach(function (k) { ckEls[k].classList.remove("movable", "sel", "hintck"); });
    ghostEls.forEach(function (g) { g.remove(); }); ghostEls = [];
  }
  function topOf(src) {
    var st = src === "bar" ? G.stacks.bar.w : G.stacks.pts[src];
    return st.length ? st[st.length - 1] : null;
  }
  function legalNow() { return G && G.turn === "w" && G.remaining.length ? E.legalNext(G.state, "w", G.remaining) : []; }
  function sources(legal) { var seen = {}, out = []; legal.forEach(function (m) { var k = String(m.from); if (!seen[k]) { seen[k] = 1; out.push(m.from); } }); return out; }
  function renderMarks() {
    clearMarks();
    if (!G || G.over) return;
    if (UI.hint) {
      var hm = UI.hint;
      var hid = topOf(hm.from); if (hid) ckEls[hid].classList.add("hintck");
      if (hm.to === "off") zoneEls.off.classList.add("dest"); else triEls[hm.to].classList.add("hint");
    }
    if (!(G.turn === "w" && G.phase === "moving" && !UI.busy)) { renderControls(); return; }
    var legal = legalNow(), srcs = sources(legal);
    srcs.forEach(function (s) { var id = topOf(s); if (id) ckEls[id].classList.add("movable"); });
    if (UI.selected !== null && srcs.indexOf(UI.selected) >= 0) {
      var sid = topOf(UI.selected); if (sid) { ckEls[sid].classList.remove("movable"); ckEls[sid].classList.add("sel"); }
      if (UI.selected !== "bar") triEls[UI.selected].classList.add("src");
      UI.dests.forEach(function (d) {
        if (d.to === "off") zoneEls.off.classList.add("dest");
        else { triEls[d.to].classList.add("dest"); if (d.moves.length > 1) triEls[d.to].classList.add("combo"); }
      });
    }
    if (G.lastTo) G.lastTo.forEach(function (i) { if (typeof i === "number" && triEls[i] && !triEls[i].classList.contains("dest")) triEls[i].classList.add("last"); });
    renderControls();
  }
  function select(src) {
    UI.hint = null;
    if (src === null || src === undefined) { UI.selected = null; UI.dests = []; renderMarks(); return; }
    UI.selected = src;
    UI.dests = E.paths(G.state, "w", G.remaining, src);
    renderMarks();
  }

  /* ---------- controls ---------- */
  function renderControls() {
    var c1 = $q("bgControls"), c2 = $q("bgActions");
    if (!G || G.over) { c1.hidden = true; c2.hidden = true; return; }
    c1.hidden = false;
    var myTurn = G.turn === "w" && !UI.busy;
    var moving = G.phase === "moving" || G.phase === "confirm";
    $q("bgUndoBtn").disabled = G.online || !(myTurn && moving && G.history.length > 0);
    $q("bgHintBtn").disabled = !(myTurn && G.phase === "moving" && G.remaining.length > 0);
    $q("bgResignBtn").disabled = UI.busy && G.turn !== "w" ? false : false;
    var main = $q("bgMainBtn"), dbl = $q("bgDoubleBtn");
    c2.hidden = true; dbl.hidden = true;
    if (G.turn === "w" && !UI.busy) {
      if (G.phase === "roll") {
        c2.hidden = false; main.textContent = "🎲 پرتاب تاس"; main.disabled = false; main.className = "bg-btn pri grow pulse";
        var canDouble = G.online ? !!G.online.canDouble : G.cubeOn && !G.first && G.cube.value < 8 && (G.cube.owner === null || G.cube.owner === "w") && balance >= G.bet * G.cube.value;
        dbl.hidden = !canDouble; dbl.textContent = "دوبل ×" + fa(G.cube.value * 2);
      } else if (G.phase === "confirm") {
        c2.hidden = false; main.textContent = "✓ تأیید نوبت"; main.disabled = false; main.className = "bg-btn pri grow pulse";
      }
    }
  }

  /* ---------- moving checkers (animated) ---------- */
  function applyMoveUI(c, m) {
    var st = G.stacks, id, hitId = null;
    if (m.from === "bar") id = st.bar[c].pop(); else id = st.pts[m.from].pop();
    var res = E.apply(G.state, c, m);
    if (m.to === "off") st.off[c].push(id);
    else {
      if (res.hit) { hitId = st.pts[m.to].pop(); st.bar[E.opp(c)].push(hitId); }
      st.pts[m.to].push(id);
    }
    return { id: id, hit: res.hit, hitId: hitId };
  }
  async function playMove(c, m, opts) {
    opts = opts || {};
    var d = G.remaining.indexOf(m.die);
    var r = applyMoveUI(c, m);
    if (d >= 0) G.remaining.splice(d, 1);
    var el = ckEls[r.id]; el.classList.add("fly"); el.classList.remove("noanim");
    if (opts.fast) el.classList.add("fast");
    layout(G.stacks, true);
    sfx(m.to === "off" ? "off" : (r.hit ? "hit" : "move")); haptic(r.hit ? "bad" : "light");
    if (r.hit && r.hitId) { ckEls[r.hitId].classList.add("hitflash"); setTimeout(function () { ckEls[r.hitId] && ckEls[r.hitId].classList.remove("hitflash"); }, 600); }
    G.lastTo = [typeof m.from === "number" ? m.from : null, m.to === "off" ? null : m.to];
    await sleep(opts.fast ? 190 : 380);
    el.classList.remove("fly", "fast");
    renderInfo(); showDice(c, G.diceVals, usedFlags());
    return r;
  }

  /* ---------- input (pointer: tap, double-tap, drag) ---------- */
  function boardPos(e) {
    var r = boardEl.getBoundingClientRect();
    return { u: (e.clientX - r.left) / r.width * W, v: (e.clientY - r.top) / r.height * H };
  }
  function hitTest(u, v) {
    if (u >= TRAY_X - 4) return { type: "off" };
    if (u >= BAR_X && u <= BAR_X + BW) return { type: "bar" };
    var half = u < BAR_X ? 0 : 1, x0 = half ? RIGHT_X : F;
    var col = Math.max(0, Math.min(5, Math.floor((u - x0) / PW)));
    var top = v < MID_Y, idx;
    if (!top) idx = half ? 5 - col : 11 - col; else idx = half ? 18 + col : 12 + col;
    return { type: "pt", idx: idx };
  }
  function attachInput() {
    boardEl.addEventListener("pointerdown", onDown);
    boardEl.addEventListener("pointermove", onMove);
    boardEl.addEventListener("pointerup", onUp);
    boardEl.addEventListener("pointercancel", onCancel);
  }
  function inputOpen() { return G && !G.over && G.turn === "w" && G.phase === "moving" && !UI.busy && G.remaining.length; }
  function srcOf(t) { return t.type === "bar" ? "bar" : (t.type === "pt" ? t.idx : null); }
  function onDown(e) {
    if (!inputOpen()) return;
    var p = boardPos(e), t = hitTest(p.u, p.v);
    UI.drag = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false, startT: t, ck: null };
    var s = srcOf(t);
    if (s !== null && sources(legalNow()).indexOf(s) >= 0) UI.drag.canDrag = s;
    try { boardEl.setPointerCapture(e.pointerId); } catch (er) {}
  }
  function onMove(e) {
    var d = UI.drag; if (!d || d.id !== e.pointerId) return;
    var dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) > 9 && d.canDrag !== undefined) {
      d.moved = true;
      if (UI.selected !== d.canDrag) select(d.canDrag);
      var id = topOf(d.canDrag); d.ck = id ? ckEls[id] : null;
      if (d.ck) { d.ck.classList.add("drag"); var r = d.ck.getBoundingClientRect(); d.baseX = r.left + r.width / 2; d.baseY = r.top + r.height / 2; }
    }
    if (d.moved && d.ck) d.ck.style.transform = "translate(" + (e.clientX - d.baseX) + "px," + (e.clientY - d.baseY) + "px) scale(1.15)";
  }
  function endDrag() {
    var d = UI.drag; if (d && d.ck) { d.ck.classList.remove("drag"); d.ck.style.transform = ""; }
    UI.drag = null;
  }
  function onCancel() { endDrag(); }
  function onUp(e) {
    var d = UI.drag; if (!d || d.id !== e.pointerId) return;
    var p = boardPos(e), t = hitTest(p.u, p.v), moved = d.moved;
    endDrag();
    if (!inputOpen()) return;
    if (moved) { tryTarget(t); return; }
    onTap(t);
  }
  function destFor(t) {
    var key = t.type === "off" ? "off" : (t.type === "pt" ? t.idx : null);
    if (key === null) return null;
    for (var i = 0; i < UI.dests.length; i++) if (UI.dests[i].to === key) return UI.dests[i];
    return null;
  }
  function tryTarget(t) {
    if (UI.selected === null) return false;
    var d = destFor(t);
    if (d) { doPath(d); return true; }
    return false;
  }
  function onTap(t) {
    var s = srcOf(t), now = Date.now();
    var srcs = sources(legalNow());
    if (UI.selected !== null && tryTarget(t)) return;
    if (s !== null && srcs.indexOf(s) >= 0) {
      var quick = UI.lastTap && UI.lastTap.s === s && now - UI.lastTap.t < 420;
      UI.lastTap = { s: s, t: now };
      if (quick) { quickMove(s); return; }
      select(UI.selected === s ? null : s);
      sfx("tick");
      return;
    }
    if (UI.selected !== null) { select(null); }
    else if (s !== null && t.type === "pt") {
      sfx("bad");
      var why = G.state.bar.w > 0 ? "اول باید مهرهٔ روی بار را وارد بازی کنی." : "از این خانه حرکت قانونی‌ای نداری.";
      setStatus("⚠️ " + why);
    }
  }
  function quickMove(src) {
    var one = E.paths(G.state, "w", G.remaining, src).filter(function (d) { return d.moves.length === 1; });
    if (!one.length) return;
    one.sort(function (a, b) { return b.moves[0].die - a.moves[0].die; });
    doPath(one[0]);
  }

  /* ---------- player turn flow ---------- */
  function snapshot() {
    return { state: E.clone(G.state), stacks: copyStacks(G.stacks), remaining: G.remaining.slice(), moved: G.movedThisTurn, lastTo: G.lastTo };
  }
  async function doPath(d) {
    if (UI.busy) return;
    UI.busy = true; UI.moving = true; UI.hint = null;
    try {
      UI.selected = null; UI.dests = []; renderMarks();
      for (var i = 0; i < d.moves.length; i++) {
        G.history.push(snapshot());
        if (G.online) onlineSendMove(d.moves[i]);
        await playMove("w", d.moves[i], { fast: d.moves.length > 1 });
        G.movedThisTurn++; G.myMoves++;
        if (checkWin()) return;
      }
    } catch (err) { console.error("bg doPath", err); }
    UI.busy = false; UI.moving = false;
    afterMove();
  }
  function afterMove() {
    if (!G || G.over) return;
    var legal = legalNow();
    if (!G.remaining.length || !legal.length) { turnComplete(); return; }
    if (prefs.autoForced && legal.length === 1) { autoPlay(legal[0]); return; }
    G.phase = "moving";
    var srcs = sources(legal);
    renderInfo(); setStatus(statusHint(srcs.length));
    if (srcs.length === 1) { select(srcs[0]); } else { select(null); }
  }
  function statusHint() {
    var rem = G.remaining.map(fa).join(" و ");
    return "تاس‌های باقی‌مانده: <b>" + rem + "</b> — مهرهٔ درخشان را بزن (یا بکش) و بعد مقصد سبز را.";
  }
  async function autoPlay(m) {
    if (UI.busy) return; UI.busy = true; UI.moving = true; renderMarks();
    try {
      setStatus("حرکت اجباری: <b>" + moveText(m) + "</b>");
      await sleep(G.online ? 380 : 520);
      G.history.push(snapshot());
      if (G.online) onlineSendMove(m);
      await playMove("w", m, {});
      G.movedThisTurn++; G.myMoves++;
      if (checkWin()) return;
    } catch (err) { console.error("bg auto", err); }
    UI.busy = false; UI.moving = false;
    afterMove();
  }
  function turnComplete() {
    if (G.online) { select(null); G.phase = "wait"; renderControls(); setStatus("نوبتت تمام شد؛ منتظر حریف…"); return; }
    if (G.movedThisTurn === 0) {
      var tx = "هیچ حرکت قانونی‌ای نداری؛ نوبت رد می‌شود.";
      setStatus("😕 " + tx); sfx("bad");
      UI.busy = true; renderControls(); renderMarks();
      logMove("تو", G.diceVals || [], []);
      setTimeout(function () { UI.busy = false; endPlayerTurn(); }, 1500);
      return;
    }
    if (prefs.autoEnd) { UI.busy = true; renderControls(); setTimeout(function () { UI.busy = false; endPlayerTurn(); }, 450); return; }
    G.phase = "confirm"; select(null);
    setStatus("همهٔ تاس‌ها را بازی کردی. «تأیید نوبت» را بزن؛ یا با «برگشت» حرکت را عوض کن.");
    renderControls();
  }
  function endPlayerTurn() {
    if (!G || G.over) return;
    var moves = G.history.slice(-G.movedThisTurn);
    G.history = []; G.movedThisTurn = 0; UI.selected = null; UI.dests = [];
    aiTurn();
  }
  function undo() {
    if (!G || G.online || UI.busy || !G.history.length || G.turn !== "w") return;
    var snap = G.history.pop();
    G.state = snap.state; G.stacks = snap.stacks; G.remaining = snap.remaining; G.movedThisTurn = snap.moved; G.lastTo = snap.lastTo;
    G.myMoves = Math.max(0, G.myMoves - 1);
    G.phase = "moving"; UI.selected = null; UI.dests = []; UI.hint = null;
    layout(G.stacks, true); renderInfo(); showDice("w", G.diceVals, usedFlags()); sfx("tick");
    renderMarks(); setStatus(statusHint());
    var srcs = sources(legalNow()); if (srcs.length === 1) select(srcs[0]);
  }
  function showHint() {
    if (!inputOpen()) return;
    var m = E.hint(G.state, "w", G.remaining);
    if (!m) return;
    UI.hint = m; UI.selected = null; UI.dests = []; G.hints++;
    renderMarks();
    setStatus("💡 پیشنهاد: <b>" + moveText(m) + "</b> (تاس " + fa(m.die) + ")");
  }

  /* ---------- rolling ---------- */
  async function playerRoll() {
    if (!G || UI.busy || G.turn !== "w" || G.phase !== "roll") return;
    if (G.online) {                                  // the server owns the dice
      if (!nSend({ type: "nardi_roll" })) return;
      UI.busy = true; renderControls(); clearMarks(); setStatus("در حال پرتاب تاس…");
      return;
    }
    UI.busy = true; renderControls(); clearMarks();
    try {
      var a = E.rollDie(), b = E.rollDie();
      await rollAnim("w", [a, b]);
      G.diceVals = E.diceFor(a, b); G.remaining = G.diceVals.slice();
      showDice("w", G.diceVals, usedFlags());
      G.phase = "moving"; G.history = []; G.movedThisTurn = 0; G.lastTo = null;
    } catch (err) { console.error("bg roll", err); }
    UI.busy = false;
    setStatus("تاس تو: <b>" + G.diceVals.map(fa).join(" و ") + "</b>" + (a === b ? " — جفت! چهار حرکت داری." : ""));
    afterMove();
  }

  /* ---------- computer turn ---------- */
  function aiWantsDouble() {
    if (!G.cubeOn || G.first || G.cube.value >= 8) return false;
    if (G.cube.owner !== null && G.cube.owner !== "b") return false;
    if (balance < G.bet * G.cube.value) return false;           // the player could not cover the double
    var p = E.winChance(G.state, "b"), L = E.LEVELS[G.level];
    return p >= L.doubleAt && p < 0.93 && Math.random() < 0.7;
  }
  function aiTakes(forColor) {
    var p = E.winChance(G.state, "b"), L = E.LEVELS[G.level];
    return p >= L.take;
  }
  async function aiTurn(preset) {
    if (!G || G.over) return;
    G.turn = "b"; G.phase = "ai"; UI.busy = true; UI.selected = null; UI.dests = []; UI.hint = null;
    clearMarks(); renderInfo(); renderControls();
    setBanner("نوبت حریف", "opp");
    try {
      await sleep(500);
      if (!preset && aiWantsDouble()) {
        setStatus("حریف می‌خواهد دوبل کند.");
        var take = await askDouble();
        if (!take) { endGame("w", 1, "drop"); return; }
        if (balance < G.bet * G.cube.value) { endGame("b", 1, "drop"); return; }
        changeBalance(-G.bet * G.cube.value, "دوبل تخته نرد");
        G.escrow += G.bet * G.cube.value; G.cube.value *= 2; G.cube.owner = "w"; layoutCube();
        setStatus("قبول کردی؛ مکعب ×" + fa(G.cube.value) + " شد و مال توست.");
        await sleep(700);
      }
      var a, b;
      if (preset) { a = preset[0]; b = preset[1]; showDice("b", [a, b], null); await sleep(400); }
      else { a = E.rollDie(); b = E.rollDie(); await rollAnim("b", [a, b]); }
      G.diceVals = E.diceFor(a, b); G.remaining = G.diceVals.slice();
      showDice("b", G.diceVals, usedFlags());
      setStatus("حریف تاس ریخت: <b>" + G.diceVals.map(fa).join(" و ") + "</b>");
      await sleep(550);
      var seq = E.chooseTurn(G.state, "b", G.diceVals, G.level);
      if (!seq.length) {
        setStatus("😌 حریف حرکت قانونی‌ای ندارد و نوبتش رد می‌شود.");
        logMove("حریف", G.diceVals, []);
        await sleep(1300);
      } else {
        var shown = [];
        for (var i = 0; i < seq.length; i++) {
          await playMove("b", seq[i], {});
          shown.push(seq[i]);
          if (checkWin()) return;
          await sleep(180);
        }
        logMove("حریف", G.diceVals, seq);
        setStatus("حریف بازی کرد: <b>" + seq.map(moveText).join("، ") + "</b>");
        await sleep(450);
      }
    } catch (err) { console.error("bg ai", err); }
    if (!G || G.over) return;
    UI.busy = false;
    startPlayerTurn();
  }
  function askDouble() {
    return new Promise(function (resolve) {
      var next = G.cube.value * 2, cost = G.bet * G.cube.value, can = balance >= cost;
      openModal({
        title: "حریف دوبل کرد!",
        html: "<p>شرط بازی از <b>" + fmtUsd(G.bet * G.cube.value) + "</b> به <b>" + fmtUsd(G.bet * next) + "</b> می‌رسد (×" + fa(next) + ").</p>" +
          "<p>اگر قبول کنی، " + fmtUsd(cost) + " دیگر از موجودی‌ات کنار گذاشته می‌شود و مکعب مال تو می‌شود (فقط تو می‌توانی دوباره دوبل کنی).</p>" +
          "<p>اگر نپذیری، همین حالا " + fmtUsd(G.bet * G.cube.value) + " می‌بازی." + (can ? "" : " <b>موجودی کافی برای قبول کردن نداری.</b>") + "</p>",
        buttons: [
          { label: "قبول می‌کنم (×" + fa(next) + ")", cls: "pri", disabled: !can, value: true },
          { label: "نمی‌پذیرم", cls: "danger", value: false }
        ], dismiss: false
      }).then(resolve);
    });
  }

  function startPlayerTurn() {
    if (!G || G.over) return;
    G.turn = "w"; G.phase = "roll"; G.history = []; G.movedThisTurn = 0; G.lastTo = G.lastTo;
    UI.busy = false; UI.selected = null; UI.dests = []; UI.hint = null;
    G.diceVals = null; G.remaining = [];
    diceEls.w.style.display = "none"; diceEls.b.style.display = "none";
    G.first = false;
    setBanner("نوبت توست", "you");
    renderInfo(); renderMarks();
    setStatus("نوبت توست. " + (G.cubeOn && G.cube.value < 8 && (G.cube.owner === null || G.cube.owner === "w") ? "می‌توانی قبل از پرتاب دوبل کنی، یا " : "") + "<b>تاس را بینداز</b>.");
  }

  /* ---------- player double ---------- */
  async function playerDouble() {
    if (!G || UI.busy || G.phase !== "roll") return;
    if (G.online) {
      var oex = G.bet * G.cube.value, ook = await openModal({
        title: "دوبل ×" + fa(G.cube.value * 2) + "؟",
        html: "<p>اگر حریف بپذیرد، هر دوی شما " + fmtUsd(oex) + " دیگر می‌گذارید (پات می‌شود " + fmtUsd(G.online.paid * 4) + ") و مکعب مال او می‌شود.</p><p>اگر نپذیرد، همین حالا پات فعلی (" + fmtUsd(G.online.paid * 2) + ") را می‌بری.</p>",
        buttons: [{ label: "دوبل", cls: "gold", value: true }, { label: "انصراف", cls: "", value: false }], dismiss: true });
      if (!ook || !G || G.over || G.phase !== "roll") return;
      if (nSend({ type: "nardi_double" })) { UI.busy = true; renderControls(); setStatus("دوبل را فرستادی؛ منتظر پاسخ حریف…"); }
      return;
    }
    var cost = G.bet * G.cube.value;
    if (balance < cost) { toast("موجودی برای دوبل کافی نیست"); return; }
    var ok = await openModal({
      title: "دوبل ×" + fa(G.cube.value * 2) + "؟",
      html: "<p>شرط از " + fmtUsd(G.bet * G.cube.value) + " به " + fmtUsd(G.bet * G.cube.value * 2) + " می‌رسد. " + fmtUsd(cost) + " دیگر از موجودی‌ات کنار گذاشته می‌شود.</p><p>اگر حریف نپذیرد، همین حالا " + fmtUsd(G.bet * G.cube.value) + " می‌بری. اگر بپذیرد، مکعب مال او می‌شود.</p>",
      buttons: [{ label: "دوبل", cls: "gold", value: true }, { label: "انصراف", cls: "", value: false }], dismiss: true
    });
    if (!ok) return;
    UI.busy = true; renderControls();
    setStatus("حریف دارد فکر می‌کند…");
    await sleep(900);
    if (aiTakes()) {
      changeBalance(-cost, "دوبل تخته نرد");
      G.escrow += cost; G.cube.value *= 2; G.cube.owner = "b"; layoutCube();
      setStatus("حریف پذیرفت؛ مکعب ×" + fa(G.cube.value) + " شد.");
      sfx("tick"); await sleep(600);
      UI.busy = false; renderControls();
    } else {
      setStatus("حریف دوبل را نپذیرفت.");
      UI.busy = false;
      endGame("w", 1, "drop");
    }
  }

  /* ---------- game end & money ---------- */
  function checkWin() {
    if (G && G.online) return false;                 // online: the server decides
    if (E.finished(G.state, "w")) { endGame("w", E.gameValue(G.state, "w"), "normal"); return true; }
    if (E.finished(G.state, "b")) { endGame("b", E.gameValue(G.state, "b"), "normal"); return true; }
    return false;
  }
  function endGame(winner, value, how) {
    if (!G || G.over) return;
    G.over = true; UI.busy = false; UI.selected = null; UI.dests = [];
    var points = value * G.cube.value, bet = G.bet, profit, label;
    var kindTxt = value === 3 ? "بک‌گمن (×۳)" : value === 2 ? "گمون (×۲)" : "";
    if (winner === "w") {
      profit = bet * points;
      changeBalance(G.escrow + profit, "برد تخته نرد" + (kindTxt ? " — " + kindTxt : ""));
      recordResult(true, profit); SESS.w++; sfx("win"); haptic("ok");
    } else {
      var extra = Math.max(0, bet * points - G.escrow), paid = Math.min(extra, balance);
      if (paid > 0) changeBalance(-paid, "باخت تخته نرد" + (kindTxt ? " — " + kindTxt : ""));
      else addLog("باخت تخته نرد", 0);
      profit = -(G.escrow + paid);
      recordResult(false, 0); SESS.l++; sfx("lose"); haptic("bad");
    }
    G.result = { winner: winner, value: value, points: points, profit: profit, how: how, kind: kindTxt };
    clearMarks(); renderInfo(); renderControls(); renderSetup();
    setBanner(winner === "w" ? "بردی!" : "باختی", winner === "w" ? "you" : "opp");
    setTimeout(function () { showResult(); }, how === "normal" ? 900 : 300);
  }
  function showResult() {
    var r = G.result, win = r.winner === "w";
    var why = r.how === "drop" ? (win ? "حریف دوبل را نپذیرفت." : "دوبل را نپذیرفتی.") :
      r.how === "resign" ? (win ? "" : "تسلیم شدی.") : (win ? "همهٔ مهره‌هایت را جمع کردی." : "حریف زودتر مهره‌هایش را جمع کرد.");
    var detail = "";
    if (r.kind) detail += "<p>" + (win ? "بردی با " : "باختی با ") + "<b>" + r.kind + "</b>.</p>";
    if (G.cube.value > 1) detail += "<p>مکعب دوبل: ×" + fa(G.cube.value) + " · امتیاز بازی: ×" + fa(r.points) + "</p>";
    detail += "<p style='color:var(--muted);font-size:12px'>حرکت‌های تو: " + fa(G.myMoves) + " · راهنما: " + fa(G.hints) + "</p>";
    var canAgain = balance >= G.bet;
    openModal({
      title: "",
      html: "<div class='bg-big " + (win ? "win" : "lose") + "'>" + (win ? "🏆 بردی!" : "باختی") + "</div>" +
        "<div class='bg-amount " + (r.profit >= 0 ? "pos" : "neg") + "'>" + (r.profit >= 0 ? "+" : "−") + fmtUsd(Math.abs(r.profit)) + "</div><p style='text-align:center'>" + why + "</p>" + detail,
      buttons: [{ label: canAgain ? "بازی دوباره" : "موجودی کافی نیست", cls: "pri", disabled: !canAgain, value: "again" }, { label: "تغییر شرط", cls: "", value: "setup" }], dismiss: true
    }).then(function (v) {
      if (v === "again") startGame(); else resetToSetup();
    });
  }
  function resetToSetup() {
    G = null; UI.busy = false; UI.hint = null; UI.selected = null; UI.dests = [];
    var stacks = newStacks(); previewState = E.newState();
    layout(stacks, false); clearMarks();
    diceEls.w.style.display = "none"; diceEls.b.style.display = "none";
    setBanner("شروع نشده"); renderInfo(); renderControls(); renderSetup();
    setStatus("شرط و سطح حریف را انتخاب کن و بازی را شروع کن.");
  }
  var previewState = E.newState();

  /* ---------- modal helper ---------- */
  var modalOpen = null;
  function openModal(o) {
    closeModal();
    return new Promise(function (resolve) {
      var m = document.createElement("div"); m.className = "bg-modal"; m.setAttribute("role", "dialog"); m.setAttribute("aria-modal", "true");
      var sheet = document.createElement("div"); sheet.className = "bg-sheet";
      var h = "";
      if (o.title) h += "<h3>" + o.title + "</h3>";
      h += o.html || "";
      sheet.innerHTML = h;
      var acts = document.createElement("div"); acts.className = "acts";
      (o.buttons || []).forEach(function (b) {
        var btn = document.createElement("button"); btn.type = "button"; btn.className = "bg-btn " + (b.cls || ""); btn.textContent = b.label;
        if (b.disabled) btn.disabled = true;
        btn.addEventListener("click", function () { closeModal(); resolve(b.value); });
        acts.appendChild(btn);
      });
      sheet.appendChild(acts); m.appendChild(sheet);
      if (o.dismiss) m.addEventListener("click", function (e) { if (e.target === m) { closeModal(); resolve(o.dismissValue); } });
      document.body.appendChild(m); modalOpen = m;
      var first = acts.querySelector("button:not(:disabled)"); if (first) first.focus();
    });
  }
  function closeModal() { if (modalOpen) { modalOpen.remove(); modalOpen = null; } }

  /* ---------- start / resign / leave ---------- */
  function renderSetup() {
    var active = !!G && !G.over, onl = CFG.mode === "online", fr = CFG.mode === "friend", loc = CFG.mode === "local";
    $q("bgSetup").hidden = active;
    $q("bgBal").textContent = fmtUsd(balance);
    [].forEach.call($q("bgMode").children, function (b) { b.classList.toggle("sel", b.getAttribute("data-mode") === CFG.mode); b.disabled = ONL.queued || !!ONL.room; });
    [].forEach.call(document.querySelectorAll("#view-nardi .bg-local"), function (e) { e.hidden = !loc; e.style.display = loc ? "" : "none"; });
    $q("bgOnlInfo").hidden = !onl;
    $q("bgFriend").hidden = !fr;
    [].forEach.call(document.querySelectorAll("#view-nardi .bg-pub"), function (e) { e.hidden = fr; });
    if (fr) renderRoom();
    renderInfo();
    $q("bgSub").textContent = fr ? "یک اتاق خصوصی بساز و لینک دعوتش را برای دوستت بفرست؛ یا اگر دوستت اتاق ساخته، کدش را وارد کن. شرط هر دو نفر هنگام شروع کم می‌شود و برنده کل پات را می‌برد." : onl ? "با یک بازیکن واقعی بازی کن. هر دو شرط را می‌گذارید و برنده کل پات را می‌برد. تو مهره‌های سفیدی و از خانهٔ ۲۴ به سمت ۱ می‌روی (حریف هم همین‌طور از دید خودش)." : "با تمام قوانین رسمی: ضربه‌زدن، بار، جمع‌کردن مهره‌ها، گمون و بک‌گمن و مکعب دوبل. تو مهره‌های سفیدی و از خانهٔ ۲۴ به سمت ۱ می‌روی.";
    var btn = $q("bgStartBtn");
    btn.disabled = balance < CFG.bet || (onl && ONL.queued);
    btn.textContent = balance < CFG.bet ? "موجودی کافی نیست" : (onl ? (ONL.queued ? "در حال جستجو…" : "پیدا کردن حریف") : "شروع بازی");
    if (onl) renderOnlineInfo();
    $q("bgSess").textContent = (SESS.w + SESS.l) ? "این نشست: " + fa(SESS.w) + " برد · " + fa(SESS.l) + " باخت" : "";
    $q("bgLogBox").hidden = !G;
    [].forEach.call($q("bgBets").children, function (b) { b.classList.toggle("sel", +b.getAttribute("data-bet") === CFG.bet); b.disabled = balance < +b.getAttribute("data-bet") && false; });
    [].forEach.call($q("bgLevels").children, function (b) { b.classList.toggle("sel", b.getAttribute("data-level") === CFG.level); });
    $q("bgCubeOn").checked = CFG.cube;
    $q("bgOnlCube").checked = CFG.ocube; $q("bgFrCube").checked = CFG.ocube;
    $q("bgOnlCube").disabled = ONL.queued; $q("bgFrCube").disabled = !!ONL.room;
  }
  function cubeRules() {
    return (CFG.ocube
      ? "برنده کل پات را می‌برد. دوبل فقط پیش از پرتاب تاس، از نوبت دوم به بعد: حریف می‌پذیرد (هر دو همان لحظه به‌اندازهٔ شرط فعلی دوباره کنار می‌گذارید و مکعب مال او می‌شود) یا نمی‌پذیرد و پات فعلی را می‌بازد. سقف ×۸. گمون و بک‌گمن پول اضافه ندارند، پس هیچ‌وقت بیشتر از چیزی که گذاشته‌ای نمی‌بازی. "
      : "برنده کل پات (دو برابر شرط) را می‌برد و مکعب دوبل ندارد. ") +
      "هر نوبت ساعت دارد: ۳۰ ثانیه پرتاب، ۶۰ ثانیه حرکت. اگر وقت تمام شود، بازی به‌جای تو حرکت می‌کند و سه بار پشت‌سرهم یعنی باخت.";
  }
  function renderRoom() {
    var r = ONL.room;
    $q("bgFrNew").hidden = !!r; $q("bgRoom").hidden = !r;
    if (!r) return;
    $q("bgRoomStake").textContent = fmtUsd(r.stake);
    $q("bgRoomCube").textContent = r.cube ? "· مکعب دوبل ×۸" : "";
    $q("bgRoomCode").textContent = r.code;
    $q("bgRoomShare").hidden = false;
    $q("bgRoomCopyLink").hidden = !r.inviteUrl;
    paintRoomClock();
  }
  function paintRoomClock() {
    var r = ONL.room; if (!r) return;
    var left = Math.max(0, Math.ceil((r.deadline - Date.now()) / 1000));
    $q("bgRoomTxt").textContent = "در انتظار دوستت… " + fa(Math.floor(left / 60)) + ":" + (left % 60 < 10 ? "۰" : "") + fa(left % 60);
  }
  function copyText(t) {
    function fb() { try { var ta = document.createElement("textarea"); ta.value = t; ta.style.cssText = "position:fixed;opacity:0;top:0;left:0"; document.body.appendChild(ta); ta.focus(); ta.select(); var ok = document.execCommand("copy"); ta.remove(); return ok; } catch (e) { return false; } }
    return new Promise(function (res) {
      try { if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(t).then(function () { res(true); }, function () { res(fb()); }); return; } } catch (e) {}
      res(fb());
    });
  }
  function inviteText(r) { return "بیا تخته نرد بازی کنیم! 🎲 شرط " + fmtUsd(r.stake) + (r.inviteUrl ? "" : " — کد اتاق: " + r.code); }
  function shareInvite() {
    var r = ONL.room; if (!r) return;
    var text = inviteText(r), tg = window.Telegram && window.Telegram.WebApp;
    if (r.inviteUrl) {
      if (tg && typeof tg.openTelegramLink === "function") { tg.openTelegramLink("https://t.me/share/url?url=" + encodeURIComponent(r.inviteUrl) + "&text=" + encodeURIComponent(text)); return; }
      if (navigator.share) { navigator.share({ text: text, url: r.inviteUrl }).catch(function () {}); return; }
    }
    copyText(r.inviteUrl ? text + "\n" + r.inviteUrl : text).then(function (ok) { toast(ok ? (r.inviteUrl ? "لینک دعوت کپی شد" : "متن دعوت با کد کپی شد") : "کپی نشد؛ کد را دستی بفرست: " + r.code); });
  }
  function createRoom() {
    if (G && !G.over) { toast("الان در یک بازی هستی"); return; }
    if (balance < CFG.bet) { toast("موجودی کافی نیست؛ شرط کوچکتری انتخاب کن"); return; }
    ctx(); nSend({ type: "nardi_create_room", stake: CFG.bet, cube: CFG.ocube });
  }
  function joinByCode() {
    if (G && !G.over) { toast("الان در یک بازی هستی"); return; }
    var code = String($q("bgJoinCode").value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (code.length !== 6) { toast("کد اتاق ۶ حرف است"); $q("bgJoinCode").focus(); return; }
    ctx(); nSend({ type: "nardi_join_room", code: code });
  }
  function renderOnlineInfo() {
    var l = ONL.lobby.filter(function (x) { return x.stake === CFG.bet && !!x.cube === CFG.ocube; })[0];
    var txt = l ? (fa(l.waiting) + " نفر منتظر · " + fa(l.playing) + " بازی در جریان — پات " + fmtUsd(CFG.bet * 2)) : "پات " + fmtUsd(CFG.bet * 2);
    $q("bgOnlLine").textContent = txt;
    $q("bgOnlRules").textContent = cubeRules();
    $q("bgOnlCubeTxt").textContent = "فقط با کسی جور می‌شوی که او هم مکعب دوبل را روشن کرده. حداکثر کسر هر نفر: " + fmtUsd(CFG.bet * 8) + " (×۸).";
    $q("bgQueue").hidden = !ONL.queued;
    $q("bgQueueTxt").textContent = "در انتظار حریف برای شرط " + fmtUsd(ONL.queueStake || CFG.bet) + "…";
  }
  async function startGame() {
    if (G && !G.over) return;
    if (balance < CFG.bet) { toast("موجودی کافی نیست؛ شرط کوچکتری انتخاب کن"); return; }
    changeBalance(-CFG.bet, "شرط تخته نرد");
    G = { state: E.newState(), stacks: newStacks(), turn: "w", phase: "roll", remaining: [], diceVals: null, history: [], movedThisTurn: 0,
      bet: CFG.bet, escrow: CFG.bet, level: CFG.level, cubeOn: CFG.cube, cube: { value: 1, owner: null }, first: true,
      over: false, myMoves: 0, hints: 0, lastTo: null, result: null };
    $q("bgLog").innerHTML = ""; UI.busy = true; UI.hint = null; UI.selected = null; UI.dests = [];
    layout(G.stacks, false); clearMarks(); renderSetup(); renderInfo(); renderControls();
    try { window.scrollTo(0, 0); } catch (e) {}
    try { await openingRoll(); } catch (err) { console.error("bg opening", err); UI.busy = false; startPlayerTurn(); }
  }
  async function openingRoll() {
    setBanner("پرتاب آغازین");
    var a, b;
    for (var guard = 0; guard < 12; guard++) {
      setStatus("هر کدام یک تاس می‌اندازیم؛ بزرگتر شروع می‌کند.");
      a = E.rollDie(); b = E.rollDie();
      sfx("roll");
      for (var r = 0; r < 6; r++) {
        showDice("w", [1 + Math.floor(Math.random() * 6)], null, "rolling");
        var tmpB = dieEl(1 + Math.floor(Math.random() * 6), "b rolling");
        await sleep(85);
      }
      showDice("w", [a], null); showDice("b", [b], null);
      diceEls.w.style.display = "flex"; diceEls.b.style.display = "flex";
      if (a === b) { setStatus("هر دو <b>" + fa(a) + "</b> آوردیم؛ دوباره می‌اندازیم."); await sleep(1100); continue; }
      break;
    }
    if (a === b) a = b + 1 > 6 ? 5 : a;
    var youStart = a > b;
    setStatus(youStart ? "تو " + fa(a) + " آوردی و حریف " + fa(b) + " — تو شروع می‌کنی با همین دو تاس." : "تو " + fa(a) + " آوردی و حریف " + fa(b) + " — حریف شروع می‌کند.");
    await sleep(1300);
    if (youStart) {
      G.turn = "w"; G.phase = "moving"; G.diceVals = E.diceFor(a, b); G.remaining = G.diceVals.slice(); G.first = false;
      diceEls.b.style.display = "none"; showDice("w", G.diceVals, usedFlags());
      setBanner("نوبت توست", "you"); UI.busy = false; renderInfo(); renderControls();
      G.first = true;     // no doubling on the opening move
      afterMove();
      G.first = true;
    } else {
      G.first = true;
      await aiTurn([b, a]);
    }
  }
  async function resign() {
    if (!G || G.over) return;
    if (G.online) {
      var okO = await openModal({ title: "تسلیم؟", html: "<p>اگر تسلیم شوی، آنچه تا حالا گذاشته‌ای (" + fmtUsd(G.online.paid) + ") را از دست می‌دهی و حریف کل پات را می‌برد.</p>",
        buttons: [{ label: "تسلیم", cls: "danger", value: true }, { label: "ادامه بازی", cls: "pri", value: false }], dismiss: true });
      if (okO) nSend({ type: "nardi_resign" });
      return;
    }
    var v = E.gameValue(G.state, "b"), pts = v * G.cube.value;
    var ok = await openModal({
      title: "تسلیم؟",
      html: "<p>اگر الان تسلیم شوی، بازی با همین وضعیت حساب می‌شود: <b>×" + fa(pts) + "</b> شرط (" + fmtUsd(G.bet * pts) + ")" + (v > 1 ? " — چون هنوز مهره‌ای جمع نکرده‌ای، " + (v === 3 ? "بک‌گمن" : "گمون") + " حساب می‌شود." : ".") + "</p>",
      buttons: [{ label: "تسلیم", cls: "danger", value: true }, { label: "ادامه بازی", cls: "pri", value: false }], dismiss: true
    });
    if (ok) endGame("b", v, "resign");
  }
  async function askLeave() {
    var v = await openModal({
      title: "بازی در جریان است",
      html: G.online ? "<p>این بازی با یک حریف واقعی است و ساعت می‌رود. اگر بیرون بروی و برنگردی، بازی به‌جای تو حرکت می‌کند و سه بار بی‌حرکتی یعنی باخت.</p>" : "<p>شرط‌ات همچنان کنار گذاشته شده است. می‌خواهی چه کنی؟</p>",
      buttons: [{ label: "ادامه بازی", cls: "pri", value: "stay" }, { label: "خروج (بازی می‌ماند)", cls: "", value: "leave" }, { label: "تسلیم و خروج", cls: "danger", value: "resign" }], dismiss: true, dismissValue: "stay"
    });
    if (v === "leave") showView("games");
    else if (v === "resign") { await resignSilently(); showView("games"); }
  }
  function resignSilently() {
    if (G.online) { nSend({ type: "nardi_resign" }); return Promise.resolve(); }
    var v = E.gameValue(G.state, "b"); closeModal(); endGame("b", v, "resign"); closeModal(); return Promise.resolve();
  }

  /* ---------- rules / settings ---------- */
  function showRules() {
    openModal({
      title: "قوانین تخته نرد",
      html:
        "<h4>هدف</h4><p>هر ۱۵ مهرهٔ خودت را اول به خانهٔ خانگی برسان و از تخته بیرون ببر. تو سفیدی: از خانهٔ ۲۴ به سمت ۱ حرکت می‌کنی و خانهٔ خانگی‌ات ۱ تا ۶ است (پایین راست).</p>" +
        "<h4>حرکت</h4><ul><li>دو تاس می‌اندازی و هر تاس یک حرکت است؛ می‌توانی هر دو را با یک مهره یا دو مهره بازی کنی.</li><li>جفت (مثلاً ۴-۴) یعنی چهار حرکت.</li><li>روی خانه‌ای که دو مهره یا بیشتر از حریف دارد نمی‌توانی بروی.</li><li>اگر هر دو تاس قابل بازی‌اند، باید هر دو را بازی کنی؛ اگر فقط یکی، باید تاس بزرگتر را بازی کنی.</li></ul>" +
        "<h4>ضربه و بار</h4><ul><li>روی خانه‌ای که فقط یک مهرهٔ حریف دارد بروی، آن مهره «می‌خورد» و روی بار (وسط) می‌رود.</li><li>تا مهرهٔ روی بارت را وارد نکنی، حرکت دیگری نداری. ورود با تاس به خانه‌های ۲۴ تا ۱۹ است.</li></ul>" +
        "<h4>جمع‌کردن مهره‌ها</h4><ul><li>فقط وقتی که همهٔ ۱۵ مهره در خانهٔ خانگی باشند.</li><li>مهره با تاس دقیق خانه‌اش بیرون می‌رود. اگر تاس بزرگتر باشد و مهره‌ای عقب‌تر نداشته باشی، از دورترین خانه بیرون می‌رود.</li></ul>" +
        "<h4>امتیاز برد</h4><ul><li><b>ساده</b> ×۱: حریف دست‌کم یک مهره جمع کرده.</li><li><b>گمون</b> ×۲: حریف هیچ مهره‌ای جمع نکرده.</li><li><b>بک‌گمن</b> ×۳: حریف هیچ مهره‌ای جمع نکرده و هنوز روی بار یا در خانهٔ خانگی تو مهره دارد.</li></ul>" +
        "<h4>مکعب دوبل</h4><p>قبل از پرتاب می‌توانی شرط را دو برابر کنی. حریف یا می‌پذیرد (و مکعب مال او می‌شود) یا نمی‌پذیرد و همان لحظه می‌بازد. حداکثر ×۸.</p>" +
        "<h4>کنترل</h4><ul><li>روی مهره بزن و مقصد سبز را بزن؛ یا مهره را بکش و رها کن.</li><li>دو بار پشت‌سرهم زدن روی یک مهره، آن را با تاس بزرگ‌تر می‌برد.</li><li>«برگشت» حرکت‌های همین نوبت را پس می‌گیرد، «راهنما» بهترین حرکت را نشان می‌دهد.</li><li>پیپ = مجموع فاصلهٔ مهره‌ها تا خروج؛ کمتر = جلوتر در مسابقه.</li></ul>",
      buttons: [{ label: "متوجه شدم", cls: "pri", value: true }], dismiss: true
    });
  }
  function showSettings() {
    var rows = [
      ["sound", "صدا و لرزش", "صدای مهره و تاس"], ["numbers", "شمارهٔ خانه‌ها", "اعداد ۱ تا ۲۴ روی تخته"],
      ["autoForced", "حرکت اجباری خودکار", "وقتی فقط یک حرکت قانونی داری"], ["autoEnd", "پایان خودکار نوبت", "بدون دکمهٔ «تأیید نوبت» (برگشت بعد از آخرین حرکت ممکن نیست)"],
      ["fast", "انیمیشن سریع", "برای گوشی‌های کند یا بازی تندتر"]
    ];
    var html = rows.map(function (r) { return "<label class='bg-set'><span>" + r[1] + "<small>" + r[2] + "</small></span><input type='checkbox' data-pref='" + r[0] + "'" + (prefs[r[0]] ? " checked" : "") + "></label>"; }).join("");
    openModal({ title: "تنظیمات", html: html, buttons: [{ label: "بستن", cls: "pri", value: true }], dismiss: true });
    [].forEach.call(modalOpen.querySelectorAll("[data-pref]"), function (cb) {
      cb.addEventListener("change", function () {
        prefs[cb.getAttribute("data-pref")] = cb.checked; savePrefs(); applyPrefs();
      });
    });
  }
  function applyPrefs() {
    $q("bgSndBtn").classList.toggle("off", !prefs.sound);
    if (boardEl) boardEl.classList.toggle("nonum", !prefs.numbers);
  }

  /* ---------- online: real opponent (server-authoritative) ----------
     The server owns dice and validates every move. This client keeps ONE
     board that is always shown from "my" side (white, 24 -> 1): when the
     server made me black, its board is mirrored on the way in and my moves
     are mirrored on the way out. Server states are queued and played in
     order, so the opponent's roll and checkers are animated one at a time. */
  function nSend(o) { return (typeof pkSend === "function") ? pkSend(o) : false; }
  function mirI(i) { return (i === "bar" || i === "off") ? i : 23 - i; }
  function viewBoard(b, mir) {
    if (!mir) return { pts: b.pts.slice(), bar: { w: b.bar.w, b: b.bar.b }, off: { w: b.off.w, b: b.off.b } };
    var pts = [];
    for (var i = 0; i < 24; i++) pts.push(-b.pts[23 - i] || 0);
    return { pts: pts, bar: { w: b.bar.b, b: b.bar.w }, off: { w: b.off.b, b: b.off.w } };
  }
  function viewColor(c, mir) { return mir ? E.opp(c) : c; }
  function viewMove(m, mir) { return { from: mir ? mirI(m.from) : m.from, to: mir ? mirI(m.to) : m.to, die: m.die }; }
  function stacksFromState(st) {
    var cnt = { w: 0, b: 0 }, out = { pts: [], bar: { w: [], b: [] }, off: { w: [], b: [] } }, i, k;
    for (i = 0; i < 24; i++) {
      var arr = [], n = Math.abs(st.pts[i]), c = st.pts[i] > 0 ? "w" : "b";
      for (k = 0; k < n; k++) arr.push(c + (cnt[c]++));
      out.pts.push(arr);
    }
    ["w", "b"].forEach(function (c) {
      for (k = 0; k < st.bar[c]; k++) out.bar[c].push(c + (cnt[c]++));
      for (k = 0; k < st.off[c]; k++) out.off[c].push(c + (cnt[c]++));
    });
    return out;
  }
  function onlineSendMove(m) {
    var o = G.online, mir = o.mir;
    nSend({ type: "nardi_move", from: mir ? mirI(m.from) : m.from, to: mir ? mirI(m.to) : m.to, die: m.die });
    o.applied += 1; o.cur.push(m);
  }
  function onlineJoin() {
    if (ONL.room) { toast("اول اتاق دوستانه‌ات را ببند"); return; }
    if (G && !G.over) { toast("الان در یک بازی هستی"); return; }
    if (ONL.queued) return;
    if (balance < CFG.bet) { toast("موجودی کافی نیست؛ شرط کوچکتری انتخاب کن"); return; }
    ctx();
    nSend({ type: "nardi_join", stake: CFG.bet, cube: CFG.ocube });        // 'nardi_queued' confirms
  }
  function onlineCancel() { nSend({ type: "nardi_leave_queue" }); ONL.queued = false; renderSetup(); }

  window.nardiOnWs = function (m) {
    switch (m.type) {
      case "nardi_lobby": ONL.lobby = m.lobbies || []; if (CFG.mode === "online" && (!G || G.over)) renderSetup(); break;
      case "nardi_room":
        ONL.room = m.room ? { code: m.room.code, stake: m.room.stake, cube: !!m.room.cube, inviteUrl: m.room.inviteUrl || "", deadline: Date.now() + m.room.expiresInMs } : null;
        if (m.reason === "expired") toast("اتاق دوستانه منقضی شد؛ دوباره بساز");
        else if (m.reason === "host_broke") toast("موجودی‌ات برای شروع بازی کافی نیست");
        renderSetup(); break;
      case "nardi_queued": ONL.queued = true; ONL.queueStake = m.stake; renderSetup(); break;
      case "nardi_dequeued": ONL.queued = false; renderSetup(); break;
      case "nardi_state":
        if (typeof m.coins === "number" && typeof pkCoins === "function") pkCoins(m.coins);
        ONL.queue.push(m.match); pumpOnline(); break;
      case "authed":
        if (ONL.queued) { ONL.queued = false; renderSetup(); toast("اتصال دوباره برقرار شد؛ دوباره دنبال حریف بگرد"); }
        nSend({ type: "nardi_lobby" });
        if (ONL.pendingCode) {                               // opened from a friend's invite link
          var code = ONL.pendingCode; ONL.pendingCode = null;
          CFG.mode = "friend"; try { showView("nardi"); } catch (e) {}
          renderSetup(); toast("در حال ورود به اتاق دوستت…");
          nSend({ type: "nardi_join_room", code: code });
        }
        break;
      case "error": if (G && G.online && !G.over) ONL.forceSync = true; break;
    }
  };
  async function pumpOnline() {
    if (ONL.running) return;
    ONL.running = true;
    try {
      while (ONL.queue.length) {
        while (UI.moving) await sleep(40);
        if (ONL.queue.length > 8) { ONL.forceSync = true; ONL.queue = ONL.queue.slice(-1); }
        var st = ONL.queue.shift();
        try { await processOnline(st); } catch (err) { console.error("bg online", err); }
      }
    } finally { ONL.running = false; }
  }
  function hardSync(match) {
    var o = G.online;
    G.state = viewBoard(match.board, o.mir);
    G.stacks = stacksFromState(G.state);
    o.applied = match.moveCount; o.cur = [];
    layout(G.stacks, false);
  }
  async function beginOnline(match) {
    if (match.phase === "finished") return;                // nothing to resume
    var mir = match.myColor === "b";
    closeModal();
    var oppIdx = 1 - match.myIdx, view = viewBoard(match.board, mir);
    G = { state: view, stacks: stacksFromState(view), turn: "w", phase: "wait", remaining: [], diceVals: null, history: [], movedThisTurn: 0,
      bet: match.stake, escrow: match.stake, level: "normal", cubeOn: !!match.cubeOn, cube: { value: match.cube.value, owner: match.cube.owner ? viewColor(match.cube.owner, mir) : null }, first: false,
      over: false, myMoves: 0, hints: 0, lastTo: null, result: null,
      online: { id: match.matchId, mir: mir, paid: match.paid, canDouble: false, applied: match.moveCount, rollSeq: match.rollSeq, passSeq: match.passSeq, myColor: match.myColor,
        oppName: (match.players[oppIdx] && match.players[oppIdx].name) || "حریف", cur: [], oppMoves: [] } };
    ONL.queued = false; ONL.room = null; ONL.match = match; ONL.deadline = 0;
    $q("bgLog").innerHTML = ""; UI.busy = false; UI.moving = false; UI.hint = null; UI.selected = null; UI.dests = [];
    layout(G.stacks, false); clearMarks(); renderSetup(); renderInfo(); renderControls();
    var inView = $q("view-nardi").classList.contains("on");
    if (!inView) toast("حریف پیدا شد! بازی تخته نرد شروع شد");
    sfx("tick"); haptic("ok");
    if (match.moveCount === 0 && match.opening) {            // fresh game: show the opening roll
      var my = match.opening[match.myColor], op = match.opening[E.opp(match.myColor)];
      setBanner("پرتاب آغازین");
      setStatus("هر کدام یک تاس انداختیم" + (match.opening.ties ? " (بعد از " + fa(match.opening.ties) + " مساوی)" : "") + ": تو <b>" + fa(my) + "</b>، حریف <b>" + fa(op) + "</b> — " + (my > op ? "تو شروع می‌کنی." : "حریف شروع می‌کند."));
      sfx("roll");
      showDice("w", [my], null); showDice("b", [op], null);
      diceEls.w.style.display = "flex"; diceEls.b.style.display = "flex";
      await sleep(1700);
    }
    // Resuming (or just starting): adopt the server's dice so the first move can be made.
    if (match.dice) { G.diceVals = match.dice.slice(); G.remaining = match.remaining.slice(); }
    await applyOnlinePhase(match, true);
  }
  async function processOnline(match) {
    if (!match.myColor) return;
    if (!G || !G.online || G.online.id !== match.matchId) { await beginOnline(match); return; }
    var o = G.online, mir = o.mir;
    ONL.match = match;
    syncCube(match);
    if (ONL.forceSync) { ONL.forceSync = false; hardSync(match); }
    var myTurn = match.turn === match.myColor;
    // 1. a new roll: animate it (opponent's, or the answer to my own roll request)
    var rolled = false;
    if (match.rollSeq > o.rollSeq && match.dice) {
      o.rollSeq = match.rollSeq; rolled = true;
      var rc = myTurn ? "w" : "b";
      G.diceVals = match.dice.slice(); G.remaining = match.dice.slice();
      G.turn = rc; G.movedThisTurn = 0; o.cur = [];
      setStatus(myTurn ? "در حال پرتاب تاس…" : "حریف تاس می‌اندازد…");
      await rollAnim(rc, G.diceVals);
      showDice(rc, G.diceVals, usedFlags());
    }
    // 2. checker moves we have not shown yet
    var missed = match.moveCount - o.applied;
    if (missed > match.moves.length) hardSync(match);
    else if (missed > 0) {
      var shown = [];
      for (var i = 0; i < match.moves.length; i++) {
        var mv = match.moves[i];
        if (mv.n <= o.applied) continue;
        var c = viewColor(mv.c, mir), vm = viewMove(mv, mir);
        if (G.remaining.indexOf(vm.die) < 0 && G.diceVals) G.remaining.push(vm.die);
        await playMove(c, vm, { fast: true });
        o.applied = mv.n; shown.push(vm);
        if (c === "b") o.oppMoves.push(vm);
      }
    }
    if (match.moveCount === o.applied && E.key(G.state) !== E.key(viewBoard(match.board, mir))) hardSync(match);   // safety net
    if (match.moveCount === o.applied) { G.remaining = viewDice(match.remaining); }
    // 3. what phase are we in now
    await applyOnlinePhase(match, rolled);
  }
  function viewDice(a) { return a.slice(); }
  function syncCube(match) {
    var o = G.online, prev = G.cube.value;
    G.cubeOn = !!match.cubeOn;
    G.cube = { value: match.cube.value, owner: match.cube.owner ? viewColor(match.cube.owner, o.mir) : null };
    o.paid = match.paid; o.canDouble = !!match.canDouble;
    layoutCube();
    if (match.cube.value > prev) { toast("دوبل پذیرفته شد؛ مکعب ×" + fa(match.cube.value) + " شد"); sfx("tick"); haptic("ok"); }
  }
  function openDoubleReply(match) {
    if (ONL.dblOpen) return;
    ONL.dblOpen = true;
    var next = match.cube.value * 2, extra = match.stake * match.cube.value, can = !!match.canAccept;
    openModal({
      title: "حریف دوبل کرد!",
      html: "<p>پات از <b>" + fmtUsd(match.pot) + "</b> به <b>" + fmtUsd(match.pot * 2) + "</b> می‌رسد (×" + fa(next) + ").</p>" +
        "<p>اگر بپذیری، " + fmtUsd(extra) + " دیگر از موجودی‌ات کم می‌شود و مکعب مال تو می‌شود (فقط تو می‌توانی دوباره دوبل کنی).</p>" +
        "<p>اگر نپذیری، همین حالا " + fmtUsd(match.paid) + " می‌بازی. <b>۳۰ ثانیه</b> وقت داری؛ بی‌جواب ماندن یعنی نپذیرفتن." + (can ? "" : " <b>موجودی کافی برای پذیرفتن نداری.</b>") + "</p>",
      buttons: [{ label: "می‌پذیرم (×" + fa(next) + ")", cls: "pri", disabled: !can, value: true }, { label: "نمی‌پذیرم", cls: "danger", value: false }], dismiss: false
    }).then(function (v) { ONL.dblOpen = false; nSend({ type: "nardi_double_reply", accept: !!v }); });
  }
  async function applyOnlinePhase(match, rolled) {
    var o = G.online, myTurn = match.turn === match.myColor;
    ONL.deadline = match.msLeft ? Date.now() + match.msLeft : 0;
    if (ONL.dblOpen && match.phase !== "double") { ONL.dblOpen = false; closeModal(); }   // answered elsewhere / timed out
    renderInfo();
    if (match.passSeq > o.passSeq) {                        // someone had no legal move
      o.passSeq = match.passSeq;
      var lp = match.lastPass, mine = lp && lp.c === match.myColor;
      if (lp && lp.dice && !G.diceVals) { G.diceVals = lp.dice.slice(); }
      setStatus(mine ? "😕 هیچ حرکت قانونی‌ای نداری؛ نوبت رد می‌شود." : "😌 حریف حرکت قانونی‌ای ندارد و نوبتش رد می‌شود.");
      logMove(mine ? "تو" : "حریف", (lp && lp.dice) || [], []);
      sfx("bad");
    } else if (match.phase === "double") {
      var byMe = match.doubleBy === match.myColor;
      G.turn = match.turn === match.myColor ? "w" : "b"; G.phase = "wait"; UI.busy = byMe; select(null);
      diceEls.w.style.display = "none"; diceEls.b.style.display = "none";
      setBanner(byMe ? "منتظر پاسخ حریف" : "حریف دوبل کرد", byMe ? "you" : "opp");
      setStatus(byMe ? "دوبل ×" + fa(match.cube.value * 2) + " فرستاده شد؛ منتظر پاسخ حریف…" : "حریف دوبل ×" + fa(match.cube.value * 2) + " پیشنهاد داد — جواب بده.");
      if (!byMe) openDoubleReply(match);
    } else if (match.phase === "roll") {
      if (o.oppMoves.length) { logMove("حریف", G.diceVals || [], o.oppMoves); o.oppMoves = []; }
      if (o.cur.length) { logMove("تو", G.diceVals || [], o.cur); o.cur = []; }
      G.turn = myTurn ? "w" : "b"; G.phase = myTurn ? "roll" : "ai";
      UI.busy = false; G.remaining = []; G.diceVals = null;
      diceEls.w.style.display = "none"; diceEls.b.style.display = "none";
      setBanner(myTurn ? "نوبت توست" : "نوبت حریف", myTurn ? "you" : "opp");
      setStatus(myTurn ? "نوبت توست. <b>تاس را بینداز</b>." : "حریف دارد تاس می‌اندازد…");
      if (myTurn) { sfx("tick"); haptic("light"); }
    } else if (match.phase === "moving") {
      G.turn = myTurn ? "w" : "b";
      showDice(myTurn ? "w" : "b", G.diceVals || match.dice, usedFlags());
      setBanner(myTurn ? "نوبت توست" : "نوبت حریف", myTurn ? "you" : "opp");
      if (myTurn) {
        G.phase = "moving"; UI.busy = false;
        if (rolled || G.phase !== "moving" || !UI.moving) {
          setStatus("تاس تو: <b>" + (G.diceVals || []).map(fa).join(" و ") + "</b>" + (G.diceVals && G.diceVals.length === 4 ? " — جفت! چهار حرکت داری." : ""));
          if (!UI.moving && match.moveCount === o.applied) afterMove();
        }
      } else {
        G.phase = "ai"; UI.busy = false; select(null);
        setStatus("حریف بازی می‌کند: تاس <b>" + (G.diceVals || []).map(fa).join(" و ") + "</b>");
      }
    }
    if (G.phase !== "wait") renderControls();
    renderMarks();
    paintBanner();
    if (match.phase === "finished") onlineFinish(match);
  }
  function onlineFinish(match) {
    if (!G || G.over) return;
    G.over = true; UI.busy = false; UI.moving = false; UI.selected = null; UI.dests = []; ONL.deadline = 0;
    var won = match.winner === match.myIdx, how = (match.result && match.result.how) || "normal", val = (match.result && match.result.value) || 1;
    G.result = { winner: won ? "w" : "b", how: how, value: val, profit: won ? match.paid : -match.paid };
    if (won) { SESS.w++; sfx("win"); haptic("ok"); } else { SESS.l++; sfx("lose"); haptic("bad"); }
    clearMarks(); renderInfo(); renderControls(); renderSetup();
    setBanner(won ? "بردی!" : "باختی", won ? "you" : "opp");
    setStatus(won ? "🏆 بازی تمام شد؛ برنده تویی!" : "بازی تمام شد.");
    setTimeout(function () { showOnlineResult(match); }, how === "normal" ? 900 : 250);
  }
  function showOnlineResult(match) {
    var r = G.result, won = r.winner === "w", why;
    if (r.how === "normal") why = won ? "همهٔ مهره‌هایت را جمع کردی." : "حریف زودتر مهره‌هایش را جمع کرد.";
    else if (r.how === "resign") why = won ? "حریف تسلیم شد." : "تسلیم شدی.";
    else if (r.how === "drop") why = won ? "حریف دوبل را نپذیرفت." : "دوبل را نپذیرفتی (یا وقتت تمام شد).";
    else if (r.how === "left") why = won ? "حریف از بازی خارج شد." : "از بازی خارج شدی.";
    else why = won ? "وقت حریف سه بار پشت‌سرهم تمام شد." : "وقتت سه بار پشت‌سرهم تمام شد.";
    var extra = (r.how === "normal" && r.value > 1) ? "<p style='text-align:center'>" + (won ? "با " : "با ") + (r.value === 3 ? "بک‌گمن" : "گمون") + " (در بازی آنلاین پات ثابت است).</p>" : "";
    var can = balance >= match.stake, priv = !!match.priv;
    openModal({
      title: "",
      html: "<div class='bg-big " + (won ? "win" : "lose") + "'>" + (won ? "🏆 بردی!" : "باختی") + "</div>" +
        "<div class='bg-amount " + (won ? "pos" : "neg") + "'>" + (won ? "+" : "−") + fmtUsd(match.paid) + "</div><p style='text-align:center'>" + why + "</p>" + extra +
        (match.cube && match.cube.value > 1 ? "<p style='text-align:center;color:var(--muted);font-size:12px'>مکعب دوبل ×" + fa(match.cube.value) + "</p>" : "") +
        (priv ? "<p style='text-align:center;color:var(--muted);font-size:12px'>بازی دوستانه بود و در آمار و جدول حساب نمی‌شود.</p>" : ""),
      buttons: [{ label: can ? (priv ? "اتاق جدید" : "بازی دوباره") : "موجودی کافی نیست", cls: "pri", disabled: !can, value: "again" }, { label: "بازگشت", cls: "", value: "back" }], dismiss: true
    }).then(function (v) {
      if (v === "again") {
        CFG.bet = match.stake; CFG.ocube = !!match.cubeOn;
        if (priv) { CFG.mode = "friend"; renderSetup(); createRoom(); } else { renderSetup(); onlineJoin(); }
      } else renderSetup();
    });
  }
  setInterval(function () { if (G && G.online && !G.over) paintBanner(); if (ONL.room) paintRoomClock(); }, 1000);

  /* ---------- wiring ---------- */
  function init() {
    if (!$q("bgBoard")) return;
    buildBoard();
    layout(newStacks(), false);
    applyPrefs(); renderInfo(); renderSetup(); renderControls();
    [].forEach.call($q("bgBets").children, function (b) { b.addEventListener("click", function () { if ((G && !G.over) || ONL.queued || ONL.room) return; CFG.bet = +b.getAttribute("data-bet"); renderSetup(); sfx("tick"); }); });
    [].forEach.call($q("bgLevels").children, function (b) { b.addEventListener("click", function () { if (G && !G.over) return; CFG.level = b.getAttribute("data-level"); renderSetup(); sfx("tick"); }); });
    $q("bgCubeOn").addEventListener("change", function () { CFG.cube = this.checked; });
    $q("bgStartBtn").addEventListener("click", function () { ctx(); if (CFG.mode === "online") onlineJoin(); else startGame(); });
    [].forEach.call($q("bgMode").children, function (b) { b.addEventListener("click", function () {
      if (ONL.queued || ONL.room || (G && !G.over)) return;
      CFG.mode = b.getAttribute("data-mode"); try { localStorage.setItem("bg_mode", CFG.mode); } catch (e) {}
      if (CFG.mode === "online") nSend({ type: "nardi_lobby" });
      renderSetup(); sfx("tick"); }); });
    $q("bgQueueCancel").addEventListener("click", onlineCancel);
    [$q("bgOnlCube"), $q("bgFrCube")].forEach(function (cb) { cb.addEventListener("change", function () {
      if (ONL.queued || ONL.room) { renderSetup(); return; }
      CFG.ocube = this.checked; try { localStorage.setItem("bg_ocube", CFG.ocube ? "1" : "0"); } catch (e) {} renderSetup(); sfx("tick"); }); });
    $q("bgRoomCreate").addEventListener("click", createRoom);
    $q("bgRoomCancel").addEventListener("click", function () { nSend({ type: "nardi_cancel_room" }); });
    $q("bgRoomShare").addEventListener("click", shareInvite);
    $q("bgRoomCopyLink").addEventListener("click", function () { if (ONL.room && ONL.room.inviteUrl) copyText(ONL.room.inviteUrl).then(function (ok) { toast(ok ? "لینک کپی شد" : "کپی نشد"); }); });
    $q("bgRoomCopyCode").addEventListener("click", function () { if (ONL.room) copyText(ONL.room.code).then(function (ok) { toast(ok ? "کد کپی شد: " + ONL.room.code : "کپی نشد؛ کد: " + ONL.room.code); }); });
    $q("bgJoinBtn").addEventListener("click", joinByCode);
    $q("bgJoinCode").addEventListener("input", function () { this.value = this.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6); });
    $q("bgJoinCode").addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); joinByCode(); } });
    $q("bgMainBtn").addEventListener("click", function () {
      if (!G || UI.busy) return;
      if (G.phase === "roll") playerRoll(); else if (G.phase === "confirm") { UI.busy = true; renderControls(); setTimeout(function () { UI.busy = false; endPlayerTurn(); }, 80); }
    });
    $q("bgDoubleBtn").addEventListener("click", playerDouble);
    $q("bgUndoBtn").addEventListener("click", undo);
    $q("bgHintBtn").addEventListener("click", showHint);
    $q("bgResignBtn").addEventListener("click", resign);
    $q("bgHelpBtn").addEventListener("click", showRules);
    $q("bgSetBtn").addEventListener("click", showSettings);
    $q("bgSndBtn").addEventListener("click", function () { prefs.sound = !prefs.sound; savePrefs(); applyPrefs(); if (prefs.sound) { ctx(); sfx("tick"); } });
    // Leaving a game in progress: intercept the back button in the capture phase.
    $q("view-nardi").addEventListener("click", function (e) {
      var b = e.target.closest && e.target.closest("[data-back]");
      if (b && G && !G.over) { e.stopPropagation(); e.preventDefault(); askLeave(); }
    }, true);
    document.addEventListener("keydown", function (e) {
      if (!G || modalOpen || !$q("view-nardi").classList.contains("on")) return;
      if (e.key === "Enter" || e.key === " ") {
        if (G.phase === "roll" && !UI.busy && e.target.tagName !== "BUTTON") { e.preventDefault(); playerRoll(); }
        else if (G.phase === "confirm" && !UI.busy && e.target.tagName !== "BUTTON") { e.preventDefault(); $q("bgMainBtn").click(); }
      } else if ((e.key === "z" || e.key === "Z") && (e.ctrlKey || e.metaKey)) undo();
      else if (e.key === "Escape") select(null);
    });
    // refresh the balance line whenever the view opens
    new MutationObserver(function () { if ($q("view-nardi").classList.contains("on")) { renderSetup(); if (CFG.mode === "online") nSend({ type: "nardi_lobby" }); } })
      .observe($q("view-nardi"), { attributes: true, attributeFilter: ["class"] });
  }
  init();
  window.__nardi = { get G() { return G; }, UI: UI, E: E, CFG: CFG, startGame: startGame, playerRoll: playerRoll, undo: undo };
})();
