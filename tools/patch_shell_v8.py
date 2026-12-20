#!/usr/bin/env python3
"""v8 lobby/brand redesign (supersedes v7 — do NOT apply patch_shell_v7.py).

Run LAST on the page produced by patch_shell_v6 + the race injection.
Needs tools/art8.json (regenerated via tools/art8.py if missing).

WIRING (our build): tools/transform.py runs this as step 9, right after the
v6 shell patch (step 8). Paths resolve from __file__, never from cwd, so the
patch works from any working directory. The patch asserts every anchor and
exits non-zero if the page changed, so a stale patch fails loudly.

DEVIATIONS vs v8 as shipped (other AI):
- Portable paths (was: relative 'public/...' / 'tools/...' from cwd).
- art8.json regenerated via art8.py when missing (same pattern as the v6
  patch regenerating shell-art.css).
- Fake RTP labels stripped: the old tiles carried rtp-badge spans (removed
  with the tile replacement) and the crash view header carried an
  'RTP 97%' tag; the percentages are unbacked, so every remaining
  <span>…RTP…</span> is removed before writing. The final file must
  contain zero occurrences of 'RTP'.
- The ledger's 'جایزه روزانه' button is navigation-only: it is a
  data-goto="bonus" button that opens the wheel tab (the approved
  once-a-day wheel). It grants no coins and calls no claim flow —
  claimBonus / changeBalance(250) must stay absent (asserted in
  transform.py step 9).
- Avatar hardening (2026-12-05, live bug): the template's photo_url block
  appended the Telegram photo with no load/error handling, and the shell
  init marked every avatar data-photo="tg" the moment photo_url EXISTED —
  so when the t.me URL failed to load, the header showed a broken-image
  icon and the working server fallback (/avatars/<id>.jpg) was blocked by
  the guard. The patch now: (a) rewrites the photo_url block so the img
  marks data-photo="tg" only on a proven load and restores the initials
  hexagon + clears the mark on error; (b) shellAvatar replaces an avatar
  whose tg img never loaded instead of skipping it, and never appends a
  failing server img; (c) the shell init no longer marks data-photo="tg"
  synchronously. No CSP change: img-src already allows 'self' (the
  /avatars/ route) and https://t.me. The server token never reaches the
  client; the javascript: guard stays and is extended to an allow-list
  (same-origin path or http(s) only).
- Wallet amount dedup: the wallet hero showed TWO dollar signs — fmtUsd
  already prepends '$' to the balance, and the static markup added a
  second small gold '$'. The patch removes the static '<small>$</small>'.
- Horizontal-shift fix (2026-12-05, live bug): every tab was shifted
  ~14px right, clipping the header avatar, the profile note and the
  wallet rows at the right edge (the fixed tab bar was unaffected, which
  is the signature of a document horizontal scroll offset; showView's
  scrollTo reset only top, never left). The patch adds
  'overflow-x:clip' (html, body, .phone — clip creates no scroll
  container, so the sticky app bar keeps working) and makes showView's
  scrollTo reset left:0 as well.
"""
import os
import re
import subprocess
import sys
import json

TOOLS = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(TOOLS)
PAGE = os.path.join(ROOT, 'public', 'casino-mini-app.html')
ART_JSON = os.path.join(TOOLS, 'art8.json')
ART_PY = os.path.join(TOOLS, 'art8.py')
CSS_PATH = os.path.join(TOOLS, 'shell-v8.css')

s = open(PAGE, encoding='utf-8').read()
if 'shell v8' in s: sys.exit('already applied')
if not os.path.exists(ART_JSON):
    subprocess.run([sys.executable, ART_PY], cwd=ROOT, check=True)
art = json.load(open(ART_JSON, encoding='utf-8'))
css = open(CSS_PATH, encoding='utf-8').read()
def must(a):
    assert a in s, 'anchor missing: ' + a[:70]

# CSS + posters
i = s.rindex('</style>', 0, s.index('<body'))
s = s[:i] + '/* shell v8 */\n' + art['css'] + css + s[i:]
# fonts
m = re.search(r'<link href="https://fonts.googleapis.com/css2\?family=Vazirmatn[^"]*" rel="stylesheet" />', s); assert m
s = s.replace(m.group(0), '<link href="https://fonts.googleapis.com/css2?family=Noto+Kufi+Arabic:wght@500;700;800&family=Noto+Sans+Arabic:wght@400;500;700&family=Chakra+Petch:wght@500;600;700&display=swap" rel="stylesheet" />')
# avatars: wrap the initial so the hex ring can clip it
assert s.count('<div class="avatar">ا</div>') == 2
s = s.replace('<div class="avatar">ا</div>', '<div class="avatar"><b>ا</b></div>')
# avatars: harden the template's photo_url block (see docstring). The old
# block appended the img with no load/error handling, so a failing t.me
# URL left a broken-image icon in the DOM; the "tg" mark must only be set
# after a proven load, and on error the initials hexagon comes back and
# the mark is cleared so the server fallback can take over.
old_photo = """          if (tgUser.photo_url) {
            document.querySelectorAll('.profile-chip .avatar, #view-profile .profile-card .avatar').forEach(function(av){
              av.textContent = '';
              var img = document.createElement('img');
              img.src = tgUser.photo_url; img.alt = '';
              img.style.cssText = 'width:100%;height:100%;border-radius:50%;object-fit:cover;display:block';
              av.appendChild(img);
            });
          }"""
assert s.count(old_photo) == 1, 'photo_url block anchor missing'
new_photo = """          if (tgUser.photo_url && /^https:\\/\\//i.test(tgUser.photo_url)) {
            document.querySelectorAll('.profile-chip .avatar, #view-profile .profile-card .avatar').forEach(function(av){
              av.textContent = '';
              var img = document.createElement('img');
              img.alt = '';
              img.style.cssText = 'width:100%;height:100%;border-radius:50%;object-fit:cover;display:block';
              img.onload = function(){ if (av.contains(img)) av.setAttribute('data-photo', 'tg'); };
              img.onerror = function(){
                if (av.contains(img)) av.removeChild(img);
                av.removeAttribute('data-photo');
                if (!av.querySelector('b')) {
                  var nm = document.querySelector('.profile-chip .nm');
                  var ch = ((nm && nm.textContent) || '؟').trim().charAt(0) || '؟';
                  var b = document.createElement('b'); b.textContent = ch; av.appendChild(b);
                }
              };
              img.src = tgUser.photo_url;
              av.appendChild(img);
            });
          }"""
s = s.replace(old_photo, new_photo)
# wallet: the amount already carries '$' from fmtUsd; drop the second,
# static small gold '$' in the wallet hero (it floated off-baseline next
# to the big number).
a = '<div class="amt"><span id="walletBalance">۱٬۰۰۰</span> <small>$</small></div>'; must(a)
s = s.replace(a, '<div class="amt"><span id="walletBalance">۱٬۰۰۰</span></div>')
a = '<p>بازیکن مهمان · نسخه پایه</p>'; must(a)
s = s.replace(a, a + '\n              <span class="tgchip guest" id="tgChip">مهمان</span>')
a = '<div class="sub">بازیکن مهمان</div>'; must(a)
# wheel palette
a = 'var WHEEL_COLORS = ["#1663c7", "#8c6d1f", "#0d4d99", "#6e2b2b", "#1663c7", "#8c6d1f", "#0d4d99", "#6e2b2b"];'; must(a)
s = s.replace(a, 'var WHEEL_COLORS = ["#0d6b43", "#7a5a14", "#0a4a5a", "#6b1f3a", "#0d6b43", "#7a5a14", "#0a4a5a", "#6b1f3a"];')
# tab icons
for tab in ('games', 'wallet', 'bonus', 'profile'):
    pat = re.compile(r'(<button type="button" data-tab="%s"[^>]*>\s*)<svg.*?</svg>' % tab, re.S)
    assert pat.search(s), tab
    s = pat.sub(lambda m: m.group(1) + art['icons'][tab], s, 1)

# lobby
h0 = s.index('<div class="hero">')
h1 = s.index('<div class="tiles" id="tilesGrid">')
legacy = s[h0:h1]
t1 = s.index('<p class="no-result"')
tiles = re.findall(r'<button class="tile".*?</button>', s[h1:t1], re.S); assert len(tiles) == 6
stake = {}
for t in tiles:
    g = re.search(r'data-goto="(\w+)"', t).group(1)
    st = re.search(r'<span class="tag dim">(.*?)</span>', t)
    stake[g] = st.group(1) if st and 'شرط' in st.group(1) else 'شرط از $0.10'
info = {  # game: (category, search name, title, line, exp?)
 'poker':   ('card', 'پوکر هولدم poker', 'پوکر هولدم', 'میز زنده با بازیکن واقعی', False),
 'penalty': ('original popular', 'پنالتی penalty شوت دروازه', 'پنالتی', 'دوئل ۵ ضربه‌ای', False),
 'race':    ('original popular', 'مسابقه ماشین race سرعت', 'مسابقه ماشین', '۳ دور، یک برنده', False),
 'hokm':    ('card popular', 'حکم hokm کارت تیمی آنلاین', 'حکم', 'آنلاین تیمی · میز شرطی و اتاق دوستانه', False),
 'crash':   ('original popular', 'کرش crash انفجار ضریب', 'کرش', 'قبل از انفجار برداشت کن', True),
 'nardi':   ('original', 'تخته نرد نرد backgammon تاس', 'تخته‌نرد', 'با کامپیوتر', True),
}
stake['hokm'] = 'شرط از $0.10'  # online betting tables start at 10c
def tile(g):
    cat, nm, title, line, exp = info[g]
    top = ('<span class="chip8 exp">آزمایشی</span>' if exp else '<span class="stake">%s</span>' % stake[g].replace('شرط از ', 'از ').replace('از $', '$'))
    return ('<button class="tile%s" type="button" data-goto="%s" data-cat="%s" data-name="%s">'
            '<span class="poster p-%s"></span><span class="top">%s</span>'
            '<span class="tbody"><h3>%s</h3><span class="prov">%s</span></span></button>'
            % (' is-exp' if exp else '', g, cat, nm, g, top, title, line))
slides = [('penalty', 'آنلاین · ۱ به ۱', 'دوئل پنالتی', '۵ ضربه، یک حریف. هر ضربه می‌تواند همه‌چیز را عوض کند.'),
          ('race', 'آنلاین · ۱ به ۱', 'مسابقه ماشین', 'گاز بده. اولین نفری که ۳ دور را تمام کند، کل پات را می‌برد.'),
          ('poker', 'میز زنده', 'پوکر هولدم', 'بلوف بزن، حریف را بخوان و پشت یک میز واقعی بنشین.')]
sl = ''.join('<article class="slide%s"><span class="poster p-%s"></span><div class="cap"><span class="chip8 live">%s</span><h2>%s</h2><p>%s</p><button class="cta" type="button" data-goto="%s">همین حالا بازی کن</button></div></article>'
             % (' on' if k == 0 else '', g, chip, t, p, g) for k, (g, chip, t, p) in enumerate(slides))
dots = ''.join('<button type="button" class="%s" aria-label="اسلاید %d"></button>' % ('on' if k == 0 else '', k + 1) for k in range(3))
body = ('''<div class="brand8">%s<div><div class="wm">BLACKBET</div><small>اتاق بازی آنلاین</small></div><span class="live"><i></i>آنلاین</span></div>
          <section class="hero8" aria-label="بازی‌های ویژه"><div class="h8in"><div class="slides">%s</div><div class="dots">%s</div></div></section>
          <section class="ledger" aria-label="موجودی"><div class="l"><div class="lbl">موجودی شما</div><div class="amt"><i>$</i><b id="homeBalance">0.00</b></div></div>
            <div class="acts"><button type="button" class="pri" data-goto="wallet">واریز</button><button type="button" class="sec" data-goto="bonus">جایزه روزانه</button></div></section>
          <div hidden aria-hidden="true">%s</div>
          <h2 class="sec-title">بازی‌ها</h2>
          <div class="tiles" id="tilesGrid">%s</div>
          <p class="note8">پوکر، پنالتی، مسابقه ماشین و حکم آنلاین با بازیکن واقعی‌اند و نتیجه میزهای شرطی روی موجودی ثبت می‌شود. اتاق دوستانه رایگان حکم با ربات‌ها سکه جابه‌جا نمی‌کند؛ کرش و نرد هنوز آزمایشی‌اند.</p>
          ''' % (art['logo'], sl, dots, legacy, ''.join(tile(g) for g in ('poker', 'penalty', 'race', 'hokm', 'crash', 'nardi'))))
s = s[:h0] + body + s[t1:]
p0 = s.index('<h2 class="sec-title">بخش‌های بازی</h2>'); p1 = s.index('<h2 class="sec-title">بردهای اخیر</h2>')
s = s[:p0] + '<div hidden aria-hidden="true">' + s[p0:p1] + '</div>\n          ' + s[p1:]

# websocket hooks: server-provided avatar + name
a = "          if (m.type === 'authed') {\n            PKO.authed = true; PKO.userId = m.userId; PKO.name = m.name;"; must(a)
s = s.replace(a, "          if (m.type === 'avatar') {\n            if (window.shellAvatar) window.shellAvatar(m.url);\n          } else if (m.type === 'authed') {\n            PKO.authed = true; PKO.userId = m.userId; PKO.name = m.name;\n            if (window.shellProfile) window.shellProfile(m);")
# navigation: showView reset only top, never left, so a horizontal scroll
# offset (e.g. left over from a game view) survived every tab switch and
# shifted all tabs ~14px right. Reset left as well.
a = 'window.scrollTo({ top: 0, behavior: "smooth" });'
assert s.count(a) == 1, 'showView scrollTo anchor missing'
s = s.replace(a, 'window.scrollTo({ top: 0, left: 0, behavior: "smooth" });')

js = r'''<script>
/* shell v8 */
(function(){
  var $ = function(id){ return document.getElementById(id); };
  var src = $("balanceVal"), dst = $("homeBalance");
  function sync(){ if (src && dst) dst.textContent = (src.textContent || "").replace(/^\s*\$\s*/, ""); }
  if (src && dst && window.MutationObserver) new MutationObserver(sync).observe(src, {childList:true, characterData:true, subtree:true});
  sync();
  var avs = function(){ return document.querySelectorAll(".profile-chip .avatar, #view-profile .profile-card .avatar"); };
  function initial(name){ return (String(name || "؟").trim().charAt(0) || "؟"); }
  window.shellAvatar = function(url){
    if (!url || /^\s*javascript:/i.test(url)) return;
    if (!/^(\/|https?:\/\/)/i.test(url)) return;
    avs().forEach(function(av){
      var old = av.querySelector("img");
      if (old && av.getAttribute("data-photo") === "tg" && old.complete && old.naturalWidth > 0) return;
      var img = new Image(); img.alt = "";
      img.onload = function(){ av.textContent = ""; av.appendChild(img); };
      img.onerror = function(){ /* keep the initials hexagon; never show a broken icon */ };
      img.src = url;
    });
  };
  window.shellProfile = function(m){
    var tg = window.Telegram && window.Telegram.WebApp && window.Telegram.WebApp.initDataUnsafe && window.Telegram.WebApp.initDataUnsafe.user;
    var guest = !!(m && m.guest);
    var name = (tg && [tg.first_name, tg.last_name].filter(Boolean).join(" ")) || (m && m.name) || "";
    if (name) {
      document.querySelectorAll(".profile-chip .nm, #view-profile .profile-card h3").forEach(function(el){ el.textContent = name; });
      avs().forEach(function(av){ var b = av.querySelector("b"); if (b) b.textContent = initial(name); });
    }
    var handle = tg && tg.username ? "@" + tg.username : (guest ? "مهمان" : "تلگرام");
    document.querySelectorAll(".profile-chip .sub").forEach(function(el){ el.textContent = handle; });
    document.querySelectorAll("#view-profile .profile-card p").forEach(function(el){ el.textContent = handle; });
    var chip = $("tgChip");
    if (chip) { chip.textContent = guest ? "حالت مهمان" : "متصل به تلگرام"; chip.classList.toggle("guest", guest); }
  };
  try { var tg0 = window.Telegram && window.Telegram.WebApp && window.Telegram.WebApp.initDataUnsafe && window.Telegram.WebApp.initDataUnsafe.user;
    if (tg0) { window.shellProfile({ guest: false, name: tg0.first_name }); } } catch (e) {}
  // NOTE: data-photo="tg" is set only by the photo_url img's own onload
  // (see the photo_url hardening above), after a proven load — never
  // synchronously here, or a failing t.me URL would block the fallback.
  // hero carousel
  var slides = document.querySelectorAll(".hero8 .slide"), dots = document.querySelectorAll(".hero8 .dots button"), cur = 0, timer = null;
  function go(n){ cur = (n + slides.length) % slides.length; slides.forEach(function(el, i){ el.classList.toggle("on", i === cur); }); dots.forEach(function(el, i){ el.classList.toggle("on", i === cur); }); }
  function play(){ clearInterval(timer); timer = setInterval(function(){ if (!document.hidden) go(cur + 1); }, 5500); }
  dots.forEach(function(d, i){ d.addEventListener("click", function(){ go(i); play(); }); });
  if (slides.length > 1) play();
})();
</script>
'''
j = s.rindex('</body>')
s = s[:j] + js + s[j:]

# Fake RTP labels: unbacked percentages. The old tiles' rtp-badge spans are
# already gone with the tile replacement; strip any that remain anywhere
# (e.g. the crash view header's 'RTP 97%' tag).
n_rtp = len(re.findall(r'RTP', s))
s = re.sub(r'<span[^>]*>RTP[^<]*</span>', '', s)
assert 'RTP' not in s, 'RTP leftovers remain'
if n_rtp:
    print('rtp stripped:', n_rtp)

open(PAGE, 'w', encoding='utf-8').write(s)
print('ok')
