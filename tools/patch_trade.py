#!/usr/bin/env python3
"""Embed the Trading Race (binary options) client into the built page.

Same post-build-patch reasoning as patch_shell_v6/v8/v9/v10: the trade
client sources live in tools/trade-client.{html,css,js} and are inserted
verbatim, plus the small shell hooks a new game needs (lobby tile, view
registration, intro entry, WS dispatch). Idempotent: if the page already
contains the trade view, it verifies the verbatim blocks and exits.
Every anchor is asserted so a changed page fails loudly.
"""
import os
import sys

TOOLS = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(TOOLS, '..', 'public', 'casino-mini-app.html')

html = open(OUT, encoding='utf-8').read()
css = open(os.path.join(TOOLS, 'trade-client.css'), encoding='utf-8').read()
section = open(os.path.join(TOOLS, 'trade-client.html'), encoding='utf-8').read()
js = open(os.path.join(TOOLS, 'trade-client.js'), encoding='utf-8').read()

if 'id="view-trade"' in html:
    for name, block in [('css', css), ('html', section), ('js', js)]:
        assert block in html, 'trade %s block not verbatim in page' % name
    print('trade patch already applied:', OUT)
    sys.exit(0)


def sub_once(old, new, what):
    global html
    assert html.count(old) == 1, 'anchor not unique/found: %s (%d)' % (what, html.count(old))
    html = html.replace(old, new, 1)


# 1. Game CSS, right before the lobby stylesheet (scoped under #view-trade).
sub_once('      /* ---------- raika-style lobby ---------- */',
         css + '\n      /* ---------- raika-style lobby ---------- */', 'css marker')

# 2. Lobby poster art (indigo arena, amber candles, up/down arrows).
poster = (
    '.poster.p-trade{background-image:url("data:image/svg+xml,'
    '%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 400 400%22 preserveAspectRatio=%22xMidYMid slice%22%3E'
    '%3Cdefs%3E%3CradialGradient id=%22bg%22 cx=%2250%25%22 cy=%2258%25%22 r=%2275%25%22%3E'
    '%3Cstop offset=%220%22 stop-color=%22%23ffb340%22 stop-opacity=%22.32%22/%3E'
    '%3Cstop offset=%22.55%22 stop-color=%22%237c5cff%22 stop-opacity=%22.10%22/%3E'
    '%3Cstop offset=%221%22 stop-color=%22%23000%22 stop-opacity=%220%22/%3E%3C/radialGradient%3E'
    '%3ClinearGradient id=%22up%22 x1=%220%22 y1=%221%22 x2=%220%22 y2=%220%22%3E'
    '%3Cstop offset=%220%22 stop-color=%22%2310b981%22/%3E%3Cstop offset=%221%22 stop-color=%22%2334f5c5%22/%3E%3C/linearGradient%3E'
    '%3ClinearGradient id=%22dn%22 x1=%220%22 y1=%220%22 x2=%220%22 y2=%221%22%3E'
    '%3Cstop offset=%220%22 stop-color=%22%23ff5c7a%22/%3E%3Cstop offset=%221%22 stop-color=%22%23c9184a%22/%3E%3C/linearGradient%3E%3C/defs%3E'
    '%3Crect width=%22400%22 height=%22400%22 fill=%22%23070a1e%22/%3E'
    '%3Crect width=%22400%22 height=%22400%22 fill=%22url(%23bg)%22/%3E'
    '%3Cg stroke=%22%23a5b4fc%22 stroke-opacity=%22.14%22%3E'
    '%3Cline x1=%220%22 y1=%22100%22 x2=%22400%22 y2=%22100%22/%3E%3Cline x1=%220%22 y1=%22200%22 x2=%22400%22 y2=%22200%22/%3E'
    '%3Cline x1=%220%22 y1=%22300%22 x2=%22400%22 y2=%22300%22/%3E%3C/g%3E'
    '%3Cg stroke-width=%226%22 stroke-linecap=%22round%22%3E'
    '%3Cline x1=%2285%22 y1=%22230%22 x2=%2285%22 y2=%22320%22 stroke=%22%23ff5c7a%22/%3E'
    '%3Cline x1=%22155%22 y1=%22180%22 x2=%22155%22 y2=%22290%22 stroke=%22%2334f5c5%22/%3E'
    '%3Cline x1=%22225%22 y1=%22130%22 x2=%22225%22 y2=%22240%22 stroke=%22%2334f5c5%22/%3E'
    '%3Cline x1=%22295%22 y1=%2290%22 x2=%22295%22 y2=%22190%22 stroke=%22%23ffb340%22/%3E%3C/g%3E'
    '%3Crect x=%2262%22 y=%22250%22 width=%2246%22 height=%2252%22 rx=%229%22 fill=%22url(%23dn)%22/%3E'
    '%3Crect x=%22132%22 y=%22200%22 width=%2246%22 height=%2264%22 rx=%229%22 fill=%22url(%23up)%22/%3E'
    '%3Crect x=%22202%22 y=%22150%22 width=%2246%22 height=%2264%22 rx=%229%22 fill=%22url(%23up)%22/%3E'
    '%3Crect x=%22272%22 y=%22108%22 width=%2246%22 height=%2260%22 rx=%229%22 fill=%22%23ffb340%22/%3E'
    '%3Cpath d=%22M295,58 L322,96 H268Z%22 fill=%22%23ffb340%22/%3E'
    '%3Ccircle cx=%22340%22 cy=%2270%22 r=%2230%22 fill=%22none%22 stroke=%22%23ffb340%22 stroke-width=%225%22/%3E'
    '%3Ctext x=%22340%22 y=%2282%22 font-size=%2234%22 font-weight=%22900%22 fill=%22%23ffb340%22 text-anchor=%22middle%22 font-family=%22sans-serif%22%3E%E2%82%BF%3C/text%3E'
    '%3C/svg%3E")}\n'
)
sub_once('/* ===== shell v8 — black + neon green ===== */',
         poster + '/* ===== shell v8 — black + neon green ===== */', 'poster anchor')

# 3. Lobby tile (after backgammon, before the grid closes).
tile = ('<button class="tile" type="button" data-goto="trade" data-cat="original popular" '
        'data-name="مسابقه ترید باینری آپشن بیت کوین trade binary btc">'
        '<span class="poster p-trade"></span><span class="top"><span class="stake">$0.10</span></span>'
        '<span class="tbody"><h3>مسابقه ترید</h3><span class="prov">باینری آپشن · اولین ۳ امتیاز</span></span></button>')
sub_once('<span class="prov">با کامپیوتر</span></span></button></div>',
         '<span class="prov">با کامپیوتر</span></span></button>' + tile + '</div>', 'tiles grid')

# 4. View registration + cinematic intro entry.
sub_once('var GAMES = ["hokm", "crash", "poker", "nardi", "penalty", "race"];',
         'var GAMES = ["hokm", "crash", "poker", "nardi", "penalty", "race", "trade"];', 'GAMES array')
sub_once('    nardi:   { t: "تخته‌نرد",     s: "تاس را بینداز" }',
         '    nardi:   { t: "تخته‌نرد",     s: "تاس را بینداز" },\n'
         '    trade:   { t: "مسابقه ترید",  s: "بالا یا پایین؟ اولین ۳ امتیاز همه‌چیز را می‌برد" }', 'intro games')

# 5. WS dispatch: trade client listens on the same socket as poker/nardi.
sub_once("if (typeof window.nardiOnWs === 'function') { try { window.nardiOnWs(m); } catch (e) { console.error('nardi ws', e); } }",
         "if (typeof window.nardiOnWs === 'function') { try { window.nardiOnWs(m); } catch (e) { console.error('nardi ws', e); } }\n"
         "          if (typeof window.tradeOnWs === 'function') { try { window.tradeOnWs(m); } catch (e) { console.error('trade ws', e); } }",
         'ws dispatch')

# 6. Game section before </main>, client JS before </body>.
sub_once('      </main>', section + '\n      </main>', '</main>')
sub_once('</body>', '    <script>\n' + js + '    </script>\n</body>', '</body>')

open(OUT, 'w', encoding='utf-8').write(html)
for good in ['id="view-trade"', 'window.tradeOnWs', 'data-goto="trade"', 'poster p-trade', 'trChart', 'min-width:1px']:
    assert good in html, 'trade patch missing: ' + good
assert 'min-width:38px' not in html, 'compact-card threshold came back'
print('trade patch OK:', OUT, len(html), 'bytes')
