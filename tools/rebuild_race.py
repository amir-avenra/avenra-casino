#!/usr/bin/env python3
"""Re-inject the race game (CSS, HTML, JS) into public/casino-mini-app.html
from tools/race-client.{css,html,js} + tools/race-sound.js. Idempotent.
Usage: python3 tools/rebuild_race.py   (run from the project root)"""
import re, sys
PAGE = 'public/casino-mini-app.html'
rd = lambda p: open(p, encoding='utf-8').read()
L = rd(PAGE).splitlines(keepends=True)
def find(pred, start=0):
    for i in range(start, len(L)):
        if pred(L[i]): return i
    sys.exit('marker not found')

# CSS: from the "Car race" comment to the backgammon CSS marker.
c0 = find(lambda l: l.startswith('/* ===== Car race'))
c1 = find(lambda l: '/* ---------- backgammon ---------- */' in l, c0)
L[c0:c1] = [rd('tools/race-client.css')]
# HTML: GAME: RACE .. GAME: BACKGAMMON
h0 = find(lambda l: 'GAME: RACE' in l)
h1 = find(lambda l: 'GAME: BACKGAMMON' in l, h0)
L[h0:h1] = [rd('tools/race-client.html')]
# JS: the script block that holds the race sound engine.
s0 = find(lambda l: 'RACE SOUND ENGINE' in l)
while '<script>' not in L[s0]: s0 -= 1
s1 = find(lambda l: '</script>' in l, s0)
L[s0 + 1:s1] = [rd('tools/race-sound.js') + '\n' + rd('tools/race-client.js')]
open(PAGE, 'w', encoding='utf-8').write(''.join(L))
print('race injected')
