// Server-authoritative Texas Hold'em table (6-max, pot-limit, blinds 10/20).
// No bots: every seat is a real connected player.
// The table never leaks hole cards: stateFor(viewerId) only includes the
// viewer's own hole cards (and, at showdown, the revealed cards of players
// who reached showdown).
const { evalBestHoldem, cmpScore, newDeck } = require('./holdem');
const { decideBotAction, rebuyHouseBot, botDelayMs, BOT_USER_ID } = require('./bot-player');
const { avatarUrlFor } = require('./avatars');

const SB = 1;
const BB = 2;
const MIN_BUYIN = 10;
const MAX_BUYIN = 200;
// A broke player (stack below the big blind) gets this long to top up
// before they are stood up from the table.
const BROKE_TIMEOUT_MS = 30000;

// Money is stored in cents (integers); display it as dollars.
function fmtUsd(cents) { return '$' + (Number(cents) / 100).toFixed(2); }
const MAX_SEATS = 6;

// Pause between two turns, for HUMAN players: after someone acts, the
// next player cannot act for this long, so everyone can watch the game
// and understand what just happened instead of cards being played one
// after another with no rhythm. Amir asked for this explicitly
// (2026-12-10): "اگه قرار باشه افراد واقعی پشت هم کارت بزارن دیگه خیلی
// بدون قانون میشه". Default 3s; the 30s turn timer starts only AFTER
// the pause, so it never eats into anyone's thinking time. The bot
// does NOT get this pause on top of its own delay — its random 4–7s
// (botDelayMs) already is the gap. Tests set TURN_PAUSE_MS=0.
function turnPauseMs() {
  const fixed = Number(process.env.TURN_PAUSE_MS);
  if (Number.isFinite(fixed) && fixed >= 0) return fixed;
  return 3000; // 3s breather between human turns
}

function nextSeat(seats, from, pred) {
  for (let i = 1; i <= MAX_SEATS; i++) {
    const s = (from + i) % MAX_SEATS;
    if (seats[s] && (!pred || pred(seats[s], s))) return s;
  }
  return -1;
}

class Table {
  constructor(id, name, opts = {}) {
    this.id = id;
    this.name = name;
    this.turnSeconds = opts.turnSeconds || Number(process.env.TURN_SECONDS || 30);
    this.startDelayMs = opts.startDelayMs || 4000;
    this.brokeTimeoutMs = opts.brokeTimeoutMs || BROKE_TIMEOUT_MS;
    this.seats = Array(MAX_SEATS).fill(null);
    this.stage = 'idle'; // idle | preflop | flop | turn | river | showdown
    this.board = [];
    this.deck = null;
    this.pot = 0;
    this.currentBet = 0;
    this.lastRaise = BB; // size of the last bet/raise (min re-raise = this, at least BB)
    this.dealer = -1;
    this.turn = -1;
    this.lastResult = null;
    this.handNo = 0;
    this.collecting = false; // Hokm-style card pick-up at hand end
    this.handPlayers = []; // seat indexes dealt into the current hand
    this.handContrib = Array(MAX_SEATS).fill(0); // chips put in per seat (kept even if the seat leaves mid-hand)
    this.onState = null; // set by server: () => broadcast()
    this.onHandEnd = null; // set by server: (table) => record result to feed/stats
    this._turnTimer = null;
    this._pauseTimer = null; // pending inter-turn pause (startTurn)
    this._startTimer = null;
    this._brokeTimers = {}; // userId -> timeout (broke player top-up grace)
  }

  seatOf(userId) {
    return this.seats.findIndex((s) => s && s.userId === userId);
  }

  players() {
    return this.seats.filter(Boolean);
  }

  // Players dealt into the current/next hand: seated, in the hand, stack > 0.
  eligible() {
    return this.seats
      .map((s, i) => ({ s, i }))
      .filter(({ s }) => s && s.stack >= BB && !s.sittingOut)
      .map(({ i }) => i);
  }

  emit() { if (this.onState) this.onState(); }

  lobbyInfo() {
    return {
      id: this.id,
      name: this.name,
      game: 'Holdem',
      stakes: fmtUsd(SB) + '/' + fmtUsd(BB),
      seats: this.players().length,
      maxSeats: MAX_SEATS,
      stage: this.stage,
      pot: this.pot,
    };
  }

  join() { return { ok: true }; }

  sit(userId, name, seatIdx, buyin, coins) {
    if (!Number.isInteger(seatIdx) || seatIdx < 0 || seatIdx >= MAX_SEATS) return { ok: false, error: 'صندلی نامعتبر است' };
    if (this.seats[seatIdx]) return { ok: false, error: 'این صندلی پر است' };
    if (this.seatOf(userId) >= 0) return { ok: false, error: 'قبلاً سر این میز نشسته‌ای' };
    if (!Number.isSafeInteger(buyin) || buyin < MIN_BUYIN || buyin > MAX_BUYIN) {
      return { ok: false, error: `ورودی باید بین ${fmtUsd(MIN_BUYIN)} تا ${fmtUsd(MAX_BUYIN)} باشد` };
    }
    if (coins < buyin) return { ok: false, error: 'دلار کافی نداری' };
    this.seats[seatIdx] = {
      userId, name, stack: buyin, bet: 0, folded: false,
      hole: [], contrib: 0, acted: false, disconnected: false, sittingOut: false,
    };
    this.lastResult = null;
    this.maybeStart();
    this.emit();
    return { ok: true, buyin };
  }

  topup(userId, amount, coins) {
    const i = this.seatOf(userId);
    if (i < 0) return { ok: false, error: 'سر میز نیستی' };
    const seat = this.seats[i];
    if (this.stage !== 'idle' && seat.inHand) {
      return { ok: false, error: 'وسط دست نمی‌شود چیپ اضافه کرد' };
    }
    if (!Number.isSafeInteger(amount) || amount < 1 || seat.stack + amount > MAX_BUYIN) {
      return { ok: false, error: `استک هر بازیکن حداکثر ${fmtUsd(MAX_BUYIN)} است` };
    }
    if (coins < amount) return { ok: false, error: 'دلار کافی نداری' };
    seat.stack += amount;
    // Topped up enough to play again: clear the broke state and restart
    // the game if there are now 2 eligible players (this is what was
    // missing — a top-up used to leave the table stuck waiting).
    if (seat.stack >= BB) {
      if (this._brokeTimers[userId]) {
        clearTimeout(this._brokeTimers[userId]);
        delete this._brokeTimers[userId];
      }
      seat.broke = false;
    }
    this.maybeStart();
    this.emit();
    return { ok: true, amount };
  }

  // Leave: fold if in a hand, return stack as coins.
  leave(userId) {
    const i = this.seatOf(userId);
    if (i < 0) return { ok: false, error: 'سر میز نیستی' };
    if (this._brokeTimers[userId]) {
      clearTimeout(this._brokeTimers[userId]);
      delete this._brokeTimers[userId];
    }
    const seat = this.seats[i];
    if (seat.inHand && !seat.folded) this.foldSeat(i, true);
    const back = seat.stack;
    this.seats[i] = null;
    this.emit();
    return { ok: true, back };
  }

  playerDisconnected(userId) {
    const i = this.seatOf(userId);
    if (i < 0) return;
    const seat = this.seats[i];
    seat.disconnected = true;
    if (this.stage === 'idle' || !seat.inHand) {
      // Not in a hand: stand up at once, chips back.
      const back = seat.stack;
      this.seats[i] = null;
      if (this._onStand) this._onStand(userId, back);
    }
    this.emit();
  }

  // A disconnected mid-hand player is back (rejoined the table): they are
  // online again, so every other player sees the green dot, not "offline".
  playerReconnected(userId) {
    const i = this.seatOf(userId);
    if (i < 0) return;
    const seat = this.seats[i];
    if (!seat.disconnected) return;
    seat.disconnected = false;
    this.emit();
  }

  maybeStart() {
    if (this.stage !== 'idle' || this._startTimer) return;
    if (this.eligible().length >= 2) {
      this._startTimer = setTimeout(() => {
        this._startTimer = null;
        if (this.stage === 'idle' && this.eligible().length >= 2) this.startHand();
      }, this.startDelayMs);
    }
  }

  // After a hand, a player whose stack fell below the big blind is
  // broke: they get BROKE_TIMEOUT_MS to top up, then they are stood
  // up from the table (chips returned). The house bot is exempt — it
  // rebuys itself. The client shows the broke prompt from seat.broke.
  checkBroke() {
    this.seats.forEach((s, i) => {
      if (!s || s.userId === BOT_USER_ID) return;
      if (s.stack < BB) {
        if (!this._brokeTimers[s.userId]) {
          s.broke = true;
          this._brokeTimers[s.userId] = setTimeout(() => {
            delete this._brokeTimers[s.userId];
            const j = this.seatOf(s.userId);
            if (j < 0) return;
            const seat = this.seats[j];
            if (!seat) return;
            if (seat.stack >= BB) { seat.broke = false; this.emit(); return; }
            // Still broke: stand up, chips back.
            const back = seat.stack;
            this.seats[j] = null;
            if (this._onStand) this._onStand(s.userId, back);
            this.emit();
            this.maybeStart();
          }, this.brokeTimeoutMs);
        }
      } else {
        if (this._brokeTimers[s.userId]) {
          clearTimeout(this._brokeTimers[s.userId]);
          delete this._brokeTimers[s.userId];
        }
        s.broke = false;
      }
    });
    this.emit();
  }

  startHand() {
    const dealt = this.eligible();
    if (dealt.length < 2) return;
    this.handNo += 1;
    this.handPlayers = dealt.slice();
    this.handContrib = Array(MAX_SEATS).fill(0);
    this.deck = newDeck();
    this.board = [];
    this.pot = 0;
    this.currentBet = 0;
    this.stage = 'preflop';
    this.lastResult = null;
    this.collecting = false;
    // A new hand: nobody has acted yet.
    this.seats.forEach((s) => { if (s) s.lastAction = null; });
    // Dealer moves to the next eligible seat.
    this.dealer = this.dealer < 0
      ? dealt[0]
      : nextSeat(this.seats, this.dealer, (s) => s.stack >= BB && !s.sittingOut);
    if (this.dealer < 0) this.dealer = dealt[0];
    this.seats.forEach((s) => {
      if (!s) return;
      s.inHand = dealt.includes(this.seats.indexOf(s));
      s.folded = false;
      s.bet = 0;
      s.contrib = 0;
      s.acted = false;
      s.hole = s.inHand ? [this.deck.pop(), this.deck.pop()] : [];
    });
    const sbSeat = nextSeat(this.seats, this.dealer, (s) => s.inHand);
    const bbSeat = nextSeat(this.seats, sbSeat, (s) => s.inHand);
    this.bet(sbSeat, SB);
    this.bet(bbSeat, BB);
    this.currentBet = BB;
    // First to act preflop: after the big blind (heads-up: the dealer).
    this.turn = dealt.length === 2 ? this.dealer : nextSeat(this.seats, bbSeat, (s) => s.inHand);
    // Both players all-in from the blinds: no betting is possible.
    const canBet = this.seats.filter((s) => s && s.inHand && !s.folded && s.stack > 0).length;
    if (canBet < 2) { this.runOutBoard(); return; }
    this.armTurnTimer();
    this.emit();
  }

  bet(seatIdx, amount) {
    const seat = this.seats[seatIdx];
    const amt = Math.min(amount, seat.stack);
    seat.stack -= amt;
    seat.bet += amt;
    seat.contrib += amt;
    this.handContrib[seatIdx] += amt;
    this.pot += amt;
    if (seat.bet > this.currentBet) {
      // A raise: remember its size so the minimum re-raise is correct.
      this.lastRaise = seat.bet - this.currentBet;
      this.currentBet = seat.bet;
    }
    return amt;
  }

  needsAction(i) {
    const s = this.seats[i];
    if (!s || !s.inHand || s.folded || s.stack === 0) return false;
    return !s.acted || s.bet < this.currentBet;
  }

  toCall(i) {
    const s = this.seats[i];
    return Math.max(0, this.currentBet - s.bet);
  }

  // Pot-limit max total bet for seat i (after calling).
  potRaiseTo(i) {
    const s = this.seats[i];
    const call = this.toCall(i);
    const maxTotal = s.bet + this.pot + 2 * call;
    return Math.min(maxTotal, s.bet + s.stack);
  }

  // Minimum total bet for a raise by seat i: current bet + the size of
  // the last raise (at least the big blind), capped at the all-in total
  // (a short stack can only raise all-in).
  minRaiseTo(i) {
    const s = this.seats[i];
    const min = this.currentBet + Math.max(BB, this.lastRaise || BB);
    return Math.min(min, s.bet + s.stack);
  }

  armTurnTimer() {
    this.clearTurnTimer();
    if (this.turn < 0 || this.stage === 'idle' || this.stage === 'showdown') return;
    const seat = this.seats[this.turn];
    if (!seat || seat.disconnected) {
      // Disconnected player: give a short grace, then auto-fold/check.
      this._turnEndsAt = Date.now() + 5000;
      this._turnTimer = setTimeout(() => this.timeoutTurn(), 5000);
      return;
    }
    this._turnEndsAt = Date.now() + this.turnSeconds * 1000;
    this._turnTimer = setTimeout(() => this.timeoutTurn(), this.turnSeconds * 1000);
    this.armBot();
  }

  // The house bot acts on its own turn after its random 4–7s delay
  // (botDelayMs) — that delay IS the breather before a bot turn, so no
  // extra inter-turn pause is added for the bot in startTurn().
  armBot() {
    this.clearBotTimer();
    const seat = this.turn >= 0 ? this.seats[this.turn] : null;
    if (!seat || !seat.isBot) return;
    const delay = botDelayMs();
    this._botTimer = setTimeout(() => {
      this._botTimer = null;
      if (this.turn < 0 || this.seats[this.turn] !== seat || !seat.inHand || seat.folded) return;
      // A bot bug must never crash the server: fall back to a safe call.
      try {
        this.action(seat.userId, decideBotAction(this, this.turn));
      } catch (err) {
        console.error('[table] bot action failed:', err.message);
        try { this.action(seat.userId, 'call'); } catch { /* turn timer will fold */ }
      }
    }, delay);
  }

  clearBotTimer() {
    if (this._botTimer) { clearTimeout(this._botTimer); this._botTimer = null; }
  }

  clearTurnTimer() {
    this.clearBotTimer();
    if (this._pauseTimer) { clearTimeout(this._pauseTimer); this._pauseTimer = null; }
    this._turnEndsAt = 0;
    if (this._turnTimer) { clearTimeout(this._turnTimer); this._turnTimer = null; }
  }

  // Hand the turn to seat nxt. For a human, first leave a short pause
  // (turnPauseMs, default 3s) with NO active player (turn = -1): the
  // previous player's action pill stays on screen, nobody's timer runs
  // and nobody can act yet, so everyone can follow the game. Then the
  // turn starts and the 30s timer begins. For the bot there is no extra
  // pause — its own random 4–7s delay is the gap.
  startTurn(nxt) {
    const seat = this.seats[nxt];
    if (!seat || seat.isBot || turnPauseMs() <= 0) {
      this.turn = nxt;
      this.armTurnTimer();
      this.emit();
      return;
    }
    this.turn = -1;
    this.clearTurnTimer();
    this.emit();
    this._pauseTimer = setTimeout(() => {
      this._pauseTimer = null;
      if (this.stage === 'idle' || this.stage === 'showdown') return;
      if (this.turn !== -1) return; // something else already moved on
      this.turn = nxt;
      this.armTurnTimer();
      this.emit();
    }, turnPauseMs());
  }

  timeoutTurn() {
    if (this.turn < 0) return;
    const i = this.turn;
    if (this.toCall(i) === 0) this.doAction(i, 'call');
    else this.doAction(i, 'fold');
  }

  action(userId, action, amount) {
    const i = this.seatOf(userId);
    if (i < 0) return { ok: false, error: 'سر میز نیستی' };
    if (this.turn !== i) return { ok: false, error: 'نوبت تو نیست' };
    if (!['fold', 'call', 'pot', 'raise'].includes(action)) return { ok: false, error: 'حرکت نامعتبر' };
    if (action === 'pot' && this.potRaiseTo(i) <= this.currentBet) {
      return { ok: false, error: 'پات‌ریز ممکن نیست؛ کال کن' };
    }
    if (action === 'fold' && this.toCall(i) === 0) {
      return { ok: false, error: 'شرطی نیست؛ چک کن — فولد لازم نیست' };
    }
    if (action === 'raise') {
      const target = Math.floor(Number(amount));
      const minTo = this.minRaiseTo(i);
      // No-limit: a raise may go up to the player's whole stack (all-in).
      const maxTo = this.seats[i].bet + this.seats[i].stack;
      if (!Number.isFinite(target) || target <= this.currentBet) {
        return { ok: false, error: 'ریز باید بیشتر از شرط فعلی باشد' };
      }
      if (target < minTo) {
        return { ok: false, error: `حداقل ریز تا ${fmtUsd(minTo)} است` };
      }
      if (target > maxTo) {
        return { ok: false, error: `حداکثر شرط (آل‌این) ${fmtUsd(maxTo)} است` };
      }
      this.doAction(i, 'raise', target);
      return { ok: true };
    }
    this.doAction(i, action);
    return { ok: true };
  }

  doAction(i, action, amount) {
    const seat = this.seats[i];
    if (!seat || !seat.inHand) return;
    this.clearTurnTimer();
    seat.acted = true;
    // Record the last action so every player can see what each person
    // did (fold / check / call / bet / raise / all-in, with the amount).
    if (action === 'fold') {
      seat.folded = true;
      seat.lastAction = { type: 'fold' };
    } else if (action === 'call') {
      const amt = this.toCall(i);
      const isAllIn = amt > 0 && amt >= seat.stack;
      seat.lastAction = amt === 0
        ? { type: 'check' }
        : { type: isAllIn ? 'allin' : 'call', amount: amt };
      this.bet(i, amt);
    } else if (action === 'pot' || action === 'raise') {
      const target = action === 'pot' ? this.potRaiseTo(i) : amount;
      const amt = target - seat.bet;
      const isAllIn = amt >= seat.stack;
      // A first bet of the street is a "bet"; raising an existing bet
      // is a "raise"; betting the whole stack is an all-in.
      const kind = isAllIn ? 'allin' : (this.currentBet === 0 ? 'bet' : 'raise');
      seat.lastAction = { type: kind, amount: amt };
      this.bet(i, amt);
      // A raise reopens action for everyone else who can still act.
      this.seats.forEach((s, j) => {
        if (s && j !== i && s.inHand && !s.folded && s.stack > 0) {
          s.acted = s.bet >= this.currentBet;
        }
      });
      seat.acted = true;
    }
    this.emit();
    this.advance();
  }

  foldSeat(i, silent) {
    const seat = this.seats[i];
    if (!seat) return;
    seat.folded = true;
    seat.acted = true;
    seat.lastAction = { type: 'fold' };
    if (this.turn === i) {
      this.clearTurnTimer();
      this.emit();
      this.advance();
    }
  }

  advance() {
    if (this.stage === 'idle' || this.stage === 'showdown') return;
    const alive = this.seats.map((s, i) => ({ s, i })).filter(({ s }) => s && s.inHand && !s.folded);
    if (alive.length === 1) {
      this.endByFold(alive[0].i);
      return;
    }
    let nxt = -1;
    for (let k = 1; k <= MAX_SEATS; k++) {
      const p = (this.turn + k) % MAX_SEATS;
      if (this.needsAction(p)) { nxt = p; break; }
    }
    if (nxt === -1) {
      // Nobody needs to act this street. If fewer than two players in the
      // hand still have chips, no more betting is possible: deal the rest
      // of the board and go straight to showdown (heads-up all-in called).
      const withChips = alive.filter(({ s }) => s.stack > 0).length;
      if (withChips < 2) { this.runOutBoard(); return; }
      this.nextStreet();
      return;
    }
    this.startTurn(nxt);
  }

  // Deal every remaining street at once (no more betting is possible),
  // then showdown.
  runOutBoard() {
    while (this.stage === 'preflop' || this.stage === 'flop' || this.stage === 'turn') {
      if (this.stage === 'preflop') {
        this.stage = 'flop';
        this.board.push(this.deck.pop(), this.deck.pop(), this.deck.pop());
      } else if (this.stage === 'flop') {
        this.stage = 'turn';
        this.board.push(this.deck.pop());
      } else {
        this.stage = 'river';
        this.board.push(this.deck.pop());
      }
    }
    this.showdown();
  }

  nextStreet() {
    // A new street: bets reset and nobody has acted yet this street.
    // lastAction is NOT cleared here: it shows each player's most recent
    // move, and updates when they act in the new street.
    this.seats.forEach((s) => { if (s) { s.bet = 0; s.acted = false; } });
    this.currentBet = 0;
    this.lastRaise = BB; // new street: the minimum bet/raise is the big blind
    if (this.stage === 'preflop') {
      this.stage = 'flop';
      this.board.push(this.deck.pop(), this.deck.pop(), this.deck.pop());
    } else if (this.stage === 'flop') {
      this.stage = 'turn';
      this.board.push(this.deck.pop());
    } else if (this.stage === 'turn') {
      this.stage = 'river';
      this.board.push(this.deck.pop());
    } else if (this.stage === 'river') {
      this.showdown();
      return;
    }
    // First to act postflop: first active player after the dealer.
    const first = nextSeat(this.seats, this.dealer, (s) => s.inHand && !s.folded && s.stack > 0);
    if (first < 0) { this.showdown(); return; }
    this.startTurn(first);
  }

  endByFold(winnerIdx) {
    const winner = this.seats[winnerIdx];
    winner.stack += this.pot;
    // A fold win still shows the winner's cards: everyone sees what the
    // winner was holding (revealed). When the board has 3+ cards (flop,
    // turn or river) the winner's made hand is evaluated and its scoring
    // cards are sent, so the table highlights the hand that was made —
    // the same as at a real showdown. (On a preflop fold there is no
    // board yet, so there is no hand to show and scoring stays empty.)
    let winHand = null;
    let winScoring = [];
    let winFa = '';
    let winEn = '';
    if (this.board.length >= 3) {
      const ev = evalBestHoldem(winner.hole, this.board);
      if (ev) {
        winHand = ev.hand;
        winScoring = ev.scoring;
        winFa = ev.nameFa;
        winEn = ev.nameEn;
      }
    }
    this.lastResult = {
      text: `${winner.name} پات ${fmtUsd(this.pot)} را برد (بقیه فولد کردند).`,
      winners: [{ seat: winnerIdx, name: winner.name, amount: this.pot, handFa: winFa, hand: winHand || winner.hole.slice(), scoring: winScoring }],
      revealed: [{ seat: winnerIdx, name: winner.name, hole: winner.hole.slice(), handFa: winFa, handEn: winEn }],
      byFold: true,
    };
    this.pot = 0;
    this.finishHand();
  }

  showdown() {
    this.clearTurnTimer();
    this.stage = 'showdown';
    const alive = this.seats.map((s, i) => ({ s, i })).filter(({ s }) => s && s.inHand && !s.folded);
    const scored = alive.map(({ s, i }) => ({ i, s, ev: evalBestHoldem(s.hole, this.board) }));
    // Side pots from contribution tiers (folded / left players' chips are
    // in play; handContrib survives a seat leaving mid-hand).
    const levels = [...new Set(this.handPlayers.map((i) => this.handContrib[i]))].sort((a, b) => a - b);
    const payouts = new Map();
    let prev = 0;
    for (const level of levels) {
      let tier = 0;
      this.handPlayers.forEach((i) => {
        tier += Math.min(this.handContrib[i], level) - Math.min(this.handContrib[i], prev);
      });
      prev = level;
      if (tier <= 0) continue;
      const eligible = scored.filter(({ i }) => this.handContrib[i] >= level);
      let best = eligible[0];
      eligible.forEach((e) => { if (cmpScore(e.ev.score, best.ev.score) > 0) best = e; });
      const winners = eligible.filter((e) => cmpScore(e.ev.score, best.ev.score) === 0);
      const share = Math.floor(tier / winners.length);
      let rest = tier - share * winners.length;
      winners.forEach((w, k) => {
        const amt = share + (k === 0 ? rest : 0);
        payouts.set(w.i, (payouts.get(w.i) || 0) + amt);
      });
    }
    const winners = [];
    payouts.forEach((amount, i) => {
      const s = this.seats[i];
      s.stack += amount;
      const ev = scored.find((x) => x.i === i).ev;
      winners.push({ seat: i, name: s.name, amount, handFa: ev.nameFa, handEn: ev.nameEn, hand: ev.hand, scoring: ev.scoring });
    });
    this.lastResult = {
      text: winners.map((w) => `${w.name} با ${w.handFa} ${fmtUsd(w.amount)}`).join(' و ') + ' برد.',
      winners,
      revealed: scored.map(({ i, s, ev }) => ({ seat: i, name: s.name, hole: s.hole, handFa: ev.nameFa, handEn: ev.nameEn })),
    };
    this.pot = 0;
    this.finishHand();
  }

  finishHand() {
    this.stage = 'showdown';
    this.turn = -1;
    this.emit();
    // Record the hand result (feed + player stats) while lastResult,
    // handPlayers and handContrib are still intact — the 8s timer below
    // clears the seats, so this must happen here, not in a timeout.
    if (this.onHandEnd && this.lastResult) {
      try { this.onHandEnd(this); } catch (err) { console.error('[table] onHandEnd failed:', err.message); }
    }
    // Return chips of disconnected players, then schedule the next hand.
    this.seats.forEach((s, i) => {
      if (s && s.disconnected) {
        const back = s.stack;
        this.seats[i] = null;
        if (this._onStand) this._onStand(s.userId, back);
      }
    });
    // Pick-up (Hokm-style collect): 0.8s before the board clears, tell
    // the client the cards are being collected by the winner, so they
    // fly toward the winner's seat and fade instead of just vanishing.
    setTimeout(() => {
      if (this.stage !== 'showdown') return;
      this.collecting = true;
      this.emit();
    }, 7200);
    setTimeout(() => {
      if (this.stage !== 'showdown') return;
      this.stage = 'idle';
      this.board = [];
      this.collecting = false;
      this.seats.forEach((s) => { if (s) { s.hole = []; s.inHand = false; s.folded = false; s.bet = 0; s.contrib = 0; s.acted = false; } });
      this.lastResult = null;
      this.emit();
      rebuyHouseBot(this);
      this.maybeStart();
      this.checkBroke();
    }, 8000);
  }

  // Per-viewer state. Hole cards are only ever sent to their owner
  // (or, at showdown, the revealed hands of players who got there).
  stateFor(viewerId) {
    const mySeat = this.seatOf(viewerId);
    const revealed = this.stage === 'showdown' && this.lastResult && this.lastResult.revealed
      ? new Map(this.lastResult.revealed.map((r) => [r.seat, r.hole]))
      : new Map();
    return {
      tableId: this.id,
      name: this.name,
      game: 'Holdem',
      handNo: this.handNo,
      stakes: fmtUsd(SB) + '/' + fmtUsd(BB),
      stage: this.stage,
      board: this.board,
      pot: this.pot,
      currentBet: this.currentBet,
      collecting: !!this.collecting,
      dealer: this.dealer,
      turn: this.turn,
      turnSeconds: this.turnSeconds,
      turnMsLeft: this._turnEndsAt ? Math.max(0, this._turnEndsAt - Date.now()) : 0,
      mySeat,
      lastResult: this.lastResult,
      seats: this.seats.map((s, i) => {
        if (!s) return { seat: i, empty: true };
        const isMe = i === mySeat;
        return {
          seat: i,
          userId: s.userId,
          name: s.name,
          avatar: avatarUrlFor(s.userId),
          stack: s.stack,
          bet: s.bet,
          folded: s.folded,
          broke: !!s.broke,
          inHand: !!s.inHand,
          lastAction: s.lastAction || null,
          holeCount: s.hole.length,
          hole: isMe ? s.hole : (revealed.get(i) || null),
          dealer: this.dealer === i,
          turn: this.turn === i,
          disconnected: !!s.disconnected,
        };
      }),
      myAction: mySeat >= 0 && this.turn === mySeat
        ? { toCall: this.toCall(mySeat), potRaiseTo: this.potRaiseTo(mySeat), minRaiseTo: this.minRaiseTo(mySeat), maxBet: this.seats[mySeat].bet + this.seats[mySeat].stack, stack: this.seats[mySeat].stack }
        : null,
    };
  }
}

module.exports = { Table, SB, BB, MIN_BUYIN, MAX_BUYIN, MAX_SEATS, BROKE_TIMEOUT_MS };
