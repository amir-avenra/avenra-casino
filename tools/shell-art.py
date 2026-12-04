# Generates the two illustrated tile covers as compact SVG data URIs.
import urllib.parse
PEN = """<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 400 240' preserveAspectRatio='xMidYMid slice'>
<defs><linearGradient id='g' x1='0' y1='0' x2='0' y2='1'><stop offset='0' stop-color='#0e7a3b'/><stop offset='1' stop-color='#03290f'/></linearGradient>
<radialGradient id='l' cx='.5' cy='0' r='1'><stop offset='0' stop-color='#fff' stop-opacity='.28'/><stop offset='1' stop-color='#fff' stop-opacity='0'/></radialGradient>
<radialGradient id='b' cx='.35' cy='.3' r='.8'><stop offset='0' stop-color='#fff'/><stop offset='1' stop-color='#c9ced6'/></radialGradient></defs>
<rect width='400' height='240' fill='url(#g)'/>
<g fill='#fff' opacity='.05'><rect y='0' width='400' height='30'/><rect y='60' width='400' height='30'/><rect y='120' width='400' height='30'/><rect y='180' width='400' height='30'/></g>
<rect width='400' height='240' fill='url(#l)'/>
<g fill='none' stroke='#fff' stroke-opacity='.55' stroke-width='2'><path d='M40 240 L90 120 H310 L360 240'/><path d='M120 120 L100 70 H300 L280 120' stroke-opacity='.35'/><path d='M150 188 A60 60 0 0 0 250 188' stroke-opacity='.4'/></g>
<g><path d='M118 120 V52 H282 V120' fill='none' stroke='#f4f6fa' stroke-width='7' stroke-linejoin='round'/>
<path d='M126 118 V58 H274 V118Z' fill='#fff' fill-opacity='.07'/>
<g stroke='#fff' stroke-opacity='.35' stroke-width='1'><path d='M126 74H274M126 90H274M126 106H274'/><path d='M150 58V118M174 58V118M198 58V118M222 58V118M246 58V118'/></g></g>
<g transform='translate(238 86)'><ellipse cx='0' cy='26' rx='9' ry='3' fill='#000' opacity='.35'/><rect x='-6' y='-4' width='12' height='26' rx='5' fill='#ffd24a'/><circle cx='0' cy='-10' r='6' fill='#e8b48a'/><path d='M-6 4 L-24 -6 M6 4 L24 -6' stroke='#ffd24a' stroke-width='5' stroke-linecap='round'/></g>
<ellipse cx='200' cy='196' rx='5' ry='2' fill='#fff' opacity='.7'/>
<g transform='translate(300 190)'><ellipse cx='2' cy='20' rx='20' ry='5' fill='#000' opacity='.4'/><circle r='19' fill='url(#b)' stroke='#9aa3b2' stroke-width='1'/><path d='M0 -8 L8 -2 L5 8 H-5 L-8 -2Z' fill='#161a22'/><path d='M0 -8V-18M8 -2L18 -6M5 8L12 16M-5 8L-12 16M-8 -2L-18 -6' stroke='#161a22' stroke-width='2'/></g>
<g stroke='#fff' stroke-opacity='.5' stroke-linecap='round' stroke-width='3'><path d='M262 170 L282 182'/><path d='M252 186 L274 196' stroke-opacity='.3'/></g>
</svg>"""
RACE = """<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 400 240' preserveAspectRatio='xMidYMid slice'>
<defs><linearGradient id='g' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='#3a0d14'/><stop offset='1' stop-color='#12060a'/></linearGradient>
<linearGradient id='r' x1='0' y1='0' x2='1' y2='0'><stop offset='0' stop-color='#ff6a5a'/><stop offset='1' stop-color='#b3161f'/></linearGradient>
<linearGradient id='u' x1='0' y1='0' x2='1' y2='0'><stop offset='0' stop-color='#5aa9ff'/><stop offset='1' stop-color='#1e55c4'/></linearGradient></defs>
<rect width='400' height='240' fill='url(#g)'/>
<g stroke='#fff' stroke-opacity='.08' stroke-width='2' stroke-linecap='round'><path d='M20 30H110M290 52H390M0 200H90M310 220H400M40 120H100'/></g>
<path d='M-30 190 C90 190 120 70 230 100 S400 70 440 20' fill='none' stroke='#0b0b10' stroke-width='104' stroke-linecap='round' opacity='.55' transform='translate(0 6)'/>
<path d='M-30 190 C90 190 120 70 230 100 S400 70 440 20' fill='none' stroke='#2b2f3a' stroke-width='96' stroke-linecap='round'/>
<path d='M-30 190 C90 190 120 70 230 100 S400 70 440 20' fill='none' stroke='#e23a3a' stroke-width='102' stroke-linecap='butt' stroke-dasharray='16 16' opacity='.0'/>
<path d='M-30 190 C90 190 120 70 230 100 S400 70 440 20' fill='none' stroke='#fff' stroke-width='3' stroke-dasharray='14 16' opacity='.7'/>
<g fill='none' stroke-width='6'><path d='M-30 142 C70 142 96 24 230 52 S400 24 440 -26' stroke='#e23a3a' stroke-dasharray='18 18'/><path d='M-30 142 C70 142 96 24 230 52 S400 24 440 -26' stroke='#f4f4f4' stroke-dasharray='18 18' stroke-dashoffset='18'/></g>
<g fill='none' stroke-width='6'><path d='M-30 238 C110 238 144 116 230 148 S400 116 440 66' stroke='#e23a3a' stroke-dasharray='18 18'/><path d='M-30 238 C110 238 144 116 230 148 S400 116 440 66' stroke='#f4f4f4' stroke-dasharray='18 18' stroke-dashoffset='18'/></g>
<g transform='translate(250 96) rotate(-14)'><ellipse cx='0' cy='14' rx='34' ry='9' fill='#000' opacity='.4'/><rect x='-34' y='-12' width='68' height='24' rx='11' fill='url(#r)' stroke='#fff' stroke-opacity='.7'/><rect x='-6' y='-8' width='20' height='16' rx='6' fill='#0b1220'/><rect x='-32' y='-2' width='62' height='4' fill='#fff' opacity='.85'/><rect x='-38' y='-13' width='6' height='26' rx='2' fill='#15151c'/><circle cx='30' cy='-7' r='2.4' fill='#ffeeb0'/><circle cx='30' cy='7' r='2.4' fill='#ffeeb0'/></g>
<g transform='translate(142 142) rotate(-24)'><ellipse cx='0' cy='14' rx='34' ry='9' fill='#000' opacity='.4'/><rect x='-34' y='-12' width='68' height='24' rx='11' fill='url(#u)' stroke='#fff' stroke-opacity='.7'/><rect x='-6' y='-8' width='20' height='16' rx='6' fill='#0b1220'/><rect x='-32' y='-2' width='62' height='4' fill='#fff' opacity='.85'/><rect x='-38' y='-13' width='6' height='26' rx='2' fill='#15151c'/><circle cx='30' cy='-7' r='2.4' fill='#ffeeb0'/><circle cx='30' cy='7' r='2.4' fill='#ffeeb0'/><path d='M-40 0 L-70 -4 M-40 -6 L-66 -12 M-40 6 L-66 12' stroke='#8fe3ff' stroke-width='3' stroke-linecap='round' opacity='.8'/></g>
<g transform='translate(330 18)'><g fill='#fff'><rect width='10' height='10'/><rect x='20' width='10' height='10'/><rect x='10' y='10' width='10' height='10'/><rect x='30' y='10' width='10' height='10'/></g><g fill='#111'><rect x='10' width='10' height='10'/><rect x='30' width='10' height='10'/><rect y='10' width='10' height='10'/><rect x='20' y='10' width='10' height='10'/></g></g>
</svg>"""
def uri(svg):
    svg = ' '.join(svg.split())
    return 'data:image/svg+xml,' + urllib.parse.quote(svg, safe="/:=,;()' -.@!*~_")
def art_css():
    return (".cover.art-pen{background-image:url(\"%s\")}\n.cover.art-race{background-image:url(\"%s\")}\n" % (uri(PEN), uri(RACE)))
if __name__ == '__main__':
    import os
    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'shell-art.css')
    open(out, 'w').write(art_css())
    print(out, len(uri(PEN)), len(uri(RACE)))
