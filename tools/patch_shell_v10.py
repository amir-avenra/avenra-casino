#!/usr/bin/env python3
"""v10: tables, game lobbies, level & badges, skeletons, number format, a11y.
Run after patch_shell_v9.py. One-off, guarded by a marker."""
import os
import sys
# Portable paths (made 2026-12-05 during the v10 integration): resolve from
# __file__, never from cwd — the v8 patch pattern. The shipped version used
# relative 'public/...' / 'tools/...' and only worked from the repo root.
TOOLS = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(TOOLS)
PAGE = os.path.join(ROOT, 'public', 'casino-mini-app.html')
s = open(PAGE, encoding='utf-8').read()
if 'shell v10' in s: sys.exit('already applied')
css = open(os.path.join(TOOLS, 'shell-v10.css'), encoding='utf-8').read()
js = open(os.path.join(TOOLS, 'shell-lvl.js'), encoding='utf-8').read()
def must(a): assert a in s, 'anchor missing: ' + a[:70]
i = s.rindex('</style>', 0, s.index('<body'))
s = s[:i] + '/* shell v10 */\n' + css + s[i:]
# level mini hex in the header
a = '<div class="profile-chip">'; must(a)
s = s.replace(a, a + '\n          <span class="lvl-hex" id="lvlHex" title="سطح">1</span>', 1)
# level card (before the switches) and badges (before the honest note)
a = '<div class="set8">'; must(a)
lvl = ('<section class="lvl" aria-label="سطح"><div class="hx" id="lvlNum">1</div><div class="bd"><div class="rk" id="lvlRank">تازه‌وارد</div>'
       '<div class="sm" id="lvlSub">—</div><div class="bar" role="progressbar" aria-label="پیشرفت سطح"><i id="lvlBar"></i></div><div class="xp" id="lvlXp">0 / 25 XP</div></div></section>\n          ')
s = s.replace(a, lvl + a, 1)
a = '<p class="stat-note">'; must(a)
s = s.replace(a, '<h2 class="sec-title">نشان‌ها</h2><div class="badges" id="badgeGrid"></div>\n          ' + a, 1)
# honesty: drop the unverified RTP claim on the crash game — but only if
# it is still there: our step 9 (patch_shell_v8.py) already stripped it
# from the built file, so asserting its presence would die on our tree.
# (Made conditional 2026-12-05 during the v10 integration.)
a = '<span class="tag dim">RTP 97%</span>'
if a in s: s = s.replace(a, '', 1)
# crash canvas: neon palette
for old, new in (('"rgba(125,184,255,.10)"', '"rgba(43,255,136,.10)"'), ('"rgba(47,140,255,.16)"', '"rgba(43,255,136,.16)"'),
                 ('"#ff7b72" : "#4da3ff"', '"#ff5b8a" : "#2bff88"'), ('"#ff7b72" : "#a9cdff"', '"#ff5b8a" : "#d6fff0"')):
    must(old); s = s.replace(old, new, 1)
j = s.rindex('</body>')
s = s[:j] + '<script>\n/* shell v10 */\n' + js + '\n</script>\n' + s[j:]
open(PAGE, 'w', encoding='utf-8').write(s)
print('ok')
