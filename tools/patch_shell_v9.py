#!/usr/bin/env python3
"""v9: shell sound, cinematic entry, in-game unification, result FX.
Run after patch_shell_v8.py. One-off, guarded by a marker."""
import os
import sys
# Portable paths (made 2026-12-05 during the v10 integration): resolve from
# __file__, never from cwd — the v8 patch pattern. The shipped version used
# relative 'public/...' / 'tools/...' and only worked from the repo root.
TOOLS = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(TOOLS)
PAGE = os.path.join(ROOT, 'public', 'casino-mini-app.html')
s = open(PAGE, encoding='utf-8').read()
if 'shell v9' in s: sys.exit('already applied')
css = open(os.path.join(TOOLS, 'shell-v9.css'), encoding='utf-8').read()
fx = open(os.path.join(TOOLS, 'shell-fx.js'), encoding='utf-8').read()
def must(a): assert a in s, 'anchor missing: ' + a[:70]
i = s.rindex('</style>', 0, s.index('<body'))
s = s[:i] + '/* shell v9 */\n' + css + s[i:]
# lobby posters instead of emoji
a = '<div class="pen-lobby-hero">⚽</div>'; must(a)
s = s.replace(a, '<div class="pen-lobby-hero"><span class="poster p-penalty"></span></div>')
a = '<div class="race-hero-ico">🏁</div>'; must(a)
s = s.replace(a, '<span class="poster p-race"></span>')
a = '<div class="suits" aria-hidden="true">♠♥♦♣</div>'; must(a)
s = s.replace(a, '<span class="poster p-poker"></span>')
# sound button in the lobby brand strip
a = '<span class="live"><i></i>آنلاین</span>'; must(a)
s = s.replace(a, '<button class="snd-btn" id="sndBtn" type="button" aria-label="صدا"></button>' + a, 1)
# profile switches
a = '<button class="btn gold hidden" type="button" id="adminEntryBtn"'; must(a)
sets = ('<div class="set8"><div class="row"><div><b>صدای برنامه</b><small>صدای دکمه‌ها، واریز و ورود به بازی</small></div><button class="sw" id="swSound" type="button" role="switch" aria-checked="true" aria-label="صدای برنامه"></button></div>'
        '<div class="row"><div><b>ورود سینمایی</b><small>انیمیشن کوتاه هنگام باز کردن بازی</small></div><button class="sw" id="swIntro" type="button" role="switch" aria-checked="true" aria-label="ورود سینمایی"></button></div></div>\n          ')
s = s.replace(a, sets + a, 1)
j = s.rindex('</body>')
s = s[:j] + '<script>\n/* shell v9 */\n' + fx + '\n</script>\n' + s[j:]
open(PAGE, 'w', encoding='utf-8').write(s)
print('ok')
