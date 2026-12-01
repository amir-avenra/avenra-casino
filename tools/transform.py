#!/usr/bin/env python3
"""Build public/casino-mini-app.html from the original single file:
- replace ONLY the poker game (tile, CSS, HTML section, JS) with the
  online PLO5 version; Hokm, Crash, Backgammon and the rest are untouched.
"""
import sys

SRC = '/home/hatch/workspace/user/files/casino-mini-app.html'
OUT = '/home/hatch/workspace/casino-server/public/casino-mini-app.html'
TOOLS = '/home/hatch/workspace/casino-server/tools'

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

# 2. Lobby tile: Hold'em -> PLO5 online.
for i, l in enumerate(lines):
    if 'data-name="پوکر هولدم poker"' in l:
        lines[i] = l.replace('پوکر هولدم poker', 'پوکر PLO5 آنلاین poker')
    if '<span class="play-badge">هولدم</span>' in l:
        lines[i] = l.replace('هولدم', 'آنلاین · PLO5')
    if l.strip() == '<h3>پوکر هولدم</h3>':
        lines[i] = l.replace('پوکر هولدم', 'پوکر PLO5 — آنلاین')
    if 'کارتی · مقابل سه حریف' in l:
        lines[i] = l.replace('کارتی · مقابل سه حریف', 'کارتی · آنلاین با بازیکن‌های واقعی')
    if 'بلایند، فلاپ، ترن و ریور؛ با چیپ‌هایی که با سکه می‌خری.' in l:
        lines[i] = l.replace(
            'بلایند، فلاپ، ترن و ریور؛ با چیپ‌هایی که با سکه می‌خری.',
            'اوماها ۵ کارته؛ با بازیکن‌های واقعی، با چیپ‌هایی که با سکه می‌خری.')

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

# 4b. HTML penalty section -> new HTML.
pen_h_start = find(lambda l: 'GAME: PENALTY' in l)
pen_h_end = find(lambda l: 'GAME: BACKGAMMON' in l, pen_h_start)
pen_html = open(TOOLS + '/penalty-client.html', encoding='utf-8').read()
replace_range(pen_h_start, pen_h_end, pen_html)

# 4c. Penalty CSS: appended right after the poker CSS block.
pen_css = open(TOOLS + '/penalty-client.css', encoding='utf-8').read()
css_end2 = find(lambda l: '/* ---------- backgammon ---------- */' in l, css_start)
lines.insert(css_end2, pen_css)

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

# 5b. Penalty JS: a new script block right after the poker JS block.
# (replace_range above collapsed the poker block to one element at
# js_start, so the insert point is js_start + 1, not the stale js_end.)
pen_js = open(TOOLS + '/penalty-client.js', encoding='utf-8').read()
lines.insert(js_start + 1, '    <script>\n' + pen_js + '    </script>\n')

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

# 7. Other Hold'em references: a category label and the games catalog entry.
for i, l in enumerate(lines):
    if '<small>حکم و پوکر هولدم</small>' in l:
        lines[i] = l.replace('پوکر هولدم', 'پوکر PLO5')
    if '{ n: "پوکر هولدم"' in l:
        lines[i] = l.replace('{ n: "پوکر هولدم"', '{ n: "پوکر PLO5 — آنلاین"')

open(OUT, 'w', encoding='utf-8').write(''.join(lines))

# Sanity checks: no trace of the old bot poker may remain.
out = ''.join(lines)
for bad in ["Texas Hold'em", 'پوکر هولدم', 'PK_NAMES', 'pkBotAct', 'pkBotStrength',
          'claimBonus', 'bonusClaimed', 'data-bonus-btn', 'جایزه روزانه',
          'WHEEL_PRIZES = [50, 25, 150', 'data:audio/mpeg', 'PLO_SND_FILES']:
    assert bad not in out, 'leftover: ' + bad
for good in ['PLO5', 'plo-table', 'pokerTableList', 'initData', 'WebSocket', 'view-admin', 'adminEntryBtn',
             'PLO_SND', 'pokerSettings', 'pkRenderTable',
             'penalty', 'view-penalty', 'penGoal', 'penKeeper', 'penBall', 'penJoin', 'penalty_choose']:
    assert good in out, 'missing: ' + good
print('transform OK:', OUT, len(lines), 'lines')
