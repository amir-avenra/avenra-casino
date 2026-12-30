// Backgammon (تخته نرد) — online 1v1, server-authoritative.
// The server owns the dice (crypto RNG) and validates EVERY move with the
// same rules engine the client uses (src/nardi-engine.js): use-both-dice /
// larger-die rule, bar entry, hits, bear-off. Winner takes the whole pot
// (2 x stake), like penalty and race. No doubling cube online: the pot is
// fixed at the stake, so a gammon cannot cost more than was escrowed.
// Stakes in cents: 10 / 25 / 50.
//
// Optional doubling cube (both players agree to it when they queue / when
// the host creates a room). Cap: the cube stops at x8, so nobody can ever
// lose more than 8 x stake in one game. Money works like this:
//   * each player is charged `stake` when the match starts;
//   * a double is offered by the player on turn, before rolling (never on
//     the opening move) and only while that player owns or nobody owns the cube;
//   * if the opponent TAKES, both are charged another `stake x cube`
//     (so each has paid stake x newCube) and the opponent owns the cube;
//   * if the opponent DROPS (or lets the 30 s clock run out) the doubler
//     wins the pot as it was before the double;
//   * the winner takes the whole pot = 2 x stake x cube. No gammon bonus:
//     what a player can lose is always exactly what they have already paid.
//   * a double is only offered when BOTH can afford the extra charge.
//
// Colours: players[0] is 'w' (moves 23 -> 0), players[1] is 'b' (0 -> 23).
// The client mirrors the board for the black player, so each player sees
// themselves at the bottom moving 24 -> 1.
const crypto = require('crypto');
const E = require('./nardi-engine');

const NARDI_STAKES = [10, 25, 50];
const NARDI_ROLL_MS = 30000;   // time to press "roll"
const NARDI_MOVE_MS = 60000;   // time to finish the moves after the roll
const NARDI_MAX_IDLE = 3;      // consecutive timeouts before a forfeit
const NARDI_CUBE_MAX = 8;
const NARDI_DOUBLE_MS = 30000; // time to answer a double
const KEEP_MOVES = 16;         // moves sent with every state (client resyncs if it missed more)

let _nextId = 1;
const cryptoDie = () => crypto.randomInt(1, 7);

class NardiMatch {
  constructor(stake, opts = {}) {
    this.id = 'nd' + (_nextId++) + '_' + Date.now().toString(36);
    this.stake = stake;
    this.cubeOn = !!opts.cube;
    this.cube = { value: 1, owner: null };
    this.pending = null;             // { by: colour } while a double awaits an answer
    this.doubleMs = opts.doubleMs || NARDI_DOUBLE_MS;
    this.canAfford = opts.canAfford || (() => true);        // (userId, cents) -> bool
    this.charge = opts.charge || (() => ({ ok: true }));    // (cents each) -> { ok } | { ok:false, failed:userId, error }
    this.refundCharge = opts.refundCharge || null;          // (cents each) -> refund a cube extra charged as match ended
    this.priv = !!opts.priv;      // friend match: unranked, not shown in the public feed
    this.rollMs = opts.rollMs || NARDI_ROLL_MS;
    this.moveMs = opts.moveMs || NARDI_MOVE_MS;
    this.maxIdle = opts.maxIdle || NARDI_MAX_IDLE;
    this.die = opts.die || cryptoDie;               // tests inject a scripted die
    this.passMs = opts.passMs != null ? opts.passMs : 1800; // beat so both see "no legal move"
    this.paid = stake;      // what EACH player has paid in so far
    this.players = [];      // { userId, name, idle }
    this.phase = 'waiting'; // waiting | roll | moving | finished
    this.state = E.newState();
    this.turn = 'w';        // colour on turn
    this.diceVals = null;   // the dice rolled this turn (2 values, or 4 for doubles)
    this.remaining = [];    // dice not yet used
    this.opening = null;    // { w, b, ties } — the opening roll
    this.rollSeq = 0;       // increments with every roll (clients animate each once)
    this.passSeq = 0;       // increments when a turn is skipped (no legal move)
    this.lastPass = null;
    this.moveCount = 0;
    this.moves = [];        // every applied move { n, c, from, to, die, hit }
    this.turnNo = 0;
    this.winner = -1;
    this.result = null;     // { value, how }
    this.deadline = 0;
    this._timer = null;
    this._passTimer = null;
    this.onState = null;
    this.onEnd = null;
  }

  get pot() { return 2 * this.paid; }

  addPlayer(userId, name) {
    if (this.players.length >= 2) return { ok: false, error: 'بازی پر است' };
    if (this.players.some((p) => p.userId === userId)) return { ok: false, error: 'قبلاً وارد شدی' };
    this.players.push({ userId, name, idle: 0 });
    return { ok: true };
  }
  isFull() { return this.players.length === 2; }
  idxOf(userId) { return this.players.findIndex((p) => p.userId === userId); }
  colorOf(idx) { return idx === 0 ? 'w' : 'b'; }
  idxOfColor(c) { return c === 'w' ? 0 : 1; }
  emit() { if (this.onState) this.onState(); }

  start() {
    if (!this.isFull()) return { ok: false, error: 'حریف پیدا نشد' };
    // Opening roll: each side rolls one die, the higher starts and plays
    // exactly those two dice. Ties are re-rolled.
    let a, b, ties = 0;
    do { a = this.die(); b = this.die(); if (a === b) ties++; } while (a === b && ties < 20);
    if (a === b) b = a === 6 ? 5 : a + 1;
    this.opening = { w: a, b, ties };
    this.turn = a > b ? 'w' : 'b';
    this.diceVals = E.diceFor(a, b);
    this.remaining = this.diceVals.slice();
    this.rollSeq = 1;
    this.turnNo = 1;
    this.phase = 'moving';
    this.afterRoll(true);
    return { ok: true };
  }

  arm(ms) {
    this.clearTimer();
    this.deadline = Date.now() + ms;
    this._timer = setTimeout(() => this.onTimeout(), ms);
  }
  clearTimer() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    if (this._passTimer) { clearTimeout(this._passTimer); this._passTimer = null; }
    this.deadline = 0;
  }

  legal() { return this.phase === 'moving' ? E.legalNext(this.state, this.turn, this.remaining) : []; }

  // Dice are set; either wait for moves or, if none exist, pass the turn.
  afterRoll(opening) {
    if (this.legal().length === 0) {
      this.passSeq += 1;
      this.lastPass = { c: this.turn, dice: this.diceVals.slice(), turnNo: this.turnNo };
      this.remaining = [];
      this.clearTimer();
      this.emit();
      this._passTimer = setTimeout(() => { this._passTimer = null; this.endTurn(); }, this.passMs);
      return;
    }
    this.arm(this.moveMs);
    this.emit();
  }

  endTurn() {
    if (this.phase === 'finished') return;
    this.turn = E.opp(this.turn);
    this.turnNo += 1;
    this.diceVals = null; this.remaining = [];
    this.phase = 'roll';
    this.arm(this.rollMs);
    this.emit();
  }

  roll(userId) {
    if (this.phase !== 'roll') return { ok: false, error: 'الان نوبت پرتاب تاس نیست' };
    const idx = this.idxOf(userId);
    if (idx < 0) return { ok: false, error: 'تو این بازی نیستی' };
    if (this.colorOf(idx) !== this.turn) return { ok: false, error: 'نوبت تو نیست' };
    this.players[idx].idle = 0;
    this.doRoll();
    return { ok: true };
  }
  doRoll() {
    const a = this.die(), b = this.die();
    this.diceVals = E.diceFor(a, b);
    this.remaining = this.diceVals.slice();
    this.rollSeq += 1;
    this.phase = 'moving';
    this.afterRoll(false);
  }

  // One checker move. `die` is sent by the client so a bear-off with a
  // larger die than needed is unambiguous.
  move(userId, from, to, die) {
    if (this.phase !== 'moving') return { ok: false, error: 'الان نوبت حرکت نیست' };
    const idx = this.idxOf(userId);
    if (idx < 0) return { ok: false, error: 'تو این بازی نیستی' };
    if (this.colorOf(idx) !== this.turn) return { ok: false, error: 'نوبت تو نیست' };
    const f = from === 'bar' ? 'bar' : Number(from);
    const t = to === 'off' ? 'off' : Number(to);
    const d = Number(die);
    const m = this.legal().find((x) => x.from === f && x.to === t && x.die === d);
    if (!m) return { ok: false, error: 'حرکت نامعتبر' };
    this.players[idx].idle = 0;
    this.applyMove(m);
    return { ok: true };
  }
  applyMove(m) {
    const c = this.turn;
    const res = E.apply(this.state, c, m);
    const i = this.remaining.indexOf(m.die);
    if (i >= 0) this.remaining.splice(i, 1);
    this.moveCount += 1;
    this.moves.push({ n: this.moveCount, c, from: m.from, to: m.to, die: m.die, hit: !!res.hit });
    if (this.moves.length > 64) this.moves.shift();
    if (E.finished(this.state, c)) return this.finish(this.idxOfColor(c), 'normal');
    if (this.remaining.length === 0 || this.legal().length === 0) { this.clearTimer(); this.emit(); return this.endTurn(); }
    this.emit();
  }

  // The clock ran out: play for the idle player (roll, then a full turn).
  onTimeout() {
    this._timer = null;
    if (this.phase === 'double') { return this.finish(this.idxOfColor(this.pending.by), 'drop'); }   // no answer = drop
    if (this.phase !== 'roll' && this.phase !== 'moving') return;
    const idx = this.idxOfColor(this.turn);
    const p = this.players[idx];
    p.idle += 1;
    if (p.idle >= this.maxIdle) return this.forfeitIdx(idx, 'idle');
    if (this.phase === 'roll') {
      this.doRoll();
      if (this.phase !== 'moving' || this.remaining.length === 0) return;
    }
    const seq = E.chooseTurn(this.state, this.turn, this.remaining, 'normal');
    for (const m of seq) {
      if (this.phase !== 'moving') break;
      this.applyMove(m);
    }
    if (this.phase === 'moving') { this.clearTimer(); this.endTurn(); }
  }

  // ---- doubling cube ----
  canDoubleNow(userId) {
    const idx = this.idxOf(userId);
    if (!this.cubeOn || this.phase !== 'roll' || idx < 0 || this.colorOf(idx) !== this.turn) return false;
    if (this.turnNo < 2) return false;                          // not on the opening move
    if (this.cube.value >= NARDI_CUBE_MAX) return false;
    if (this.cube.owner !== null && this.cube.owner !== this.turn) return false;
    const extra = this.stake * this.cube.value;
    return this.players.every((p) => this.canAfford(p.userId, extra));
  }
  offerDouble(userId) {
    if (!this.cubeOn) return { ok: false, error: 'مکعب دوبل در این بازی فعال نیست' };
    if (this.phase !== 'roll') return { ok: false, error: 'الان نمی‌شود دوبل کرد' };
    const idx = this.idxOf(userId);
    if (idx < 0) return { ok: false, error: 'تو این بازی نیستی' };
    if (this.colorOf(idx) !== this.turn) return { ok: false, error: 'نوبت تو نیست' };
    if (this.turnNo < 2) return { ok: false, error: 'در اولین حرکت دوبل ممکن نیست' };
    if (this.cube.value >= NARDI_CUBE_MAX) return { ok: false, error: 'مکعب به سقف ×' + NARDI_CUBE_MAX + ' رسیده' };
    if (this.cube.owner !== null && this.cube.owner !== this.turn) return { ok: false, error: 'مکعب دست حریف است' };
    if (!this.canDoubleNow(userId)) return { ok: false, error: 'موجودی یکی از شما برای دوبل کافی نیست' };
    this.players[idx].idle = 0;
    this.pending = { by: this.turn };
    this.phase = 'double';
    this.arm(this.doubleMs);
    this.emit();
    return { ok: true };
  }
  async respondDouble(userId, accept) {
    if (this.phase !== 'double' || !this.pending) return { ok: false, error: 'دوبلی در انتظار نیست' };
    const idx = this.idxOf(userId);
    if (idx < 0) return { ok: false, error: 'تو این بازی نیستی' };
    const doublerIdx = this.idxOfColor(this.pending.by);
    if (idx === doublerIdx) return { ok: false, error: 'باید حریف جواب بدهد' };
    this.players[idx].idle = 0;
    if (!accept) { this.finish(doublerIdx, 'drop'); return { ok: true }; }
    const extra = this.stake * this.cube.value;
    // Claim the response synchronously BEFORE any await: a second accept
    // (or a timeout-drop) must not charge/inflate the cube twice.
    this.pending = null; this.phase = 'charging'; this.clearTimer();
    const r = await this.charge(extra);
    if (this.phase === 'finished') {
      // Match ended (resign/disconnect) while charging: the extra stake
      // was not part of the settled pot, so refund it whole.
      if (r.ok && this.refundCharge) await this.refundCharge(extra);
      return { ok: false, error: 'بازی تمام شده' };
    }
    if (!r.ok) {
      if (r.error === 'games_stopped') {                          // stop voids the double, nobody drops
        this.phase = 'roll'; this.arm(this.rollMs); this.emit();
        return { ok: false, error: 'بازی موقتاً متوقف است؛ دوبل لغو شد' };
      }
      if (r.failed === this.players[doublerIdx].userId) {         // the doubler can no longer pay: the offer is void
        this.phase = 'roll'; this.arm(this.rollMs); this.emit();
        return { ok: false, error: 'موجودی دوبل‌کننده کافی نیست؛ دوبل لغو شد' };
      }
      this.finish(doublerIdx, 'drop');                            // the taker cannot pay: counts as a drop
      return { ok: false, error: 'موجودی کافی برای پذیرفتن نداری' };
    }
    this.cube.value *= 2; this.cube.owner = this.colorOf(idx);
    this.paid = this.stake * this.cube.value;
    this.phase = 'roll'; this.arm(this.rollMs); this.emit();
    return { ok: true };
  }

  resign(userId) {
    if (this.phase === 'finished') return { ok: false, error: 'بازی تمام شده' };
    const idx = this.idxOf(userId);
    if (idx < 0) return { ok: false, error: 'تو این بازی نیستی' };
    this.forfeitIdx(idx, 'resign');
    return { ok: true };
  }
  forfeit(userId) { return this.resign(userId); }
  playerDisconnected(userId) {
    if (this.phase === 'finished') return;
    const idx = this.idxOf(userId);
    if (idx < 0) return;
    this.forfeitIdx(idx, 'left');
  }
  forfeitIdx(idx, how) { this.finish(1 - idx, how); }

  finish(winnerIdx, how) {
    if (this.phase === 'finished') return; // onEnd (payout) exactly once
    this.clearTimer();
    this.phase = 'finished';
    this.winner = winnerIdx;
    const wc = this.colorOf(winnerIdx);
    this.result = { how, value: how === 'normal' ? E.gameValue(this.state, wc) : 1 };
    this.emit();
    if (this.onEnd) this.onEnd(this);
  }

  stateFor(viewerId) {
    const myIdx = this.idxOf(viewerId);
    const s = this.state;
    return {
      game: 'nardi',
      matchId: this.id,
      stake: this.stake,
      pot: this.pot,
      priv: this.priv,
      cubeOn: this.cubeOn,
      cube: { value: this.cube.value, owner: this.cube.owner },
      cubeMax: NARDI_CUBE_MAX,
      paid: this.paid,
      doubleBy: this.pending ? this.pending.by : null,
      canDouble: viewerId != null && this.canDoubleNow(viewerId),
      canAccept: !!this.pending && myIdx >= 0 && this.colorOf(myIdx) !== this.pending.by &&
        this.canAfford(viewerId, this.stake * this.cube.value),
      phase: this.phase,
      turn: this.turn,
      myIdx,
      myColor: myIdx < 0 ? null : this.colorOf(myIdx),
      board: { pts: s.pts.slice(), bar: { w: s.bar.w, b: s.bar.b }, off: { w: s.off.w, b: s.off.b } },
      dice: this.diceVals ? this.diceVals.slice() : null,
      remaining: this.remaining.slice(),
      opening: this.opening,
      rollSeq: this.rollSeq,
      passSeq: this.passSeq,
      lastPass: this.lastPass,
      turnNo: this.turnNo,
      moveCount: this.moveCount,
      moves: this.moves.slice(-KEEP_MOVES),
      msLeft: this.deadline ? Math.max(0, this.deadline - Date.now()) : 0,
      winner: this.winner,
      result: this.result,
      players: this.players.map((p, i) => ({
        userId: p.userId, name: p.name, color: this.colorOf(i), idle: p.idle,
        pips: E.pips(s, this.colorOf(i)), off: s.off[this.colorOf(i)],
      })),
    };
  }
}

module.exports = { NardiMatch, NARDI_CUBE_MAX, NARDI_DOUBLE_MS, NARDI_STAKES, NARDI_ROLL_MS, NARDI_MOVE_MS, NARDI_MAX_IDLE };
