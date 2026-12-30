#!/usr/bin/env python3
"""Phone-width self-test renders of the wired test casino (mock only).

Boots the ledger test service + casino copy with CASINO_LEDGER_TEST=1 and
deterministic crash seeds, funds the guest via mock deposit, then renders
every screen at 390px and 320px with headless Chromium, saving screenshots
under screenshots/<width>/ and printing a horizontal-overflow check per
screen. No real money, no Telegram, nothing deployed.
"""
import hashlib, json, os, shutil, subprocess, sys, tempfile, time, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.expanduser('~/workspace/tools/playwright/pylib'))
os.environ.setdefault('PLAYWRIGHT_BROWSERS_PATH',
                      os.path.expanduser('~/workspace/tools/playwright/browsers'))
from playwright.sync_api import sync_playwright

SVC = 'http://127.0.0.1:18795'
# crash first: deterministic round 1 (x5.10) must still be in its betting
# window when the page bets; the rest of the tour follows.
SCREENS = [('crash', 'crash'), ('home', 'games'), ('penalty', 'penalty'),
           ('race', 'race'), ('trade', 'trade'), ('hokm', 'hokm'),
           ('nardi', 'nardi'), ('poker', 'poker'), ('wheel', 'bonus'),
           ('wallet', 'wallet')]

def api(method, path, body=None):
    req = urllib.request.Request(SVC + path, method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read() or b'{}')

def wait_http(url):
    for _ in range(100):
        try:
            with urllib.request.urlopen(url, timeout=2) as r:
                if r.status == 200: return
        except Exception:
            time.sleep(0.2)
    raise RuntimeError('timeout ' + url)

def ledger_uid(user_id):
    h = hashlib.sha256(user_id.encode()).hexdigest()
    return int(h[:11], 16) + 1

OVERFLOW_JS = """() => {
  const vw = innerWidth, bad = [];
  document.querySelectorAll('.view.on *').forEach(el => {
    const r = el.getBoundingClientRect();
    if (r.width && (r.right > vw + 1 || r.left < -1))
      bad.push(el.tagName + '.' + String(el.className).split(' ')[0] +
               ' ' + Math.round(r.left) + '..' + Math.round(r.right));
  });
  return { sw: document.documentElement.scrollWidth, vw, bad: bad.slice(0, 6) };
}"""

def run_width(pw, width, height, tmp):
    casino_env = dict(os.environ, ALLOW_GUEST='true', PORT='13017',
                      DATA_DIR=os.path.join(tmp, f'data-{width}'),
                      CASINO_LEDGER_TEST='1', CASINO_LEDGER_TEST_URL=SVC,
                      CRASH_TEST_WAIT_MS='9000', CRASH_TEST_CRASHED_MS='3000',
                      CRASH_TEST_GROWTH='0.35',
                      CRASH_TEST_SEEDS='crash-test-seed-0,crash-test-seed-1')
    casino_env.pop('TELEGRAM_BOT_TOKEN', None)
    casino = subprocess.Popen(['node', 'server.js'], cwd=os.path.join(ROOT, 'casino'),
                              env=casino_env, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL)
    out = os.path.join(ROOT, 'screenshots', str(width))
    os.makedirs(out, exist_ok=True)
    results = []
    try:
        wait_http('http://127.0.0.1:13017/health')
        browser = pw.chromium.launch()
        ctx = browser.new_context(viewport={'width': width, 'height': height},
                                  device_scale_factor=2, is_mobile=True,
                                  has_touch=True, bypass_csp=True)
        page = ctx.new_page()
        page.goto('http://127.0.0.1:13017/', wait_until='load')
        page.wait_for_function("typeof PKO !== 'undefined' && PKO.authed", timeout=15000)
        uid = page.evaluate("PKO.userId")
        luid = ledger_uid(uid)
        api('POST', '/wallet/bind', {'user_id': luid, 'wallet_address': f'MOCK_W_SHOT{width}'})
        dep = api('POST', '/deposit/mock', {'user_id': luid, 'amount_cents': 100,
                  'client_request_id': f'dep-shot{width}', 'tx_hash': f'mocktx-shot{width}'})
        assert dep['status'] == 'confirmed', dep
        page.evaluate("pkSend({type:'crash_watch'})")  # fresh ledger coins -> page
        page.wait_for_function(
            "document.getElementById('balanceVal').textContent.includes('1.00')",
            timeout=10000)
        for name, view in SCREENS:
            page.evaluate(f"showView('{view}')")
            page.wait_for_timeout(1100)
            if name == 'crash':
                page.wait_for_function(
                    "!document.getElementById('crashFair').classList.contains('hidden')",
                    timeout=10000)
                fair = page.evaluate("document.getElementById('crashFairVal').textContent")
                results.append((name + ':fair', fair))
            page.screenshot(path=os.path.join(out, name + '.png'))
            ov = page.evaluate(OVERFLOW_JS)
            results.append((name, ov))
            if name == 'crash':
                # bet 25 (default chip) with auto cash-out 2.0, then manual states
                page.fill('#crashAuto', '2.0')
                page.click('#crashBetBtn')
                page.wait_for_function(
                    "document.getElementById('crashBetBtn').textContent.includes('لغو')",
                    timeout=10000)
                page.screenshot(path=os.path.join(out, 'crash-bet.png'))
                results.append(('crash-bet', page.evaluate(OVERFLOW_JS)))
                page.wait_for_function(
                    "CRS.state && CRS.state.phase === 'running' && crServerMult() >= 1.35",
                    timeout=20000)
                page.screenshot(path=os.path.join(out, 'crash-running.png'))
                results.append(('crash-running', page.evaluate(OVERFLOW_JS)))
                page.wait_for_function(
                    "document.getElementById('crashStatus').textContent.includes('برداشت کردی')",
                    timeout=20000)
                page.screenshot(path=os.path.join(out, 'crash-cashed.png'))
                results.append(('crash-cashed', page.evaluate(OVERFLOW_JS)))
                bal = page.evaluate("document.getElementById('balanceVal').textContent")
                results.append(('crash:balance-after-auto', bal))
        browser.close()
    finally:
        casino.terminate()
        try: casino.wait(timeout=5)
        except Exception: casino.kill()
    return results

def main():
    tmp = tempfile.mkdtemp(prefix='casino-shots-')
    svc = subprocess.Popen(
        ['python3', '-m', 'casino_test.service'], cwd=ROOT,
        env=dict(os.environ, CASINO_LEDGER_TEST='1',
                 CASINO_LEDGER_TEST_PORT='18795',
                 CASINO_LEDGER_TEST_DB=os.path.join(tmp, 'ledger.db')),
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        wait_http(SVC + '/health')
        with sync_playwright() as pw:
            for width, height in [(390, 844), (320, 720)]:
                print(f'=== width {width} ===')
                for name, res in run_width(pw, width, height, tmp):
                    print(f'  {name}: {res}')
    finally:
        svc.terminate()
        shutil.rmtree(tmp, ignore_errors=True)

if __name__ == '__main__':
    main()
