// Headless test for hokm-client.js: stubs the DOM + a virtual clock, then
// plays a FULL 7-hand match by autoplay (clicks the first legal card / the
// recommended trump suit) and asserts the match completes without errors.
// No browser needed. Run: node test/hokm-headless.js
const fs = require('fs');

/* ---------------- virtual clock ---------------- */
let now = 0;
let nextTimerId = 1;
const timers = new Map(); // id -> {at, fn, ms, repeat}
function fakeSetTimeout(fn, ms) {
  const id = nextTimerId++;
  timers.set(id, { at: now + Math.max(0, ms || 0), fn, ms: ms || 0, repeat: false });
  return id;
}
function fakeSetInterval(fn, ms) {
  const id = nextTimerId++;
  timers.set(id, { at: now + Math.max(0, ms || 0), fn, ms: ms || 0, repeat: true });
  return id;
}
function fakeClear(id) { timers.delete(id); }
// Advance virtual time by `ms`, running every due callback in time order.
// Returns the number of callbacks run (guarded against runaway loops).
function advance(ms) {
  const target = now + ms;
  let ran = 0;
  for (let guard = 0; guard < 20000; guard++) {
    let earliest = null;
    for (const [id, t] of timers) {
      if (t.at <= target && (!earliest || t.at < earliest.t.at)) earliest = { id, t };
    }
    if (!earliest) break;
    now = earliest.t.at;
    timers.delete(earliest.id);
    if (earliest.t.repeat) {
      timers.set(earliest.id, { at: now + earliest.t.ms, fn: earliest.t.fn, ms: earliest.t.ms, repeat: true });
    }
    earliest.t.fn();
    ran++;
  }
  now = target;
  return ran;
}
global.setTimeout = fakeSetTimeout;
global.setInterval = fakeSetInterval;
global.clearTimeout = fakeClear;
global.clearInterval = fakeClear;
global.requestAnimationFrame = (fn) => fakeSetTimeout(fn, 16);
Date.now = () => now;

/* ---------------- DOM stub ---------------- */
class StubClassList {
  constructor() { this._s = new Set(); }
  add(...c) { c.forEach((x) => this._s.add(x)); }
  remove(...c) { c.forEach((x) => this._s.delete(x)); }
  toggle(c, force) {
    if (force === undefined) force = !this._s.has(c);
    if (force) this._s.add(c); else this._s.delete(c);
    return force;
  }
  contains(c) { return this._s.has(c); }
}
class StubStyle {
  constructor() { this._m = new Map(); }
  setProperty(k, v) { this._m.set(k, String(v)); }
  getPropertyValue(k) { return this._m.get(k) || ''; }
  removeProperty(k) { this._m.delete(k); }
}
function makeCtx2d() {
  return new Proxy({}, { get: (t, p) => (p in t ? t[p] : () => {}) });
}
class StubElement {
  constructor(tag) {
    this.tagName = (tag || 'div').toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.classList = new StubClassList();
    this.style = new StubStyle();
    this._attrs = new Map();
    this._listeners = {};
    this._text = '';
    this._html = '';
    this.disabled = false;
    this.dataset = {};
    this.clientWidth = 340;
    this.offsetWidth = 56;
  }
  get firstChild() { return this.children[0] || null; }
  get lastChild() { return this.children[this.children.length - 1] || null; }
  get className() { return [...this.classList._s].join(' '); }
  set className(v) {
    this.classList._s.clear();
    String(v).split(/\s+/).filter(Boolean).forEach((c) => this.classList._s.add(c));
  }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v); }
  get innerHTML() { return this._html; }
  set innerHTML(v) { this._html = String(v); if (v === '') this.children = []; }
  getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; }
  setAttribute(k, v) { this._attrs.set(k, String(v)); }
  removeAttribute(k) { this._attrs.delete(k); }
  hasAttribute(k) { return this._attrs.has(k); }
  addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); }
  removeEventListener(type, fn) {
    if (!this._listeners[type]) return;
    this._listeners[type] = this._listeners[type].filter((f) => f !== fn);
  }
  click() { (this._listeners.click || []).forEach((fn) => fn({ target: this, currentTarget: this })); }
  appendChild(c) {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this; this.children.push(c); return c;
  }
  removeChild(c) {
    const i = this.children.indexOf(c);
    if (i >= 0) this.children.splice(i, 1);
    c.parentNode = null; return c;
  }
  insertBefore(c, ref) {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    const i = ref ? this.children.indexOf(ref) : -1;
    if (i >= 0) this.children.splice(i, 0, c); else this.children.push(c);
    return c;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  closest(sel) {
    // Walk up parents looking for a matching class; the stub tree is flat
    // for most elements, so this usually returns null (callers guard it).
    let n = this;
    while (n) {
      if (sel.startsWith('.') && n.classList && n.classList.contains(sel.slice(1))) return n;
      n = n.parentNode;
    }
    return null;
  }
  querySelector(sel) {
    const m = sel.match(/^\[data-cid="([^"]+)"\]$/);
    if (m) return this.children.find((c) => c.getAttribute('data-cid') === m[1]) || null;
    if (sel.startsWith('.')) {
      const cls = sel.slice(1);
      return this.children.find((c) => c.classList.contains(cls)) || null;
    }
    return null;
  }
  querySelectorAll(sel) {
    if (sel === '[data-hk-bet]') return betButtons.slice();
    return [];
  }
  getBoundingClientRect() { return { left: 0, top: 0, width: 340, height: 200, right: 340, bottom: 200 }; }
  getContext() { return makeCtx2d(); }
  animate() {
    const a = { onfinish: null, cancel() {}, finished: Promise.resolve() };
    return a;
  }
  scrollIntoView() {}
  focus() {}
}
const byId = new Map();
function el(id) {
  if (!byId.has(id)) { const e = new StubElement('div'); e.setAttribute('id', id); byId.set(id, e); }
  return byId.get(id);
}
// The three bet buttons the client queries via document.querySelectorAll.
const betButtons = [25, 50, 100].map((v) => {
  const b = new StubElement('button');
  b.setAttribute('data-hk-bet', String(v));
  if (v === 50) b.classList.add('sel');
  return b;
});
// The real HTML ships #hkDots with 7 <i> children (one per hand); the
// client indexes them directly, so pre-populate them like the page does.
for (let i = 0; i < 7; i++) el('hkDots').appendChild(new StubElement('i'));

global.document = {
  getElementById: (id) => el(id),
  createElement: (tag) => new StubElement(tag),
  querySelectorAll: (sel) => (sel === '[data-hk-bet]' ? betButtons.slice() : []),
  querySelector: (sel) => (sel === '.hk-rim' ? el('hkRim') : null),
  body: new StubElement('body'),
};
global.window = { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} };
global.getComputedStyle = () => ({ direction: 'rtl' });
global.navigator = {};

/* ---------------- globals the client expects from the page ---------------- */
global.$ = (id) => document.getElementById(id);
const FA = '۰۱۲۳۴۵۶۷۸۹';
global.faNum = (n) => String(n).replace(/\d/g, (d) => FA[+d]);
global.rankTxt = (r) => ({ 11: 'سرباز', 12: 'بی‌بی', 13: 'شاه', 14: 'آس' }[r] || String(r));
global.SUITS = ['s', 'h', 'd', 'c'];
global.SUIT_SYM = { s: '♠', h: '♥', d: '♦', c: '♣' };
global.SUIT_FA = { s: 'پیک', h: 'دل', d: 'خشت', c: 'گشنیز' };
global.RANKS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];
global.RANK_TXT = { 11: 'J', 12: 'Q', 13: 'K', 14: 'A' };
let cardSeq = 0;
global.newDeck = () => {
  const deck = [];
  global.SUITS.forEach((s) => global.RANKS.forEach((r) => deck.push({ s, r, id: ++cardSeq })));
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = deck[i]; deck[i] = deck[j]; deck[j] = tmp;
  }
  return deck;
};
global.cardEl = (card, opts) => {
  opts = opts || {};
  const d = document.createElement(opts.button ? 'button' : 'div');
  d.className = 'pcard' + ((card.s === 'h' || card.s === 'd') ? ' red' : '') + (opts.small ? ' small' : '');
  if (opts.button) d.type = 'button';
  const tl = document.createElement('span'); tl.className = 'tl'; tl.textContent = global.rankTxt(card.r);
  const big = document.createElement('span'); big.className = 'big'; big.textContent = global.SUIT_SYM[card.s];
  const br = document.createElement('span'); br.className = 'br'; br.textContent = global.rankTxt(card.r);
  d.appendChild(tl); d.appendChild(big); d.appendChild(br);
  return d;
};
global.cardBackEl = (tiny) => {
  const d = document.createElement('div');
  d.className = 'pcard back' + (tiny ? ' tiny' : ' small');
  return d;
};
global.sortHand = (hand, trump) => {
  const order = { s: 0, h: 1, d: 2, c: 3 };
  if (trump) order[trump] = -1;
  hand.sort((a, b) => (order[a.s] !== order[b.s] ? order[a.s] - order[b.s] : b.r - a.r));
};
global.fmtUsd = (c) => '$' + (Number(c) / 100).toFixed(2);
global.showView = () => {};
const toasts = [];
global.toast = (m) => toasts.push(m);
const results = [];
global.recordResult = (won, net, label) => results.push({ won, net, label });
global.addLog = () => {};
let balanceCents = 200; // $2.00 starting balance, like the real casino
global.balance = balanceCents;
global.changeBalance = (delta, reason) => { balanceCents += delta; global.balance = balanceCents; };
// PLO_SND stub: every sound the hokm SFX kit may call is a no-op, so the
// game logic runs exactly as it would with the real engine muted.
global.PLO_SND = new Proxy({ cfg: { mute: false }, setCfg(k, v) { this.cfg[k] = v; } }, {
  get(t, p) { if (p in t) return t[p]; return () => {}; },
});

/* ---------------- load the client ---------------- */
const code = fs.readFileSync(__dirname + '/../tools/hokm-client.js', 'utf-8');
eval(code); // runs the client: renders the idle table, wires the buttons
console.log('hokm client loaded, idle render OK');

/* ---------------- drive a full match ---------------- */
const errors = [];
process.on('uncaughtException', (e) => { console.error('UNCAUGHT:', e && e.stack ? e.stack : e); process.exit(1); });
const handEl = () => el('hkHand0');
const trumpRow = () => el('hkTrumpRow');
const banner = () => el('hkBanner');
const scoreUs = () => parseInt(el('hkHandsUs').textContent.replace(/[۰-۹]/g, (d) => FA.indexOf(d)), 10) || 0;
const scoreThem = () => parseInt(el('hkHandsThem').textContent.replace(/[۰-۹]/g, (d) => FA.indexOf(d)), 10) || 0;

// Start the match via the lobby quick-join button (the poker-lobby style
// entry; the old hkStartBtn was removed with the lobby redesign).
el('hkQuickJoin').click();
console.log('match started, balance after bet:', global.balance, '(bet deducted at start)');

let steps = 0;
let humanPlays = 0;
let trumpPicks = 0;
let handsSeen = 0;
let lastBannerTitle = '';
// The banner shows after EVERY hand ("دست N را ...") and the next hand
// starts automatically; only the MATCH-end banner ("مسابقه را ...")
// means the match is over. Track hand banners so we can count hands.
function matchDone() {
  return banner().classList.contains('show')
    && (el('hkBannerTitle').textContent || '').includes('مسابقه');
}
while (steps < 200000) {
  steps++;
  advance(50); // 50ms of virtual time per step
  if (errors.length) break;
  // A hand just ended (banner up, but not the match banner): count it and
  // keep going — the next hand starts on its own.
  if (banner().classList.contains('show')) {
    const t = el('hkBannerTitle').textContent || '';
    if (t !== lastBannerTitle) {
      lastBannerTitle = t;
      if (t.includes('دست')) handsSeen++;
      console.log('  banner: ' + t + ' (score ' + scoreUs() + '-' + scoreThem() + ')');
    }
    if (matchDone()) break;
    continue;
  }
  lastBannerTitle = '';
  // Human is hakem and must pick trump?
  if (el('hkTrumpPick').classList.contains('show') && trumpRow().children.length) {
    const rec = trumpRow().children.find((b) => b.classList.contains('rec')) || trumpRow().children[0];
    rec.click();
    trumpPicks++;
    continue;
  }
  // Human's turn to play a card? Cards are enabled only on our turn.
  const hand = handEl();
  if (hand.children.length && !hand.children[0].disabled) {
    // Try cards in order until one is accepted (illegal ones are rejected
    // by hkHumanPlay and leave the hand unchanged).
    let played = false;
    for (let i = 0; i < hand.children.length; i++) {
      const before = hand.children.length;
      hand.children[i].click();
      if (hand.children.length < before) { played = true; humanPlays++; break; }
    }
    if (!played) {
      // No card was accepted even though cards are enabled: the game is
      // stuck (should not happen — at least one card is always legal).
      throw new Error('human turn but no legal card could be played (hand=' + hand.children.length + ')');
    }
  }
}
if (errors.length) throw new Error(errors[0]);
if (!banner().classList.contains('show')) {
  throw new Error('match did not finish within ' + steps + ' steps (virtual ' + (now / 1000).toFixed(0) + 's); banner never shown');
}
const us = scoreUs(), them = scoreThem();
console.log('match finished after', steps, 'steps (virtual ' + (now / 1000).toFixed(0) + 's)');
console.log('final score: us', us, '- them', them, '| human card plays:', humanPlays, '| trump picks:', trumpPicks);
console.log('banner:', JSON.stringify(el('hkBannerTitle').textContent));
console.log('final balance:', global.balance, 'cents | results recorded:', JSON.stringify(results));
console.log('toasts seen:', toasts.length);
if (us + them !== 7) throw new Error('final score does not add up to 7 hands: ' + us + ' + ' + them);
if (us !== 7 && them !== 7 && us + them !== 7) throw new Error('unexpected final score');
if (balanceCents < 0) throw new Error('balance went negative: ' + balanceCents);
// The bet (50c) is deducted at match start; the winner gets bet*2 back.
const expectWin = us > them;
if (expectWin && balanceCents !== 200 - 50 + 100) throw new Error('winner balance wrong: ' + balanceCents);
if (!expectWin && balanceCents !== 200 - 50) throw new Error('loser balance wrong: ' + balanceCents);
console.log('HOKM HEADLESS OK: full 7-hand match played end-to-end (score ' + us + '-' + them + ', ' + (expectWin ? 'won' : 'lost') + ', balance consistent)');
