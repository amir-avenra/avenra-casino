// Headless test for penalty-scene.js: stubs canvas/DOM, drives the scene
// through one kick and asserts the animation actually runs (strike ->
// result -> end, ball flies, keeper dives). No browser needed.
// Run: node test/scene-headless.js
const fs = require('fs');

function makeCtx() {
  const grad = { addColorStop() {} };
  const target = {};
  return new Proxy(target, {
    get(t, p) {
      if (p === 'createRadialGradient' || p === 'createLinearGradient') return () => grad;
      if (p === 'canvas') return t.canvas || null;
      if (p in t) return t[p];
      return () => {};
    },
    set(t, p, v) { t[p] = v; return true; },
  });
}
function makeCanvas(w, h) {
  const cv = {
    width: w, height: h,
    offsetParent: {},
    getContext: () => makeCtx(),
    getBoundingClientRect: () => ({ width: w, height: h }),
    addEventListener() {},
  };
  return cv;
}
class StubImage {
  set src(v) { this._src = v; setTimeout(() => { if (this.onload) this.onload(); }, 0); }
  get src() { return this._src; }
}
class StubVideo {
  constructor() {
    this.muted = true; this.loop = true; this.playsInline = true;
    this.preload = 'auto'; this.readyState = 0; this.videoWidth = 432; this.videoHeight = 766;
  }
  setAttribute() {}
  play() { return Promise.resolve(); }
}
global.ResizeObserver = class { observe() {} disconnect() {} };
global.window = {
  devicePixelRatio: 1,
  ResizeObserver: global.ResizeObserver,
  addEventListener() {},
  removeEventListener() {},
};
global.document = {
  createElement: (tag) => (tag === 'video' ? new StubVideo() : makeCanvas(384, 330)),
};
global.Image = StubImage;
global.requestAnimationFrame = () => 0; // loop never auto-runs; we drive advance() manually
global.Path2D = class { rect() {} };

const code = fs.readFileSync(__dirname + '/../tools/penalty-scene.js', 'utf-8');
const PenScene = eval(code + '\nPenScene');

async function main() {
  const events = [];
  const cv = makeCanvas(400, 600);
  const sc = PenScene.create(cv, { onEvent: (name, d) => events.push(name) });
  sc.start();
  await new Promise((r) => setTimeout(r, 50)); // let the stub images "load"
  if (!sc.ready) throw new Error('scene never became ready (images did not load)');
  console.log('scene ready, W=' + sc.W + ' H=' + sc.H, 'goalRect=', JSON.stringify(sc.goalRect()));

  const kx0 = sc.keeper.x, ky0 = sc.keeper.y;
  console.log('keeper idle pose: x=' + kx0.toFixed(1) + ' y=' + ky0.toFixed(1));

  sc.play(
    { shotZone: 2, diveZone: 0, goal: true, shooter: 0 },
    { seed: 'test-match:1' }
  );
  let ballSeen = false, keeperMoved = false, maxBallX = 0;
  for (let t = 0; t < 6; t += 0.016) {
    sc.advance(0.016);
    sc.draw();
    const A = sc.anim;
    if (A && A.b) { ballSeen = true; maxBallX = Math.max(maxBallX, Math.abs(A.b.X)); }
    if (Math.abs(sc.keeper.x - kx0) > 5 || Math.abs(sc.keeper.rot) > 0.05) keeperMoved = true;
    if (!A && t > 0.5) break; // animation ended
  }
  console.log('events:', JSON.stringify(events));
  console.log('ball flew (max |X|):', maxBallX.toFixed(2), '| keeper moved:', keeperMoved, '| anim ended:', !sc.anim);
  const need = ['strike', 'result', 'end'];
  for (const n of need) {
    if (!events.includes(n)) throw new Error('missing scene event: ' + n);
  }
  if (!ballSeen) throw new Error('ball never had a flight position');
  if (!keeperMoved) throw new Error('keeper never moved from his spot');
  console.log('SCENE HEADLESS OK: kick plays end-to-end (strike/result/end, ball flies, keeper dives)');
}
main().catch((e) => { console.error('SCENE HEADLESS FAIL:', e.message); process.exit(1); });
