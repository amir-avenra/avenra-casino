#!/usr/bin/env python3
"""v8 artwork: neon-noir posters (400x400, focal subject in the centre so the
same art crops cleanly to a 4:5 card and a 16:10 hero), the brand mark, and
the tab icon set. Output: tools/art8.json (posters as data-URI CSS, logo/icons
as inline SVG strings)."""
import json, urllib.parse, math

G='#2bff88'; T='#00e5c3'; HOT='#ff2e6d'; GOLD='#ffc94d'; CY='#35e0ff'; OR='#ff8a3d'
SPADE='M0,-26 C0,-26 26,-6 26,10 a13,13 0 0 1 -24,6.5 c.4,9 3,15 8,21 h-20 c5,-6 7.6,-12 8,-21 A13,13 0 0 1 -26,10 C-26,-6 0,-26 0,-26Z'
HEART='M0,-8 C-14,-26 -34,-6 0,24 C34,-6 14,-26 0,-8Z'
DIAM='M0,-28 L20,0 L0,28 L-20,0Z'

def wrap(body, glow, extra=''):
    return ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400" preserveAspectRatio="xMidYMid slice">'
      '<defs>'
      '<radialGradient id="bg" cx="50%%" cy="58%%" r="75%%"><stop offset="0" stop-color="%s" stop-opacity=".30"/><stop offset=".55" stop-color="%s" stop-opacity=".06"/><stop offset="1" stop-color="#000" stop-opacity="0"/></radialGradient>'
      '<filter id="g" x="-60%%" y="-60%%" width="220%%" height="220%%"><feGaussianBlur stdDeviation="5" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>'
      '<filter id="G" x="-80%%" y="-80%%" width="260%%" height="260%%"><feGaussianBlur stdDeviation="12"/></filter>'
      '<linearGradient id="card" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#12201b"/><stop offset="1" stop-color="#070d0b"/></linearGradient>'
      '%s</defs>'
      '<rect width="400" height="400" fill="#04070a"/><rect width="400" height="400" fill="url(#bg)"/>'
      '%s</svg>') % (glow, glow, extra, body)

def card(x, y, rot, glyph, col, scale=1, stroke_op=1):
    return ('<g transform="translate(%d %d) rotate(%d)" filter="url(#g)">'
      '<rect x="-46" y="-66" width="92" height="132" rx="11" fill="url(#card)" stroke="%s" stroke-opacity="%s" stroke-width="2"/>'
      '<g transform="scale(%s)" fill="%s"><path d="%s"/></g>'
      '<g transform="translate(-31 -48) scale(.34)" fill="%s"><path d="%s"/></g>'
      '<g transform="translate(31 48) rotate(180) scale(.34)" fill="%s"><path d="%s"/></g>'
      '</g>') % (x, y, rot, col, stroke_op, scale, col, glyph, col, glyph, col, glyph)

def chip(x, y, col):
    s = ''
    for i in range(4):
        yy = y - i*9
        s += ('<path d="M%d,%d v8 a34,11 0 0 0 68,0 v-8" fill="#0a1511" stroke="%s" stroke-opacity=".7" stroke-width="1.5"/>' % (x-34, yy, col))
        s += '<ellipse cx="%d" cy="%d" rx="34" ry="11" fill="#0d1d17" stroke="%s" stroke-width="2"/>' % (x, yy, col)
        s += '<ellipse cx="%d" cy="%d" rx="20" ry="6" fill="none" stroke="%s" stroke-opacity=".55" stroke-dasharray="4 5"/>' % (x, yy, col)
    return '<g filter="url(#g)">%s</g>' % s

def poker():
    b = ('<g stroke="%s" stroke-opacity=".12" fill="none"><ellipse cx="200" cy="310" rx="190" ry="70"/><ellipse cx="200" cy="310" rx="140" ry="48"/></g>' % G)
    b += card(138, 205, -24, HEART, HOT, 1.0, .9) + card(262, 205, 24, DIAM, GOLD, 1.0, .9) + card(200, 190, 0, SPADE, G, 1.15)
    b += chip(92, 332, G) + chip(312, 340, T)
    b += '<g fill="%s" opacity=".8"><circle cx="70" cy="90" r="2"/><circle cx="330" cy="70" r="3"/><circle cx="352" cy="150" r="1.6"/><circle cx="48" cy="170" r="1.6"/></g>' % G
    return wrap(b, G)

def penalty():
    L = '#e9fff2'
    b = '<polygon points="200,0 20,400 380,400" fill="url(#cone)" />'
    ex = '<linearGradient id="cone" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#cfffe4" stop-opacity=".16"/><stop offset="1" stop-color="#cfffe4" stop-opacity="0"/></linearGradient><linearGradient id="trail" x1="0" y1="1" x2="1" y2="0"><stop offset="0" stop-color="#b6ff3c" stop-opacity="0"/><stop offset="1" stop-color="#b6ff3c"/></linearGradient><radialGradient id="ball" cx="35%" cy="30%" r="75%"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#9fb3aa"/></radialGradient>'
    # net: back plane grid + perspective connectors
    b += '<g stroke="%s" stroke-opacity=".22" stroke-width="1">' % L
    for i in range(0, 9):
        x = 140 + i*15
        b += '<line x1="%d" y1="128" x2="%d" y2="204"/>' % (x, x)
    for j in range(0, 6):
        y = 128 + j*15.2
        b += '<line x1="140" y1="%.1f" x2="260" y2="%.1f"/>' % (y, y)
    b += '<line x1="104" y1="104" x2="140" y2="128"/><line x1="296" y1="104" x2="260" y2="128"/><line x1="104" y1="226" x2="140" y2="204"/><line x1="296" y1="226" x2="260" y2="204"/></g>'
    b += '<g fill="none" stroke="%s" stroke-width="6" stroke-linecap="round" filter="url(#g)"><path d="M104,226 V104 H296 V226"/></g>' % L
    b += '<ellipse cx="200" cy="322" rx="150" ry="34" fill="none" stroke="#b6ff3c" stroke-opacity=".25"/><path d="M60,400 Q200,300 340,400" fill="none" stroke="#b6ff3c" stroke-opacity=".18"/>'
    b += '<path d="M200,310 C225,250 262,190 278,140" fill="none" stroke="url(#trail)" stroke-width="5" stroke-linecap="round" stroke-dasharray="2 9" filter="url(#g)"/>'
    b += '<circle cx="278" cy="140" r="7" fill="none" stroke="#b6ff3c" stroke-width="2" filter="url(#g)"/>'
    b += ('<g filter="url(#g)"><circle cx="200" cy="316" r="24" fill="url(#ball)"/>'
          '<polygon points="200,303 211,311 207,324 193,324 189,311" fill="#0b1411"/>'
          '<g stroke="#0b1411" stroke-width="2"><line x1="200" y1="303" x2="200" y2="293"/><line x1="211" y1="311" x2="221" y2="307"/><line x1="207" y1="324" x2="214" y2="332"/><line x1="193" y1="324" x2="186" y2="332"/><line x1="189" y1="311" x2="179" y2="307"/></g></g>')
    return wrap(b, '#b6ff3c', ex)

def race():
    vp = (200, 140)
    b = '<ellipse cx="200" cy="140" rx="230" ry="34" fill="%s" opacity=".22" filter="url(#G)"/>' % HOT
    b += '<g stroke="%s" stroke-opacity=".28" stroke-width="1.2">' % CY
    for a in range(-80, 81, 10):
        x = 200 + math.tan(math.radians(a)) * 330
        b += '<line x1="200" y1="140" x2="%.1f" y2="400"/>' % x
    b += '</g>'
    b += '<path d="M200,140 L-40,400 L440,400Z" fill="#070b10" opacity=".85"/>'
    b += '<g fill="none" stroke-linecap="round" filter="url(#g)"><path d="M200,140 L-20,400" stroke="%s" stroke-width="3"/><path d="M200,140 L420,400" stroke="%s" stroke-width="3"/></g>' % (CY, HOT)
    for i in range(6):
        t0 = (i/6.0)**1.7; t1 = t0 + .09*(1+ i*.5)/3
        y0 = 140 + 260*t0; y1 = 140 + 260*min(t1, 1)
        w0 = 1 + 7*t0; w1 = 1 + 7*min(t1, 1)
        b += '<polygon points="%.1f,%.1f %.1f,%.1f %.1f,%.1f %.1f,%.1f" fill="#e9fff2" opacity=".9"/>' % (200-w0, y0, 200+w0, y0, 200+w1, y1, 200-w1, y1)
    # lead car (far) and our car (near)
    def car(cx, cy, s, c):
        return ('<g transform="translate(%d %d) scale(%.2f)" filter="url(#g)">'
          '<path d="M-44,10 L-38,-22 Q-34,-34 -20,-36 H20 Q34,-34 38,-22 L44,10 Q46,24 34,26 H-34 Q-46,24 -44,10Z" fill="#0b1117" stroke="%s" stroke-width="2.4"/>'
          '<path d="M-26,-26 H26 L30,-8 H-30Z" fill="#05080c" stroke="%s" stroke-opacity=".5"/>'
          '<rect x="-40" y="2" width="22" height="8" rx="3" fill="%s"/><rect x="18" y="2" width="22" height="8" rx="3" fill="%s"/>'
          '<rect x="-14" y="14" width="28" height="5" rx="2" fill="%s" opacity=".7"/></g>') % (cx, cy, s, c, c, HOT, HOT, HOT)
    b += car(214, 228, .42, '#6a7f8c')
    b += car(184, 322, 1.0, G)
    b += '<g stroke="%s" stroke-width="2" stroke-linecap="round" opacity=".5"><line x1="36" y1="300" x2="70" y2="318"/><line x1="26" y1="340" x2="66" y2="352"/><line x1="364" y1="300" x2="330" y2="318"/><line x1="374" y1="340" x2="334" y2="352"/></g>' % CY
    return wrap(b, HOT)

def hokm():
    b = '<g stroke="%s" stroke-opacity=".14">' % GOLD
    for a in range(0, 360, 15):
        r = math.radians(a)
        b += '<line x1="200" y1="200" x2="%.1f" y2="%.1f"/>' % (200+300*math.cos(r), 200+300*math.sin(r))
    b += '</g>'
    hexa = ' '.join('%.1f,%.1f' % (200+112*math.cos(math.radians(60*i-90)), 205+112*math.sin(math.radians(60*i-90))) for i in range(6))
    hex2 = ' '.join('%.1f,%.1f' % (200+92*math.cos(math.radians(60*i-90)), 205+92*math.sin(math.radians(60*i-90))) for i in range(6))
    b += '<polygon points="%s" fill="#060a09" fill-opacity=".85" stroke="%s" stroke-width="3" filter="url(#g)"/>' % (hexa, GOLD)
    b += '<polygon points="%s" fill="none" stroke="%s" stroke-opacity=".4"/>' % (hex2, GOLD)
    b += '<g transform="translate(200 238) scale(1.7)" fill="%s" filter="url(#g)"><path d="%s"/></g>' % (GOLD, SPADE)
    b += ('<g transform="translate(200 160)" filter="url(#g)"><path d="M-40,18 L-44,-14 L-22,2 L0,-26 L22,2 L44,-14 L40,18Z" fill="%s" fill-opacity=".18" stroke="%s" stroke-width="3" stroke-linejoin="round"/>'
          '<g fill="%s"><circle cx="-44" cy="-17" r="4.5"/><circle cx="0" cy="-30" r="5"/><circle cx="44" cy="-17" r="4.5"/></g><line x1="-38" y1="26" x2="38" y2="26" stroke="%s" stroke-width="3" stroke-linecap="round"/></g>') % (GOLD, GOLD, GOLD, GOLD)
    for (x, y, g, c) in ((70, 90, HEART, HOT), (330, 90, DIAM, GOLD), (70, 320, DIAM, GOLD), (330, 320, HEART, HOT)):
        b += '<g transform="translate(%d %d) scale(.7)" fill="%s" opacity=".75"><path d="%s"/></g>' % (x, y, c, g)
    return wrap(b, GOLD)

def crash():
    b = '<g stroke="%s" stroke-opacity=".10">' % CY
    for i in range(1, 9):
        b += '<line x1="%d" y1="40" x2="%d" y2="360"/>' % (i*44, i*44)
    for j in range(1, 8):
        b += '<line x1="30" y1="%d" x2="380" y2="%d"/>' % (j*44+20, j*44+20)
    b += '</g>'
    ex = '<linearGradient id="area" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="%s" stop-opacity=".35"/><stop offset="1" stop-color="%s" stop-opacity="0"/></linearGradient><linearGradient id="curve" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="%s"/><stop offset="1" stop-color="#fff"/></linearGradient>' % (CY, CY, T)
    path = 'M36,336 C150,332 240,300 318,118'
    b += '<path d="%s L318,360 L36,360Z" fill="url(#area)"/>' % path
    b += '<path d="%s" fill="none" stroke="url(#curve)" stroke-width="5" stroke-linecap="round" filter="url(#g)"/>' % path
    b += '<g stroke="%s" stroke-opacity=".45" stroke-dasharray="4 6"><line x1="30" y1="118" x2="318" y2="118"/><line x1="318" y1="118" x2="318" y2="360"/></g>' % CY
    b += '<g transform="translate(318 118) rotate(-8)" filter="url(#g)"><path d="M0,-34 C10,-22 12,-6 8,10 H-8 C-12,-6 -10,-22 0,-34Z" fill="#e9fffd"/><path d="M-8,6 L-20,20 L-8,16Z M8,6 L20,20 L8,16Z" fill="%s"/><circle cx="0" cy="-12" r="4" fill="#06202b"/><path d="M-5,10 Q0,40 5,10Z" fill="%s"/></g>' % (CY, OR)
    b += '<g fill="%s"><circle cx="290" cy="170" r="2.5"/><circle cx="270" cy="210" r="2"/><circle cx="342" cy="156" r="2"/><circle cx="238" cy="262" r="1.8"/></g>' % CY
    b += '<g stroke="#fff" stroke-width="3" stroke-linecap="round" opacity=".9"><line x1="66" y1="82" x2="82" y2="98"/><line x1="82" y1="82" x2="66" y2="98"/></g>'
    return wrap(b, CY, ex)

def pips(n, c):
    pos = {1:[(0,0)],2:[(-12,-12),(12,12)],3:[(-12,-12),(0,0),(12,12)],4:[(-12,-12),(12,-12),(-12,12),(12,12)],5:[(-12,-12),(12,-12),(0,0),(-12,12),(12,12)],6:[(-12,-14),(12,-14),(-12,0),(12,0),(-12,14),(12,14)]}[n]
    return ''.join('<circle cx="%d" cy="%d" r="4.4" fill="%s"/>' % (x, y, c) for x, y in pos)

def nardi():
    b = ''
    for i in range(8):
        x = 58 + i*36
        col = OR if i % 2 == 0 else '#3a2418'
        b += '<polygon points="%d,60 %d,60 %d,160" fill="%s" fill-opacity="%s"/>' % (x, x+36, x+18, col, .85 if i % 2 == 0 else .9)
        col2 = '#3a2418' if i % 2 == 0 else OR
        b += '<polygon points="%d,340 %d,340 %d,240" fill="%s" fill-opacity="%s"/>' % (x, x+36, x+18, col2, .9 if i % 2 == 0 else .85)
    b += '<rect x="54" y="54" width="292" height="292" rx="10" fill="none" stroke="%s" stroke-width="3" filter="url(#g)"/><rect x="196" y="54" width="12" height="292" fill="#0a0d10" stroke="%s" stroke-opacity=".5"/>' % (OR, OR)
    def die(x, y, r, n):
        return ('<g transform="translate(%d %d) rotate(%d)" filter="url(#g)"><rect x="-34" y="-34" width="68" height="68" rx="14" fill="url(#card)" stroke="#fff" stroke-opacity=".9" stroke-width="2.4"/><g fill="none">%s</g></g>') % (x, y, r, pips(n, OR))
    b += die(170, 204, -14, 5) + die(238, 198, 16, 3)
    return wrap(b, OR)

POSTERS = {'poker': poker(), 'penalty': penalty(), 'race': race(), 'hokm': hokm(), 'crash': crash(), 'nardi': nardi()}

def uri(svg):
    return 'url("data:image/svg+xml,' + urllib.parse.quote(svg, safe="/:=,;()' ") .replace('"', "'") + '")'

# ---- brand mark ----
def logo(uid='l'):
    hexp = ' '.join('%.1f,%.1f' % (60+52*math.cos(math.radians(60*i-90)), 60+52*math.sin(math.radians(60*i-90))) for i in range(6))
    return ('<svg viewBox="0 0 120 120" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="BLACKBET">'
      '<defs><linearGradient id="%(u)sg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2bff88"/><stop offset="1" stop-color="#00e5c3"/></linearGradient>'
      '<filter id="%(u)sf" x="-40%%" y="-40%%" width="180%%" height="180%%"><feGaussianBlur stdDeviation="3" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>'
      '<clipPath id="%(u)sc"><polygon points="%(h)s"/></clipPath></defs>'
      '<polygon points="%(h)s" fill="#050a08"/>'
      '<g clip-path="url(#%(u)sc)"><path d="M-10,70 L130,10 L130,36 L-10,96Z" fill="url(#%(u)sg)" opacity=".16"/></g>'
      '<polygon points="%(h)s" fill="none" stroke="url(#%(u)sg)" stroke-width="3.5" stroke-linejoin="round" filter="url(#%(u)sf)"/>'
      '<g transform="translate(60 60) scale(1.02)" filter="url(#%(u)sf)"><path d="%(s)s" fill="url(#%(u)sg)"/></g>'
      '<g clip-path="url(#%(u)sc)"><path d="M14,84 L106,36" stroke="#050a08" stroke-width="4.5" stroke-linecap="butt"/></g>'
      '</svg>') % {'u': uid, 'h': hexp, 's': SPADE}

# ---- tab icons (hex language, duotone) ----
def hexpts(cx, cy, r):
    return ' '.join('%.1f,%.1f' % (cx+r*math.cos(math.radians(60*i-90)), cy+r*math.sin(math.radians(60*i-90))) for i in range(6))
ICONS = {
 'games': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"><polygon points="%s"/><path d="M12 7.2 L16 12 L12 16.8 L8 12Z" fill="currentColor" fill-opacity=".22"/><circle cx="12" cy="12" r="1" fill="currentColor" stroke="none"/></svg>' % hexpts(12,12,9.5),
 'wallet': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="5" stroke-dasharray="2.2 2.2" stroke-opacity=".9"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><path d="M12 3v2.2M12 18.8V21M3 12h2.2M18.8 12H21" stroke-width="2.2"/></svg>',
 'bonus': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"><path d="M13.2 2.5 5 13.4h6l-1 8.1 8.2-10.9h-6z" fill="currentColor" fill-opacity=".2"/><path d="M19.5 4.5v3M18 6h3" stroke-width="1.4"/></svg>',
 'profile': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"><polygon points="%s"/><circle cx="12" cy="10.2" r="2.8" fill="currentColor" fill-opacity=".22"/><path d="M6.8 17.4c1-2.2 2.8-3.4 5.2-3.4s4.2 1.2 5.2 3.4"/></svg>' % hexpts(12,12,9.5),
}
CHEV = '<svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 5-7 7 7 7"/></svg>'

if __name__ == '__main__':
    css = ''
    for k, v in POSTERS.items():
        css += '.poster.p-%s{background-image:%s}\n' % (k, uri(v))
    json.dump({'css': css, 'logo': logo('a'), 'logo2': logo('b'), 'logo3': logo('c'), 'icons': ICONS, 'posters': POSTERS}, open('tools/art8.json', 'w'), ensure_ascii=False)
    print(len(css), 'bytes css')
