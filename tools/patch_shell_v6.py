#!/usr/bin/env python3
"""Applies the v6 shell changes to public/casino-mini-app.html (post-build
step; every step asserts its anchor so it fails loudly if the page
changed). Run from the project root, or via tools/transform.py, which
runs it automatically after every rebuild so a fresh build can never
silently drop the shell. Sources: tools/shell-polish.css, tools/shell.js
and the generated art (tools/shell-art.py -> tools/shell-art.css)."""
import os, re, subprocess, sys
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PAGE = os.path.join(ROOT, 'public', 'casino-mini-app.html')
TOOLS = os.path.join(ROOT, 'tools')
s = open(PAGE, encoding='utf-8').read()
if 'shell polish v6' in s:
    sys.exit('already applied')
def rep(a, b, cnt=1):
    global s
    assert a in s, 'anchor missing: ' + a[:80]
    s = s.replace(a, b, cnt)
def cut(start, end, new=''):
    global s
    i = s.index(start); j = s.index(end, i)
    s = s[:i] + new + s[j:]

# 1. title + hero copy (six games now, not four)
rep('<title>کازینو — حکم، کرش و پوکر آنلاین</title>', '<title>کازینو — بازی‌های آنلاین</title>')
rep('<div class="hs"><b>۴ بازی</b><span>حکم، کرش، پوکر، تخته نرد</span></div>', '<div class="hs"><b>۶ بازی</b><span>پوکر، پنالتی، ماشین، حکم، کرش، نرد</span></div>')
rep('<small>هر ۴ بازی</small>', '<small>هر ۶ بازی</small>')
rep('<p>حکم تیمی با ربات‌ها و کرش لحظه‌ای — با دلار بازی، بدون پول واقعی.</p>', '<p>پوکر، پنالتی و مسابقه‌ی ماشین آنلاین با حریف واقعی — با دلار بازی، بدون پول واقعی.</p>')

# 2. connection dot + offline banner
rep('''        <div class="profile-chip">
          <div class="avatar">ا</div>''', '''        <div class="profile-chip">
          <span class="net-dot" id="netDot" title="وضعیت اتصال"></span>
          <div class="avatar">ا</div>''')
rep('''      </header>

      <main>''', '''      </header>
      <div class="net-banner" id="netBanner" role="status">⚠️ اتصال قطع شد — در حال اتصال دوباره…</div>

      <main>''')

# 3. profile: real stats, one admin button (the id was duplicated), honest note
cut('          <div class="stats-grid">\n            <div class="stat-box"><div class="v" id="stBalance">', '          <button class="btn gold hidden" type="button" id="adminEntryBtn" style="margin-top:14px">', '''          <div class="stats-grid">
            <div class="stat-box wide"><div class="v" id="stBalance">0</div><div class="k">موجودی ($)</div></div>
            <div class="stat-box"><div class="v" id="stHands">0</div><div class="k">بازی‌های انجام‌شده</div></div>
            <div class="stat-box"><div class="v" id="stWins">0</div><div class="k">بردها</div></div>
            <div class="stat-box"><div class="v" id="stRate">—</div><div class="k">درصد برد</div></div>
            <div class="stat-box"><div class="v" id="stBest">$0.00</div><div class="k">بزرگ‌ترین برد</div></div>
            <div class="stat-box wide"><div class="v" id="stNeg">$0.00</div><div class="k">سود / زیان خالص (پنالتی و مسابقه ماشین)</div></div>
          </div>
          <p class="stat-note">موجودی و آمار بازی‌های آنلاین روی سرور ذخیره می‌شود و با بستن برنامه پاک نمی‌شود. میزهای شرطی حکم آنلاین روی موجودی اثر می‌گذارند؛ اتاق دوستانه رایگان حکم با ربات‌ها سکه جابه‌جا نمی‌کند و کرش و تخته‌نرد فعلاً آزمایشی‌اند.</p>
''')
rep('''          <button class="btn gold hidden" type="button" id="adminEntryBtn" style="margin-top:14px">🛠 پنل مدیریت</button>
        </section>''', '        </section>')

# 4. fake win feed -> real results from the server
cut('      /* ---------- live win feed from the bot tables ---------- */', '      function changeBalance(delta, reason){',
    '      /* ---------- recent results: real, server-provided (see shell.js) ---------- */\n')
rep('''        $("stBalance").textContent = fmtUsd(balance);
        $("stHands").textContent = faNum(stats.hands);
        $("stWins").textContent = faNum(stats.wins);
        $("stBest").textContent = faNum(stats.best);
        var negEl = $("stNeg"); if (negEl) negEl.textContent = faNum(stats.negatives);''', '''        $("stBalance").textContent = fmtUsd(balance);
        if (typeof shellBump === 'function') shellBump(balance);''')

# 5. reconnect: always, with back-off; a replaced session does not fight back
rep("          pkConn(true);\n", "          pkConn(true); PKO._retry = 0;\n")
rep("""        ws.onclose = function(){
          PKO.ws = null; PKO.authed = false;
          pkConn(false);
          pkStatus('اتصال به سرور قطع شد؛ در حال تلاش دوباره…');
          if (PKO.reconnectTimer) clearTimeout(PKO.reconnectTimer);
          PKO.reconnectTimer = setTimeout(function(){
            if (document.getElementById('view-poker').classList.contains('on')) pkConnect();
          }, 1000);
        };""", """        ws.onclose = function(ev){
          PKO.ws = null; PKO.authed = false;
          if (PKO.hbTimer) { clearInterval(PKO.hbTimer); PKO.hbTimer = null; }
          PKO.wasDown = true;
          pkConn(false);
          if (ev && ev.code === 4001) { // the same account was opened somewhere else
            toast('این حساب در جای دیگری باز شد.');
            pkStatus('این حساب در دستگاه/تب دیگری باز شد.');
            return;
          }
          pkStatus('اتصال به سرور قطع شد؛ در حال تلاش دوباره…');
          if (PKO.reconnectTimer) clearTimeout(PKO.reconnectTimer);
          // Reconnect from ANY screen (a race / penalty player must not be stranded), fast first retry:
          // ~300 ms, then ~500 / ~850 / ~1450 ms, capped at 2 s.
          PKO._retry = Math.min(2000, (PKO._retry || 175) * 1.7);
          PKO.reconnectTimer = setTimeout(pkConnect, PKO._retry);
        };""")
rep("        var d = document.getElementById('pokerConnDot'); if (d) d.classList.toggle('off', !ok);",
    "        var d = document.getElementById('pokerConnDot'); if (d) d.classList.toggle('off', !ok);\n        if (typeof shellNet === 'function') shellNet(ok);")

# 6. XSS: player names inside innerHTML
rep("        b.innerHTML = title + '<small>' + sub + '</small>';",
    "        b.innerHTML = title + '<small>' + String(sub == null ? '' : sub).replace(/[&<>\"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;' }[c]; }) + '</small>';")
rep("""          } else if (m.type === 'penalty_queued') {""", """          } else if (m.type === 'penalty_dequeued') {
            PK.queued = false;
            if (!PK.match) penRenderLobby();
          } else if (m.type === 'penalty_queued') {""")
rep("""            var detail = e.amount != null ? (' · ' + faNum(e.amount) + ' $') : '';
            if (e.reason) detail += ' · ' + e.reason;
            row.innerHTML = '<span class="' + actCls + '">' + actFa + '</span>' +
              ' · کاربر <b>' + e.tgId + '</b>' + detail +
              '<br><span class="when">ادمین ' + (e.admin || '—') + ' · ' + new Date(e.at).toLocaleString('fa-IR') + '</span>';""",
"""            var esc = function (x) { return String(x == null ? '' : x).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
            var detail = e.amount != null ? (' · ' + esc(fmtUsd(e.amount))) : '';
            if (e.reason) detail += ' · ' + esc(e.reason);
            row.innerHTML = '<span class="' + actCls + '">' + esc(actFa) + '</span>' +
              ' · کاربر <b>' + esc(e.tgId) + '</b>' + detail +
              '<br><span class="when">ادمین ' + esc(e.admin || '—') + ' · ' + esc(new Date(e.at).toLocaleString('fa-IR')) + '</span>';""")

# 7. illustrated covers for penalty + race
rep('<div class="cover" style="background:radial-gradient(120% 150% at 50% -10%, #22a447, #0d5c2e 60%, #062d16);"></div>', '<div class="cover art-pen"></div>')
rep('<div class="cover" style="background:radial-gradient(120% 150% at 50% -10%, #e33d3d, #7a1620 60%, #2d0608);"></div>', '<div class="cover art-race"></div>')

# 8. CSS + JS
# The illustrated covers are generated by tools/shell-art.py (two SVG
# data URIs); regenerate tools/shell-art.css if it is missing so the
# patch never depends on a file from another machine.
art_css_path = os.path.join(TOOLS, 'shell-art.css')
if not os.path.exists(art_css_path):
    subprocess.run([sys.executable, os.path.join(TOOLS, 'shell-art.py')], check=True)
css = open(os.path.join(TOOLS, 'shell-polish.css'), encoding='utf-8').read() + '\n' + open(art_css_path, encoding='utf-8').read()
i = s.index('</style>')
s = s[:i] + css + '\n    ' + s[i:]
js = open(os.path.join(TOOLS, 'shell.js'), encoding='utf-8').read() + '\nshellRenderFeed([]);\n'
j = s.rindex('</body>')
s = s[:j] + '<script>\n' + js + '</script>\n' + s[j:]
open(PAGE, 'w', encoding='utf-8').write(s)
print('shell patch applied')
