#!/usr/bin/env python3
"""Build public/casino-mini-app.html from the original single file:
- replace the poker game (tile, CSS, HTML section, JS) with the online
  Hold'em version, the penalty game with the canvas scene, the race game
  with the 2D top-down client, and the Hokm game with the upgraded
  trick-taking client; Crash, Backgammon and the rest are untouched.
"""
import os, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, 'source', 'casino-mini-app.html')
OUT = os.path.join(ROOT, 'public', 'casino-mini-app.html')
TOOLS = os.path.join(ROOT, 'tools')

lines = open(SRC, encoding='utf-8').read().splitlines(keepends=True)

def find(pred, start=0):
    for i in range(start, len(lines)):
        if pred(lines[i]):
            return i
    raise SystemExit('not found: ' + str(pred))

def replace_range(start, end, new_text):
    lines[start:end] = [new_text]

# 1. Title + Telegram WebApp script (right after <title>).
ti = find(lambda l: '<title>' in l)
lines[ti] = '    <title>کازینو — حکم، کرش و پوکر آنلاین</title>\n'
lines.insert(ti + 1, '    <script src="https://telegram.org/js/telegram-web-app.js"></script>\n')

# 2. Lobby tile: keep the Hold'em name, fix the subtitle/description.
for i, l in enumerate(lines):
    if 'کارتی · مقابل سه حریف' in l:
        lines[i] = l.replace('کارتی · مقابل سه حریف', 'کارتی · آنلاین با بازیکن‌های واقعی')
    if 'بلایند، فلاپ، ترن و ریور؛ با چیپ‌هایی که با سکه می‌خری.' in l:
        lines[i] = l.replace(
            'بلایند، فلاپ، ترن و ریور؛ با چیپ‌هایی که با سکه می‌خری.',
            'هولدم؛ با بازیکن‌های واقعی، با چیپ‌هایی که با سکه می‌خری.')

# 2b. Hokm CSS: the new hokm-client.css is an OVERRIDE stylesheet — its
# header says so ("HOKM PRO (overrides the base hokm styles above)").
# It only redefines colours/sizes and relies on the BASE hokm CSS for the
# layout (position:relative/absolute, display:flex, overflow:hidden,
# seat centring, ::before/::after content). Replacing the base with it
# (what step 2b did first) breaks the whole table: seats fall into normal
# flow (a vertical column of backs), the table loses its bounds and the
# fan has no flex. So the base stays, and the override is INSERTED right
# after it (just before the poker CSS marker), exactly like the other
# AI's own build does (it leaves the base in place and adds the override
# later in the file). The ace-draw ceremony + exit-modal CSS (later in the
# file, after the crash CSS) is also untouched: the new client still uses
# those classes (.hk-ace, .ace-pile, .exit-modal, @keyframes aceIn).
hk_css_end = find(lambda l: '/* ---------- poker ---------- */' in l)
hk_css = open(TOOLS + '/hokm-client.css', encoding='utf-8').read()
lines.insert(hk_css_end, hk_css)

# 3. CSS poker block -> new CSS.
css_start = find(lambda l: '/* ---------- poker ---------- */' in l)
css_end = find(lambda l: '/* ---------- backgammon ---------- */' in l, css_start)
css = open(TOOLS + '/plo-client.css', encoding='utf-8').read()
replace_range(css_start, css_end, css)

# 4. HTML poker section -> new HTML. (The penalty section now sits
# between POKER and BACKGAMMON, so the poker block ends at PENALTY.)
h_start = find(lambda l: 'GAME: POKER' in l)
h_end = find(lambda l: 'GAME: PENALTY' in l, h_start)
html = open(TOOLS + '/plo-client.html', encoding='utf-8').read()
replace_range(h_start, h_end, html)

# 4b. HTML penalty section -> new HTML. (The race section now sits
# between PENALTY and BACKGAMMON, so the penalty block ends at RACE.)
pen_h_start = find(lambda l: 'GAME: PENALTY' in l)
pen_h_end = find(lambda l: 'GAME: RACE' in l, pen_h_start)
pen_html = open(TOOLS + '/penalty-client.html', encoding='utf-8').read()
replace_range(pen_h_start, pen_h_end, pen_html)

# 4c. HTML race section -> new HTML.
race_h_start = find(lambda l: 'GAME: RACE' in l)
race_h_end = find(lambda l: 'GAME: BACKGAMMON' in l, race_h_start)
race_html = open(TOOLS + '/race-client.html', encoding='utf-8').read()
replace_range(race_h_start, race_h_end, race_html)

# 4d. HTML hokm section -> new HTML (ends at CRASH, which follows HOKM).
hk_h_start = find(lambda l: 'GAME: HOKM' in l)
hk_h_end = find(lambda l: 'GAME: CRASH' in l, hk_h_start)
hk_html = open(TOOLS + '/hokm-client.html', encoding='utf-8').read()
replace_range(hk_h_start, hk_h_end, hk_html)

# 4d. Penalty CSS: appended right after the poker CSS block.
pen_css = open(TOOLS + '/penalty-client.css', encoding='utf-8').read()
css_end2 = find(lambda l: '/* ---------- backgammon ---------- */' in l, css_start)
lines.insert(css_end2, pen_css)

# 4e. Race CSS: appended right after the penalty CSS block.
race_css = open(TOOLS + '/race-client.css', encoding='utf-8').read()
css_end3 = find(lambda l: '/* ---------- backgammon ---------- */' in l, css_start)
lines.insert(css_end3, race_css)

# 5. Poker JS script block -> new JS (sound engine first, then the
# table client, in ONE script block so PLO_SND is in scope).
js_anchor = find(lambda l: "POKER (Texas Hold'em)" in l)
js_start = js_anchor
while not lines[js_start].strip().startswith('<script'):
    js_start -= 1
js_end = js_anchor
while '</script>' not in lines[js_end]:
    js_end += 1
js_end += 1
js = open(TOOLS + '/plo-sound.js', encoding='utf-8').read() + '\n' + open(TOOLS + '/plo-client.js', encoding='utf-8').read()
replace_range(js_start, js_end, '    <script>\n' + js + '    </script>\n')

# 5b. Penalty JS: scene engine first, then the client, in ONE script
# block (so PenScene is in scope), right after the poker JS block.
# (replace_range above collapsed the poker block to one element at
# js_start, so the insert point is js_start + 1, not the stale js_end.)
pen_js = open(TOOLS + '/penalty-scene.js', encoding='utf-8').read() + '\n' + open(TOOLS + '/penalty-client.js', encoding='utf-8').read()
lines.insert(js_start + 1, '    <script>\n' + pen_js + '    </script>\n')

# 5c. Race JS: sound engine first, then the race client, in ONE script
# block (so RACE_SND is in scope), right after the penalty JS block.
race_js = open(TOOLS + '/race-sound.js', encoding='utf-8').read() + '\n' + open(TOOLS + '/race-client.js', encoding='utf-8').read()
lines.insert(js_start + 2, '    <script>\n' + race_js + '    </script>\n')

# 5d. Hokm JS script block -> the upgraded client (in place, like the
# poker JS). Its sounds delegate to PLO_SND through a null-safe snd()
# helper, so it is fine that this block runs before the poker script
# block defines PLO_SND (all sound calls happen during play, after
# every script has loaded).
hk_js_anchor = find(lambda l: 'HOKM — match of 7 hands' in l)
hk_js_start = hk_js_anchor
while not lines[hk_js_start].strip().startswith('<script'):
    hk_js_start -= 1
hk_js_end = hk_js_anchor
while '</script>' not in lines[hk_js_end]:
    hk_js_end += 1
hk_js_end += 1
hk_js = open(TOOLS + '/hokm-client.js', encoding='utf-8').read()
replace_range(hk_js_start, hk_js_end, '    <script>\n' + hk_js + '    </script>\n')

# 5e. Backgammon (v2): full-rules engine + new UI replace the old demo.
#   CSS : from the backgammon marker up to the raika-style lobby marker
#   HTML: from GAME: BACKGAMMON up to </main>
#   JS  : the whole old <script> block that holds the backgammon code
nd_css_start = find(lambda l: '/* ---------- backgammon ---------- */' in l)
nd_css_end = find(lambda l: '/* ---------- raika-style lobby ---------- */' in l, nd_css_start)
replace_range(nd_css_start, nd_css_end, open(TOOLS + '/nardi-client.css', encoding='utf-8').read())
nd_h_start = find(lambda l: 'GAME: BACKGAMMON' in l)
nd_h_end = find(lambda l: l.strip() == '</main>', nd_h_start)
replace_range(nd_h_start, nd_h_end, open(TOOLS + '/nardi-client.html', encoding='utf-8').read())
nd_anchor = find(lambda l: '/* ================= BACKGAMMON ================= */' in l)
nd_js_start = nd_anchor
while not lines[nd_js_start].strip().startswith('<script'):
    nd_js_start -= 1
nd_js_end = nd_anchor
while '</script>' not in lines[nd_js_end]:
    nd_js_end += 1
nd_js_end += 1
nd_js = open(TOOLS + '/../src/nardi-engine.js', encoding='utf-8').read() + '\n' + open(TOOLS + '/nardi-client.js', encoding='utf-8').read()
replace_range(nd_js_start, nd_js_end, '    <script>\n' + nd_js + '    </script>\n')

# 6. Economy: NO daily bonus, server-side wheel only.
# (a) Home texts: no more "daily prize".
for i, l in enumerate(lines):
    if '<b>هر روز</b><span>جایزه و گردونه شانس</span>' in l:
        lines[i] = l.replace('<b>هر روز</b><span>جایزه و گردونه شانس</span>',
                             '<b>گردونه شانس</b><span>یک چرخش در روز</span>')
    if '<small>هدیه روزانه و گردونه شانس</small>' in l:
        lines[i] = l.replace('هدیه روزانه و گردونه شانس', 'گردونه شانس · روزی یک بار')
# (b) Remove the home daily-bonus button line entirely.
lines = [l for l in lines if 'data-bonus-btn' not in l or 'دریافت جایزه روزانه' not in l]
lines = [l for l in lines if 'data-bonus-btn' not in l]
# (c) Bonus view: drop the whole daily-bonus promo block, keep the wheel.
b_start = find(lambda l: 'id="view-bonus"' in l)
b_end = find(lambda l: l.strip() == '</section>', b_start)
promo_start = find(lambda l: '<div class="promo">' in l, b_start)
promo_end = promo_start
while not (lines[promo_end].startswith('          </div>')):
    promo_end += 1
del lines[promo_start:promo_end + 1]
for i, l in enumerate(lines):
    if 'یک چرخش رایگان؛ جایزه‌ات سکه است و مستقیم به موجودی اضافه می‌شود.' in l:
        lines[i] = l.replace(
            'یک چرخش رایگان؛ جایزه‌ات سکه است و مستقیم به موجودی اضافه می‌شود.',
            'یک چرخش در روز؛ معمولاً پوچ است، گاهی $0.03 یا $0.05 می‌بری.')
# (d) Remove the claimBonus flow + its flag.
lines = [l for l in lines if 'bonusClaimed' not in l]
cb_start = find(lambda l: '/* ---------- daily bonus ---------- */' in l)
cb_end = find(lambda l: '/* ---------- dice pips' in l, cb_start)
del lines[cb_start:cb_end]
# (e) Replace the client-side wheel (always wins) with the server-side one.
w_start = find(lambda l: '/* ---------- spin wheel ---------- */' in l)
w_end = find(lambda l: '/* ================= CARDS ================= */' in l, w_start)
wheel_js = open(TOOLS + '/wheel-client.js', encoding='utf-8').read()
lines[w_start:w_end] = [wheel_js]
# (f) Insufficient-balance toasts no longer mention the daily bonus.
for i, l in enumerate(lines):
    if 'یا جایزه روزانه بگیر' in l:
        lines[i] = l.replace('؛ شرط کوچکتری انتخاب کن یا جایزه روزانه بگیر', '؛ شرط کوچکتری انتخاب کن')

# 7. Admin entry button in the profile view (hidden unless the server
# says the user is an admin; the poker client JS toggles it).
p = find(lambda l: 'id="view-profile"' in l)
p_end = find(lambda l: l.strip() == '</section>', p)
lines.insert(p_end, '          <button class="btn gold hidden" type="button" id="adminEntryBtn" style="margin-top:14px">🛠 پنل مدیریت</button>\n')

open(OUT, 'w', encoding='utf-8').write(''.join(lines))

# Sanity checks: no trace of the old bot poker may remain.
out = ''.join(lines)
for bad in ['PK_NAMES', 'pkBotAct', 'pkBotStrength',
          'claimBonus', 'bonusClaimed', 'data-bonus-btn', 'جایزه روزانه',
          'WHEEL_PRIZES = [50, 25, 150', 'ndStatus', 'nardiRollBtn', 'data:audio/mpeg', 'PLO_SND_FILES']:
    assert bad not in out, 'leftover: ' + bad
for good in ["Hold'em", 'پوکر هولدم', 'plo-table', 'pokerTableList', 'initData', 'WebSocket', 'view-admin', 'adminEntryBtn',
             'PLO_SND', 'pokerSettings', 'pkRenderTable',
             'penalty', 'view-penalty', 'penCanvas', 'penResult', 'PenScene', 'penJoin', 'penalty_choose',
             'race', 'view-race', 'raceCanvas', 'raceGas', 'raceJoin', 'race_input', 'RACE_SND', 'raceCountdown',
             'view-nardi', 'NardiEngine', 'bgBoard', 'bgStartBtn', 'bgMainBtn', 'bgDoubleBtn',
             'view-hokm', 'hkTable', 'hkLobby', 'hkQuickJoin', 'hkRulesModal', 'hkTrumpFx', 'hkSndBtn', 'hkSlap', 'hkAceRace', 'hkExitModal']:
    assert good in out, 'missing: ' + good
print('transform OK:', OUT, len(lines), 'lines')

# 8. v6 shell polish (header, glass tab bar, connection indicator, real
# stats/feed, illustrated covers, reconnect hardening, XSS escapes).
# Applied as a post-build patch on the BUILT file: the patch edits the
# template's own code (hero copy, fake win feed, profile stats), so it
# cannot live in tools/*.js. Running it here keeps ONE build command
# producing the full client — a plain transform.py run can never
# silently drop the shell again. The patch asserts every anchor and
# exits non-zero if the page changed, so a stale patch fails loudly.
import subprocess
r = subprocess.run([sys.executable, TOOLS + '/patch_shell_v6.py'])
if r.returncode != 0:
    raise SystemExit('shell patch failed')
patched = open(OUT, encoding='utf-8').read()
for good in ['shell polish v6', 'shellBump', 'shellRenderFeed', 'net-dot', 'netBanner',
             'art-pen', 'art-race', 'stRate', 'shellNet', 'raceEsc', 'shellRenderStats']:
    assert good in patched, 'shell patch missing: ' + good
for bad in ['FEED_PLAYERS', 'FEED_GAMES', 'جایزه روزانه', 'claimBonus']:
    assert bad not in patched, 'shell patch leftover: ' + bad
print('shell patch OK:', OUT, len(patched), 'bytes')

# 9. v8 lobby/brand redesign (black + neon green, Noto fonts, vector posters,
# hexagon logo, real Telegram profile, carousel). Runs LAST, after the v6
# shell patch. Same post-build-patch reasoning as step 8.
# NOTE on 'جایزه روزانه': step 8 asserts it is absent (the old 250-coin claim
# button is gone for good). Step 9 reintroduces the WORDS as a navigation
# button in the new ledger — data-goto="bonus" opens the wheel tab only, it
# grants no coins. The claim flow itself stays absent: claimBonus and
# changeBalance(250 are asserted below. Do NOT re-add a 'جایزه روزانه'
# absence check here — it would fail by design.
r = subprocess.run([sys.executable, TOOLS + '/patch_shell_v8.py'])
if r.returncode != 0:
    raise SystemExit('shell v8 patch failed')
patched = open(OUT, encoding='utf-8').read()
for good in ['shell v8', 'brand8', 'hero8', 'poster p-poker', 'poster p-race',
             'shellAvatar', 'shellProfile', 'tgChip', 'BLACKBET', 'note8']:
    assert good in patched, 'shell v8 patch missing: ' + good
for bad in ['FEED_PLAYERS', 'FEED_GAMES', 'claimBonus', 'changeBalance(250', 'RTP']:
    assert bad not in patched, 'shell v8 patch leftover: ' + bad
print('shell v8 patch OK:', OUT, len(patched), 'bytes')

# 10. v9 shell sound, cinematic entry, in-game unification, result FX
# (shell sounds via SHELLSND, intro on game entry, poster banners in the
# penalty/race/poker lobbies, confetti + count-up on result screens).
# Runs after v8. Same post-build-patch reasoning as steps 8-9; the patch
# is portable (paths from __file__) and asserts every anchor.
# Integration fixes (2026-12-05): the intro-skip bug is fixed in
# tools/shell-fx.js (the document capture handler used to swallow the
# click before #intro's own handler could run), and the draw styling in
# tools/shell-v9.css (a draw is neutral, not green).
r = subprocess.run([sys.executable, TOOLS + '/patch_shell_v9.py'])
if r.returncode != 0:
    raise SystemExit('shell v9 patch failed')
patched = open(OUT, encoding='utf-8').read()
for good in ['shell v9', 'SHELLSND', 'sndBtn', 'swSound', 'swIntro',
             'poster p-penalty', 'introPoster', 'race-res-card.draw']:
    assert good in patched, 'shell v9 patch missing: ' + good
for bad in ['claimBonus', 'changeBalance(250', 'RTP']:
    assert bad not in patched, 'shell v9 patch leftover: ' + bad
print('shell v9 patch OK:', OUT, len(patched), 'bytes')

# 11. v10 tables, levels/badges, skeletons, number format, a11y.
# (Graphite/neon poker table, Hokm/Crash/Nardi lobby unification, levels
# and badges derived ONLY from real server stats, skeleton placeholders
# until first server data, $1,234.56 money formatting, 44px touch
# targets scoped to lobby/local-game buttons.) Runs last, after v9.
# Integration fixes (2026-12-05): the RTP removal in patch_shell_v10.py
# is conditional (step 9 already stripped the tag); the wallet skeleton
# selector covers span#walletBalance; the dead .pos/.neg rules were
# removed (P&L colouring already lives in shell.js + shell-polish.css);
# the 44px rule is scoped so it cannot stretch the poker table or the
# admin panel.
r = subprocess.run([sys.executable, TOOLS + '/patch_shell_v10.py'])
if r.returncode != 0:
    raise SystemExit('shell v10 patch failed')
patched = open(OUT, encoding='utf-8').read()
for good in ['shell v10', 'badgeGrid', 'lvlHex', 'lvlNum', 'lvlRank',
             'walletBalance']:
    assert good in patched, 'shell v10 patch missing: ' + good
for bad in ['claimBonus', 'changeBalance(250', 'RTP']:
    assert bad not in patched, 'shell v10 patch leftover: ' + bad
# fcdfe0d fixes must survive the whole chain (avatar hardening + the
# ~14px alignment shift + the duplicate wallet $):
for good in ['overflow-x:clip', 'naturalWidth']:
    assert good in patched, 'fcdfe0d fix lost: ' + good
assert '<small>$</small>' not in patched, 'fcdfe0d fix lost: duplicate wallet $'
print('shell v10 patch OK:', OUT, len(patched), 'bytes')

# 12. Trading Race (binary options on real BTC): client sources in
# tools/trade-client.{html,css,js} embedded verbatim + lobby tile / view
# registration / intro entry / WS dispatch. Runs last, after v10.
r = subprocess.run([sys.executable, TOOLS + '/patch_trade.py'])
if r.returncode != 0:
    raise SystemExit('trade patch failed')
patched = open(OUT, encoding='utf-8').read()
for good in ['id="view-trade"', 'window.tradeOnWs', 'data-goto="trade"', 'trChart']:
    assert good in patched, 'trade patch missing: ' + good
print('trade patch OK:', OUT, len(patched), 'bytes')
