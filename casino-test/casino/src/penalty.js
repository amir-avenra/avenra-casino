// Penalty shootout — 1v1, server-authoritative.
// Zones 0..5: 0 top-left, 1 top-center, 2 top-right,
//             3 bottom-left, 4 bottom-center, 5 bottom-right.
// Top = air shot (هوایی), bottom = ground shot (زمینی).
// Each kick: shooter and keeper choose SIMULTANEOUSLY (15s window).
// Shot zone === dive zone -> save; otherwise goal. A player who does not
// choose in time gets a RANDOM zone (owner's call, 2026-11-30).
// 5 rounds (10 kicks), then sudden death on a tie. Early finish when the
// trailing player cannot catch up. Winner takes the whole pot (2 x stake).
// Stakes in cents: 10 / 25 / 50 ($0.10 / $0.25 / $0.50).

const PENALTY_STAKES = [10, 25, 50];
const PENALTY_ROUNDS = 5;
const PENALTY_CHOOSE_MS = 15000;
const PENALTY_BOT_USER_ID = 'penalty-bot';
const PENALTY_BOT_NAME = 'ربات';

function fmtUsd(cents) { return '$' + (Number(cents) / 100).toFixed(2); }

let _nextId = 1;

class PenaltyMatch {
  constructor(stake, opts = {}) {
    this.id = 'pen' + (_nextId++) + '_' + Date.now().toString(36);
    this.stake = stake;
    this.pot = stake * 2;
    this.chooseMs = opts.chooseMs || PENALTY_CHOOSE_MS;
    this.botChooseMs = opts.botChooseMs; // tests can fix the bot delay
    this.resolveMs = opts.resolveMs != null ? opts.resolveMs : 5400; // animation beat after a kick: run-up + strike + dive + reaction (tests: 0)
    this.players = []; // { userId, name, isBot, goals, saves, kicks }
    this.phase = 'waiting'; // waiting | choosing | resolving | finished
    this.round = 0; // 1..5, then 6+ in sudden death
    this.kickNo = 0; // 0..9 in regulation (2 kicks per round)
    this.suddenDeath = false;
    this.kicker = 0; // index of the current shooter (0 or 1)
    this.choices = [null, null]; // zone per player for the current kick
    this.lastKick = null; // { shotZone, diveZone, goal, shooter, keeper }
    this.history = []; // every kick so far: { shooter, shotZone, diveZone, goal, round, suddenDeath }
    this.winner = -1; // player index, -1 while undecided
    this._chooseTimer = null;
    this._botTimer = null;
    this.onState = null; // set by server: () => broadcast()
    this.onEnd = null; // set by server: (match) => pay the pot
  }

  addPlayer(userId, name, isBot) {
    if (this.players.length >= 2) return { ok: false, error: 'بازی پر است' };
    if (this.players.some((p) => p.userId === userId)) return { ok: false, error: 'قبلاً وارد شدی' };
    this.players.push({ userId, name, isBot: !!isBot, goals: 0, saves: 0, kicks: 0 });
    return { ok: true };
  }

  isFull() { return this.players.length === 2; }

  start() {
    if (!this.isFull()) return { ok: false, error: 'حریف پیدا نشد' };
    this.phase = 'choosing';
    this.round = 1;
    this.kickNo = 0;
    this.kicker = 0; // player 0 shoots first
    this.armChoose();
    this.emit();
    return { ok: true };
  }

  // The current keeper (the other player).
  keeperIdx() { return 1 - this.kicker; }

  // Kick the choosing window off: 15s for both players to pick a zone.
  // The bot (if playing) picks after a short human-like delay.
  armChoose() {
    this.clearChooseTimer();
    this.choices = [null, null];
    this._chooseEndsAt = Date.now() + this.chooseMs;
    this._chooseTimer = setTimeout(() => this.resolveKick(), this.chooseMs);
    const kicker = this.players[this.kicker];
    const keeper = this.players[this.keeperIdx()];
    if (kicker && kicker.isBot) this.armBotChoice(this.kicker);
    if (keeper && keeper.isBot) this.armBotChoice(this.keeperIdx());
  }

  // The bot picks a random zone after a short delay (2–6s, or the fixed
  // test delay). A bot choice must never crash the match: on error it
  // falls back to a random zone.
  armBotChoice(playerIdx) {
    this.clearBotTimer();
    const delay = this.botChooseMs != null
      ? this.botChooseMs
      : 2000 + Math.random() * 4000;
    this._botTimer = setTimeout(() => {
      this._botTimer = null;
      if (this.phase !== 'choosing') return;
      try {
        this.choose(this.players[playerIdx].userId, Math.floor(Math.random() * 6));
      } catch (err) {
        console.error('[penalty] bot choice failed:', err.message);
        try { this.choose(this.players[playerIdx].userId, 4); } catch { /* timer resolves */ }
      }
    }, delay);
  }

  clearBotTimer() {
    if (this._botTimer) { clearTimeout(this._botTimer); this._botTimer = null; }
  }

  clearChooseTimer() {
    this.clearBotTimer();
    this._chooseEndsAt = 0;
    if (this._chooseTimer) { clearTimeout(this._chooseTimer); this._chooseTimer = null; }
  }

  // Record a zone choice (0..5) for the current kick. A player may change
  // their mind while the window is open — the last choice counts.
  // Resolves immediately once BOTH players have chosen.
  choose(userId, zone) {
    if (this.phase !== 'choosing') return { ok: false, error: 'الان نوبت انتخاب نیست' };
    const idx = this.players.findIndex((p) => p.userId === userId);
    if (idx < 0) return { ok: false, error: 'تو این بازی نیستی' };
    const z = Math.floor(Number(zone));
    if (!Number.isFinite(z) || z < 0 || z > 5) return { ok: false, error: 'ناحیه نامعتبر' };
    this.choices[idx] = z;
    this.emit();
    if (this.choices[0] != null && this.choices[1] != null) this.resolveKick();
    return { ok: true };
  }

  // Resolve the current kick: shot zone vs dive zone. Same zone -> save,
  // otherwise goal. Then check for an early finish, else the next kick.
  resolveKick() {
    if (this.phase !== 'choosing') return;
    this.clearChooseTimer();
    const shooter = this.players[this.kicker];
    const keeper = this.players[this.keeperIdx()];
    const shotZone = this.choices[this.kicker] != null
      ? this.choices[this.kicker]
      : Math.floor(Math.random() * 6); // shooter timed out: random target
    const diveZone = this.choices[this.keeperIdx()] != null
      ? this.choices[this.keeperIdx()]
      : Math.floor(Math.random() * 6); // keeper timed out: random dive
    const goal = shotZone !== diveZone;
    if (goal) shooter.goals += 1;
    else keeper.saves += 1;
    shooter.kicks += 1;
    this.lastKick = {
      shotZone, diveZone, goal,
      shooter: this.kicker, keeper: this.keeperIdx(),
      round: this.round, suddenDeath: this.suddenDeath,
    };
    this.history.push({ shooter: this.kicker, shotZone, diveZone, goal, round: this.round, suddenDeath: this.suddenDeath });
    this.kickNo += 1;
    this.phase = 'resolving';
    this.emit();
    // A short beat so the client can play the ball + dive animation
    // before the next kick (or the finish) is announced.
    setTimeout(() => {
      if (this.phase !== 'resolving') return;
      this.afterKick();
    }, this.resolveMs);
  }

  // After the animation beat: early finish, next kick, or the match end.
  afterKick() {
    if (this.phase !== 'resolving') return;
    const decided = this.checkDecided();
    if (decided >= 0) return this.finish(decided);
    if (!this.suddenDeath && this.kickNo >= PENALTY_ROUNDS * 2) {
      // Regulation is over: a tie goes to sudden death.
      const a = this.players[0].goals;
      const b = this.players[1].goals;
      if (a !== b) return this.finish(a > b ? 0 : 1);
      this.suddenDeath = true;
      this.round = PENALTY_ROUNDS + 1;
      this.startKick();
      return;
    }
    if (this.suddenDeath) {
      // Sudden death: after a full round (both kicked), a lead wins.
      if (this.kickNo % 2 === 0) {
        const a = this.players[0].goals;
        const b = this.players[1].goals;
        if (a !== b) return this.finish(a > b ? 0 : 1);
        this.round += 1;
      }
    } else if (this.kickNo % 2 === 0) {
      this.round += 1;
    }
    this.startKick();
  }

  // Start the next kick: swap the shooter, open a new choosing window.
  startKick() {
    this.kicker = 1 - this.kicker;
    this.phase = 'choosing';
    this.armChoose();
    this.emit();
  }

  // Regulation early finish: the trailing player cannot catch up even
  // by scoring every remaining kick. Returns the winner index, or -1.
  // (In sudden death there is no early finish — each round must complete.)
  checkDecided() {
    if (this.suddenDeath) return -1;
    const a = this.players[0];
    const b = this.players[1];
    const remA = PENALTY_ROUNDS - a.kicks;
    const remB = PENALTY_ROUNDS - b.kicks;
    if (a.goals > b.goals + remB) return 0;
    if (b.goals > a.goals + remA) return 1;
    return -1;
  }

  finish(winnerIdx) {
    if (this.phase === 'finished') return; // onEnd (payout) exactly once
    this.clearChooseTimer();
    this.phase = 'finished';
    this.winner = winnerIdx;
    this.emit();
    if (this.onEnd) this.onEnd(this);
  }

  // A player leaves mid-match: the opponent wins the pot.
  forfeit(userId) {
    if (this.phase === 'finished') return { ok: false, error: 'بازی تمام شده' };
    const idx = this.players.findIndex((p) => p.userId === userId);
    if (idx < 0) return { ok: false, error: 'تو این بازی نیستی' };
    this.clearChooseTimer();
    this.finish(1 - idx);
    return { ok: true };
  }

  playerDisconnected(userId) {
    if (this.phase === 'finished') return;
    const idx = this.players.findIndex((p) => p.userId === userId);
    if (idx < 0) return;
    // A disconnect mid-match is a forfeit (the opponent takes the pot).
    this.forfeit(userId);
  }

  emit() { if (this.onState) this.onState(); }

  // Per-viewer state. A player's own choice is visible to them; the
  // opponent's choice is hidden until the kick resolves (only a boolean
  // "has chosen" is shown), so nobody can read the other side's pick.
  stateFor(viewerId) {
    const myIdx = this.players.findIndex((p) => p.userId === viewerId);
    return {
      game: 'penalty',
      matchId: this.id,
      stake: this.stake,
      pot: this.pot,
      phase: this.phase,
      round: this.round,
      suddenDeath: this.suddenDeath,
      kicker: this.kicker,
      keeper: this.keeperIdx(),
      myIdx,
      myRole: myIdx < 0 ? null : (myIdx === this.kicker ? 'shooter' : 'keeper'),
      chooseMsLeft: this._chooseEndsAt ? Math.max(0, this._chooseEndsAt - Date.now()) : 0,
      chooseMs: this.chooseMs,
      chosen: this.choices.map((c) => c != null),
      myChoice: myIdx >= 0 ? this.choices[myIdx] : null,
      lastKick: this.lastKick,
      kickNo: this.kickNo,
      history: this.history,
      winner: this.winner,
      players: this.players.map((p, i) => ({
        userId: p.userId,
        name: p.name,
        isBot: !!p.isBot,
        goals: p.goals,
        saves: p.saves,
        kicks: p.kicks,
        shooting: i === this.kicker,
      })),
    };
  }
}

module.exports = {
  PenaltyMatch, PENALTY_STAKES, PENALTY_ROUNDS, PENALTY_CHOOSE_MS,
  PENALTY_BOT_USER_ID, PENALTY_BOT_NAME, fmtUsd,
};
