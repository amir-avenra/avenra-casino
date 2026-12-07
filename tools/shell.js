/* ===== casino shell (v6): real results feed, real player stats, connection
   status, balance animation, resilient reconnects, safe HTML helpers. ===== */
var SHELL = { stats: null, feed: null, lastBalance: null, offTimer: null };

// HTML-escape for any user-controlled text (names, reasons) that is ever
// put into innerHTML. Player names come from Telegram and must be treated
// as hostile.
function shellEsc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
function shellLat(n) { return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }

/* ---------- real recent results (server-provided; no fake rows) ---------- */
function shellRenderFeed(list) {
  SHELL.feed = list || [];
  var feed = document.getElementById('winFeed'); if (!feed) return;
  feed.innerHTML = '';
  if (!SHELL.feed.length) {
    var e = document.createElement('div');
    e.className = 'win-empty';
    e.innerHTML = '<b>🏁</b>هنوز نتیجه‌ای ثبت نشده.<br>اولین برنده‌ی پنالتی یا مسابقه‌ی ماشین تو باش!';
    feed.appendChild(e);
    // Even with an empty server feed, the player's own demo results
    // (hokm / crash / nardi, persisted by addLog) still show.
    shellRenderLocalLog(feed);
    return;
  }
  SHELL.feed.forEach(function (it, i) {
    var mult = it.stake > 0 ? it.payout / it.stake : 0;
    var row = winRowEl(it.game, it.name + (it.vsBot ? ' (ربات)' : ''), fmtUsd(it.stake), '×' + mult.toFixed(2), fmtUsd(it.payout), false);
    if (i === 0) row.classList.add('fresh');
    feed.appendChild(row);
  });
  // The player's own demo-game results (hokm / crash / nardi) are local
  // only — they live in localStorage via addLog. Re-render them on top
  // here, because this rebuild wipes #winFeed and would otherwise erase
  // them on every server feed update.
  shellRenderLocalLog(feed);
  if (typeof capWinFeed === 'function') capWinFeed();
}

// Re-render the persisted local log (demo games) at the top of the feed.
function shellRenderLocalLog(feed) {
  var list = [];
  try { list = JSON.parse(localStorage.getItem('bb_local_log') || '[]'); } catch (e) { list = []; }
  if (!Array.isArray(list) || !list.length) return;
  if (typeof winRowEl !== 'function' || typeof fmtUsd !== 'function') return;
  // Newest first in storage; insert oldest-first so the newest ends up
  // on top (each insertBefore pushes the previous one down).
  list.slice(0, 5).reverse().forEach(function (it) {
    var amt = Number(it.amount) || 0;
    var row = winRowEl(it.text, 'تو', '—', '—', (amt < 0 ? '-' : amt > 0 ? '+' : '') + fmtUsd(Math.abs(amt)), true);
    var pay = row.querySelector('.pay');
    if (pay) pay.style.color = amt > 0 ? '#8be3ae' : (amt < 0 ? '#ff9d9d' : '');
    feed.insertBefore(row, feed.firstChild);
  });
}

/* ---------- real player stats ---------- */
function shellRenderStats() {
  var s = SHELL.stats; if (!s) return;
  var set = function (id, txt, cls) {
    var el = document.getElementById(id); if (!el) return;
    el.textContent = txt;
    if (cls !== undefined) el.className = 'v' + (cls ? ' ' + cls : '');
  };
  set('stHands', shellLat(s.played));
  set('stWins', shellLat(s.wins));
  set('stBest', fmtUsd(s.best));
  set('stNeg', (s.net > 0 ? '+' : s.net < 0 ? '−' : '') + fmtUsd(Math.abs(s.net)), s.net > 0 ? 'pos' : s.net < 0 ? 'neg' : '');
  var wr = document.getElementById('stRate');
  if (wr) wr.textContent = s.played ? Math.round((s.wins / s.played) * 100) + '%' : '—';
}

/* ---------- connection status ---------- */
function shellNet(ok) {
  var dot = document.getElementById('netDot'); if (dot) dot.classList.toggle('off', !ok);
  var bn = document.getElementById('netBanner'); if (!bn) return;
  clearTimeout(SHELL.offTimer);
  if (ok) { bn.classList.remove('show'); return; }
  // Only show the banner for outages longer than 1.5 s (no flicker on a quick reconnect).
  SHELL.offTimer = setTimeout(function () { bn.classList.add('show'); }, 1500);
}

function shellOnMsg(ev) {
  var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
  if (!m || typeof m !== 'object') return;
  if (m.type === 'feed') shellRenderFeed(m.feed);
  else if (m.type === 'stats') { SHELL.stats = m.stats; shellRenderStats(); }
}

// Balance pill "bump" whenever the amount changes.
function shellBump(newBal) {
  if (SHELL.lastBalance != null && newBal !== SHELL.lastBalance) {
    var el = document.querySelector('.balance'); if (!el) return;
    el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump');
  }
  SHELL.lastBalance = newBal;
}

// Games hook the shared socket lazily; after a reconnect they must re-hook
// the NEW socket or they would silently stop receiving state.
setInterval(function () {
  try { if (typeof penHookWs === 'function') penHookWs(); } catch (e) {}
  try { if (typeof raceHookWs === 'function') raceHookWs(); } catch (e) {}
  try {
    if (typeof PKO !== 'undefined' && PKO.ws && PKO.ws !== SHELL._ws) { SHELL._ws = PKO.ws; PKO.ws.addEventListener('message', shellOnMsg); }
  } catch (e) {}
}, 500);
// Coming back to the app (Telegram minimised / phone woke up): reconnect now.
document.addEventListener('visibilitychange', function () {
  if (!document.hidden && typeof pkConnect === 'function') { try { pkConnect(); } catch (e) {} }
});
window.addEventListener('online', function () { if (typeof pkConnect === 'function') { try { pkConnect(); } catch (e) {} } });
