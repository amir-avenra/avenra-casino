// Hokm (حکم) — online 2v2, server-authoritative.
// Seats 0..3 sit around the table; team = seat % 2 (0 & 2 are partners).
// The server shuffles and deals, validates every card (follow suit), runs
// every clock and plays for anyone who is a bot, timed out, disconnected or
// has left. Rules are the same as the single-player table:
//   * hand 1: the hakem is whoever gets the first Ace when cards are dealt
//     one at a time from a random seat (the "ace race");
//   * the hakem sees his first 5 cards and names the trump (30 s), then
//     everybody gets the rest (13 each) and the hakem leads;
//   * a hand is won by the first team to 7 tricks: 1 point, 2 points for a
//     kot (7-0) by the hakem's team, 3 points for a kot AGAINST the hakem;
//   * if the hakem's team wins he stays hakem, otherwise the seat to his
//     right ((hakem + 1) % 4) becomes hakem;
//   * the match ends after hand 7 or later as soon as the points differ.
//
// Money (stake > 0 only exists when 4 real players sat down; every player
// is charged `stake` at the start and the server does that, not this
// class): each non-forfeited member of the winning team is paid 2 x stake,
// a player who leaves forfeits their stake. A match with bots in it is free
// (stake 0), so a bot can never take or hand out coins.
//
// Phases: waiting -> ace (first hand only) -> trump -> deal -> play ->
// between -> (trump ...) -> finished.
const crypto = require('crypto');
const AI = require('./hokm-ai');

const HOKM_STAKES = [10, 25, 50];
const MAX_HANDS = 21;            // safety net: a tie this long is broken by the last hand
const WIN_TRICKS = 7;
const EMOTES = ['gg', 'nice', 'oops', 'hurry', 'wow', 'thanks', 'sad', 'fire'];
const EMOTE_GAP_MS = 2500;

const DEFAULT_TIMING = {
  aceIntro: 1600,      // title sits before the first ace-race card
  aceStep: 700,        // one ace-race card
  aceOutro: 5000,      // the ace announcement stays up
  trumpMs: 30000,      // hakem's time to name the trump
  turnMs: 15000,       // time to play a card
  paceMs: 950,         // beat after each card
  trickMs: 2200,       // the full trick stays on the table (claim + sweep animation)
  dealMs: 2200,        // the rest of the cards are dealt (client animation)
  betweenMs: 3500,     // hand result banner
  finishMs: 1800,      // last hand result, then the match result
  botMin: 700, botMax: 1500,   // a bot "thinks" this long
  forfeitMs: 120000,   // disconnected this long = forfeit
  autopilotAfter: 2,   // consecutive timeouts before the AI takes the seat
};

let _nextId = 1;

function newDeck() {
  const d = [];
  for (const s of AI.SUITS) for (let r = 2; r <= 14; r++) d.push({ s, r });
  return d;
}
function shuffle(a, rnd) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = rnd(i + 1);
    const t = a[i]; a[i] = a[j]; a[j] = t;
  }
  return a;
}

class HokmMatch {
  constructor(opts = {}) {
    this.id = 'hk' + (_nextId++) + '_' + Date.now().toString(36);
    this.stake = Math.max(0, opts.stake | 0);   // cents each; 0 = free (bots / friends)
    this.priv = !!opts.priv;                    // friend room: not in the public feed or stats
    this.t = Object.assign({}, DEFAULT_TIMING, opts.timing || {});
    this.rnd = opts.rnd || ((n) => crypto.randomInt(n));
    this.seats = [null, null, null, null];
    this.phase = 'waiting';
    this.handNo = 0;
    this.points = [0, 0];
    this.handResults = [];
    this.hakem = -1;
    this.nextHakem = -1;
    this.hakemHow = null;       // 'ace' | 'stayed' | 'moved'
    this.trump = null;
    this.hands = [[], [], [], []];
    this.tricks = [0, 0];
    this.trick = [];            // [{ seat, card, n }]
    this.trickWinner = -1;      // set while the finished trick is still on the table
    this.lastTrick = null;
    this.leader = -1;
    this.turn = -1;             // -1 between cards
    this.playSeq = 0;           // total cards played in the match (clients animate each once)
    this.mem = AI.newMem();
    this.ace = null;
    this.deadline = 0;
    this.winner = -1;
    this.result = null;
    this.lastEmote = null;
    this._emoteAt = new Map();
    this._timer = null;
    this.fast = false;          // nobody human left: play it out quickly
    this.onState = null;
    this.onEnd = null;
    this.onForfeit = null;      // (userId, how) -> void
  }

  // ---- seating -----------------------------------------------------------
  sit(seat, userId, name) {
    if (this.phase !== 'waiting') return { ok: false, error: 'بازی شروع شده' };
    if (seat < 0 || seat > 3 || this.seats[seat]) return { ok: false, error: 'صندلی پر است' };
    if (this.seatOf(userId) >= 0) return { ok: false, error: 'قبلاً نشسته‌ای' };
    this.seats[seat] = { userId, name, isBot: false, connected: true, forfeited: false, autopilot: false, timeouts: 0, dcTimer: null };
    return { ok: true };
  }
  sitBot(seat, name) {
    if (this.phase !== 'waiting' || seat < 0 || seat > 3 || this.seats[seat]) return { ok: false, error: 'صندلی پر است' };
    this.seats[seat] = { userId: null, name, isBot: true, connected: true, forfeited: false, autopilot: false, timeouts: 0, dcTimer: null };
    return { ok: true };
  }
  seatOf(userId) { return userId == null ? -1 : this.seats.findIndex((s) => s && s.userId === userId); }
  humans() { return this.seats.filter((s) => s && !s.isBot); }
  isFull() { return this.seats.every(Boolean); }
  hasBots() { return this.seats.some((s) => s && s.isBot); }
  emit() { if (this.onState) this.onState(); }

  // Does the AI play this seat right now?
  controlled(i) {
    const s = this.seats[i];
    return !!s && (s.isBot || s.forfeited || s.autopilot || !s.connected);
  }
  activeHumans() { return this.humans().filter((s) => !s.forfeited); }

  // ---- timers ------------------------------------------------------------
  _ms(ms) { return this.fast ? 0 : ms; }
  _sched(ms, fn) {
    this._clear();
    const d = this._ms(ms);
    this.deadline = Date.now() + d;
    this._pendingFn = fn;
    this._timer = setTimeout(() => { this._timer = null; this._pendingFn = null; fn(); }, d);
  }
  _clear() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    this._pendingFn = null;
    this.deadline = 0;
  }
  _think() { return this.t.botMin + this.rnd(Math.max(1, this.t.botMax - this.t.botMin + 1)); }

  // ---- flow --------------------------------------------------------------
  start() {
    if (this.phase !== 'waiting') return { ok: false, error: 'بازی شروع شده' };
    if (!this.isFull()) return { ok: false, error: 'میز کامل نیست' };
    if (this.stake > 0 && this.hasBots()) return { ok: false, error: 'بازی با ربات شرط ندارد' };
    this.handNo = 0;
    // Ace race: one card at a time from a random seat until the first Ace.
    const deck = shuffle(newDeck(), this.rnd);
    deck.forEach((c, i) => { c.id = i + 1; });
    const start = this.rnd(4);
    const seq = [];
    for (let i = 0; i < deck.length; i++) {
      seq.push({ seat: (start + i) % 4, card: deck[i] });
      if (deck[i].r === 14) break;
    }
    const total = this.t.aceIntro + seq.length * this.t.aceStep + this.t.aceOutro;
    this.ace = { start, seq, winner: seq[seq.length - 1].seat, introMs: this.t.aceIntro, stepMs: this.t.aceStep, outroMs: this.t.aceOutro, totalMs: total };
    this.nextHakem = this.ace.winner;
    this.hakemHow = 'ace';
    this.phase = 'ace';
    this._sched(total, () => this._beginHand());
    this.emit();
    return { ok: true };
  }

  _beginHand() {
    this.handNo++;
    this.hakem = this.nextHakem;
    const deck = shuffle(newDeck(), this.rnd);
    deck.forEach((c, i) => { c.id = i + 1; });
    for (let s = 0; s < 4; s++) this.hands[s] = deck.slice(s * 13, s * 13 + 13);
    this.trump = null;
    this.tricks = [0, 0];
    this.trick = [];
    this.trickWinner = -1;
    this.lastTrick = null;
    this.leader = this.hakem;
    this.turn = -1;
    this.mem = AI.newMem();
    this.phase = 'trump';
    if (this.controlled(this.hakem)) this._sched(this._think() + 600, () => this._autoTrump(false));
    else this._sched(this.t.trumpMs, () => this._autoTrump(true));
    this.emit();
  }

  _autoTrump(timedOut) {
    if (this.phase !== 'trump') return;
    const s = this.seats[this.hakem];
    if (timedOut && s) this._noteTimeout(s);
    this._setTrump(AI.chooseTrump(this.hands[this.hakem].slice(0, 5)));
  }
  _noteTimeout(s) {
    s.timeouts++;
    if (s.timeouts >= this.t.autopilotAfter) s.autopilot = true;
  }
  _setTrump(suit) {
    this.trump = suit;
    this.phase = 'deal';
    this._sched(this.t.dealMs, () => this._startPlay());
    this.emit();
  }
  _startPlay() {
    this.phase = 'play';
    this.turn = this.leader;
    this._armTurn();
  }
  _armTurn() {
    if (this.phase !== 'play' || this.turn < 0) return;
    const seat = this.turn;
    if (this.controlled(seat)) this._sched(this._think(), () => this._botPlay());
    else this._sched(this.t.turnMs, () => this._humanTimeout());
    this.emit();
  }
  // A seat's control changed (left / dropped): re-arm whatever is waiting on it.
  _retime(seat) {
    if (this.phase === 'trump' && seat === this.hakem && this.controlled(seat)) {
      this._sched(this._think() + 600, () => this._autoTrump(false));
    } else if (this.phase === 'play' && this.turn === seat && this.controlled(seat)) {
      this._sched(this._think(), () => this._botPlay());
    }
  }

  _botPlay() {
    if (this.phase !== 'play' || this.turn < 0) return;
    const seat = this.turn, hand = this.hands[seat];
    let card = AI.chooseCard({ seat, hand, trick: this.trick, trump: this.trump, hakem: this.hakem, mem: this.mem });
    if (!card || !AI.legalCards(hand, this.trick).some((c) => c.id === card.id)) card = AI.autoCard(hand, this.trick, this.trump);
    this._apply(seat, card);
  }
  _humanTimeout() {
    if (this.phase !== 'play' || this.turn < 0) return;
    const seat = this.turn, s = this.seats[seat];
    if (s) this._noteTimeout(s);
    this._apply(seat, AI.autoCard(this.hands[seat], this.trick, this.trump));
  }

  _apply(seat, card) {
    const hand = this.hands[seat];
    hand.splice(hand.findIndex((c) => c.id === card.id), 1);
    AI.remember(this.mem, this.trick, seat, card);   // before the card joins the trick
    this.trick.push({ seat, card, n: ++this.playSeq });
    this.turn = -1;
    if (this.trick.length < 4) {
      const next = (seat + 1) % 4;
      this._sched(this.t.paceMs, () => { this.turn = next; this._armTurn(); });
    } else {
      const w = AI.trickWinner(this.trick, this.trump);
      this.trickWinner = w;
      this._sched(this.t.trickMs, () => this._resolveTrick(w));
    }
    this.emit();
  }

  _resolveTrick(w) {
    const team = w % 2;
    this.tricks[team]++;
    this.lastTrick = { winner: w, cards: this.trick.map((t) => ({ seat: t.seat, card: t.card })) };
    this.trick = [];
    this.trickWinner = -1;
    if (this.tricks[team] >= WIN_TRICKS) return this._endHand(team);
    this.leader = w;
    this.turn = w;
    this._armTurn();
  }

  _endHand(winTeam) {
    const hakemTeam = this.hakem % 2;
    const kot = this.tricks[1 - winTeam] === 0;
    const hakemWon = winTeam === hakemTeam;
    const pts = kot ? (hakemWon ? 2 : 3) : 1;
    this.points[winTeam] += pts;
    this.handResults.push({ n: this.handNo, hakem: this.hakem, winTeam, tricks: this.tricks.slice(), kot, pts });
    this.nextHakem = hakemWon ? this.hakem : (this.hakem + 1) % 4;
    this.hakemHow = hakemWon ? 'stayed' : 'moved';
    this.turn = -1;
    this.phase = 'between';
    const tied = this.points[0] === this.points[1];
    const over = (this.handNo >= 7 && !tied) || this.handNo >= MAX_HANDS;
    if (over) {
      const team = tied ? winTeam : (this.points[0] > this.points[1] ? 0 : 1);
      this._sched(this.t.finishMs, () => this._finish(team, 'points'));
    } else {
      this._sched(this.t.betweenMs, () => this._beginHand());
    }
    this.emit();
  }

  _finish(team, how) {
    if (this.phase === 'finished') return; // onEnd (payout) exactly once
    this._clear();
    for (const s of this.seats) if (s && s.dcTimer) { clearTimeout(s.dcTimer); s.dcTimer = null; }
    this.phase = 'finished';
    this.turn = -1;
    this.winner = team;
    this.result = { winnerTeam: team, points: this.points.slice(), how, hands: this.handResults.length, payouts: {}, settled: false };
    this.emit();
    if (this.onEnd) this.onEnd(this);
  }

  // ---- player actions ----------------------------------------------------
  playCard(userId, cardId) {
    if (this.phase !== 'play') return { ok: false, error: 'الان وقت بازی نیست' };
    const seat = this.seatOf(userId);
    if (seat < 0) return { ok: false, error: 'تو در این بازی نیستی' };
    if (this.seats[seat].forfeited) return { ok: false, error: 'از بازی بیرون آمده‌ای' };
    if (this.turn !== seat) return { ok: false, error: 'نوبت تو نیست' };
    const card = this.hands[seat].find((c) => c.id === cardId);
    if (!card) return { ok: false, error: 'این کارت را نداری' };
    if (!AI.legalCards(this.hands[seat], this.trick).some((c) => c.id === card.id)) {
      return { ok: false, error: 'باید خالِ بازی‌شده را دنبال کنی' };
    }
    const s = this.seats[seat];
    s.timeouts = 0; s.autopilot = false;
    this._apply(seat, card);
    return { ok: true };
  }

  chooseTrump(userId, suit) {
    if (this.phase !== 'trump') return { ok: false, error: 'الان وقت انتخاب حکم نیست' };
    const seat = this.seatOf(userId);
    if (seat !== this.hakem) return { ok: false, error: 'حاکم تو نیستی' };
    if (!AI.SUITS.includes(suit)) return { ok: false, error: 'خال نامعتبر' };
    const s = this.seats[seat];
    s.timeouts = 0; s.autopilot = false;
    this._setTrump(suit);
    return { ok: true };
  }

  emote(userId, key) {
    const seat = this.seatOf(userId);
    if (seat < 0 || this.phase === 'finished' || this.phase === 'waiting') return { ok: false };
    if (!EMOTES.includes(key)) return { ok: false, error: 'پیام نامعتبر' };
    const now = Date.now();
    if (now - (this._emoteAt.get(userId) || 0) < EMOTE_GAP_MS) return { ok: false, error: 'کمی آهسته‌تر' };
    this._emoteAt.set(userId, now);
    this.lastEmote = { seat, key, n: (this.lastEmote ? this.lastEmote.n : 0) + 1 };
    this.emit();
    return { ok: true };
  }

  // Leaving mid-match = forfeit: the AI plays the seat to the end.
  leave(userId, how) {
    const seat = this.seatOf(userId);
    if (seat < 0 || this.phase === 'finished') return { ok: false };
    const s = this.seats[seat];
    if (s.forfeited) return { ok: true };
    if (s.dcTimer) { clearTimeout(s.dcTimer); s.dcTimer = null; }
    s.forfeited = true;
    if (this.onForfeit) this.onForfeit(userId, how || 'leave');
    this._retime(seat);
    this._checkFast();
    this.emit();
    return { ok: true };
  }

  playerDisconnected(userId) {
    const seat = this.seatOf(userId);
    if (seat < 0 || this.phase === 'finished' || this.phase === 'waiting') return;
    const s = this.seats[seat];
    if (s.forfeited || !s.connected) return;
    s.connected = false;
    s.dcTimer = setTimeout(() => { s.dcTimer = null; this.leave(userId, 'disconnect'); }, this.t.forfeitMs);
    this._retime(seat);
    this.emit();
  }
  playerReconnected(userId) {
    const seat = this.seatOf(userId);
    if (seat < 0) return;
    const s = this.seats[seat];
    if (s.dcTimer) { clearTimeout(s.dcTimer); s.dcTimer = null; }
    s.connected = true;
    s.timeouts = 0; s.autopilot = false;
    this.emit();
  }

  // Everybody real has left: finish the game in the background, quickly.
  _checkFast() {
    if (this.fast || this.phase === 'finished' || this.phase === 'waiting') return;
    if (this.activeHumans().length > 0) return;
    this.fast = true;
    // restart the pending timer with no delay
    if (this._timer) {
      clearTimeout(this._timer);
      const fn = this._pendingFn;
      this._timer = null;
      if (fn) setTimeout(fn, 0);
    }
  }

  // ---- settlement info (the server moves the coins) ----------------------
  settlement() {
    if (this.stake <= 0) return { kind: 'free' };
    const hs = this.humans();
    if (hs.every((s) => s.forfeited)) return { kind: 'void', refund: hs.map((s) => s.userId) };
    const winners = [], losers = [];
    for (const s of hs) {
      const team = this.seatOf(s.userId) % 2;
      if (team === this.winner && !s.forfeited) winners.push(s.userId); else losers.push(s.userId);
    }
    return { kind: 'paid', stake: this.stake, payoutEach: 2 * this.stake, winners, losers };
  }

  // ---- what a client may see ---------------------------------------------
  stateFor(viewerId) {
    const me = this.seatOf(viewerId);
    const inTrump = this.phase === 'trump';
    let myHand = [];
    if (me >= 0 && this.hands[me].length) {
      if (inTrump) myHand = me === this.hakem ? this.hands[me].slice(0, 5) : [];
      else if (this.phase === 'deal' || this.phase === 'play' || this.phase === 'between') myHand = this.hands[me].slice();
    }
    const count = (i) => {
      if (this.phase === 'trump') return i === this.hakem ? 5 : 0;
      if (this.phase === 'deal' || this.phase === 'play' || this.phase === 'between') return this.hands[i].length;
      return 0;
    };
    return {
      game: 'hokm',
      matchId: this.id,
      stake: this.stake,
      free: this.stake === 0,
      priv: this.priv,
      phase: this.phase,
      mySeat: me,
      seats: this.seats.map((s, i) => ({
        seat: i,
        userId: s ? s.userId : null,
        name: s ? s.name : '',
        isBot: !!(s && s.isBot),
        connected: !!(s && s.connected),
        forfeited: !!(s && s.forfeited),
        auto: this.controlled(i),
        cards: count(i),
      })),
      hand: myHand,
      hakem: this.hakem,
      nextHakem: this.nextHakem,
      hakemHow: this.hakemHow,
      trump: this.trump,
      handNo: this.handNo,
      turn: this.turn,
      leader: this.leader,
      msLeft: this.deadline ? Math.max(0, this.deadline - Date.now()) : 0,
      timing: { turnMs: this.t.turnMs, trumpMs: this.t.trumpMs, paceMs: this.t.paceMs, trickMs: this.t.trickMs, dealMs: this.t.dealMs },
      tricks: this.tricks.slice(),
      points: this.points.slice(),
      handResults: this.handResults.slice(-MAX_HANDS),
      trick: this.trick.map((t) => ({ seat: t.seat, card: t.card, n: t.n })),
      trickWinner: this.trickWinner,
      lastTrick: this.lastTrick,
      playSeq: this.playSeq,
      ace: this.phase === 'ace' ? this.ace : null,
      lastEmote: this.lastEmote,
      winner: this.winner,
      result: this.result ? Object.assign({}, this.result, {
        myDelta: viewerId != null && this.result.payouts ? (this.result.payouts[viewerId] || 0) : 0,
        myTeamWon: me >= 0 ? me % 2 === this.winner : null,
      }) : null,
    };
  }
}

module.exports = { HokmMatch, HOKM_STAKES, EMOTES, MAX_HANDS, WIN_TRICKS, DEFAULT_TIMING };
