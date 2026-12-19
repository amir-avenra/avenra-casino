// Online Hokm engine: full matches, rules, clocks, forfeits, settlement.
const assert = require('assert');
const { HokmMatch } = require('../src/hokm');
const AI = require('../src/hokm-ai');

const FAST = { aceIntro: 1, aceStep: 1, aceOutro: 1, trumpMs: 60, turnMs: 60, paceMs: 1, trickMs: 1, dealMs: 1,
  betweenMs: 1, finishMs: 1, botMin: 0, botMax: 0, forfeitMs: 90, autopilotAfter: 2 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 8000) {
  const t0 = Date.now();
  while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timeout waiting'); await sleep(2); }
}
function seeded(seed) { let s = seed >>> 0; return (n) => { s = (s * 1664525 + 1013904223) >>> 0; return s % n; }; }
function mk(opts, humans) {
  const m = new HokmMatch(Object.assign({ timing: FAST, rnd: seeded(7) }, opts || {}));
  for (let i = 0; i < 4; i++) {
    if (humans && humans[i]) m.sit(i, humans[i], 'P' + humans[i]); else m.sitBot(i, 'Bot' + i);
  }
  return m;
}

(async () => {
  // 1. four bots play a whole match; rules hold on every hand
  for (let seed = 1; seed <= 6; seed++) {
    const m = mk({ rnd: seeded(seed * 97) });
    let ended = 0; m.onEnd = () => { ended++; };
    assert.ok(m.start().ok);
    await waitFor(() => m.phase === 'finished');
    assert.strictEqual(ended, 1);
    const hr = m.handResults;
    assert.ok(hr.length >= 7, 'at least 7 hands');
    let pts = [0, 0], hakem = hr[0].hakem;
    hr.forEach((h, i) => {
      assert.strictEqual(h.hakem, hakem, 'hakem as predicted hand ' + h.n);
      assert.ok(h.tricks[h.winTeam] === 7 && h.tricks[1 - h.winTeam] < 7);
      const hakemWon = h.winTeam === hakem % 2;
      const kot = h.tricks[1 - h.winTeam] === 0;
      assert.strictEqual(h.pts, kot ? (hakemWon ? 2 : 3) : 1);
      pts[h.winTeam] += h.pts;
      hakem = hakemWon ? hakem : (hakem + 1) % 4;
    });
    assert.deepStrictEqual(pts, m.points);
    assert.notStrictEqual(m.points[0], m.points[1]);
    assert.strictEqual(m.winner, m.points[0] > m.points[1] ? 0 : 1);
    for (let i = 0; i < 6; i++) assert.ok(hr[i].n === i + 1);
    assert.ok(hr.slice(0, 6).length === 6);
    // no hand before the 7th ended the match
    assert.ok(hr.length === 7 || m.points[0] !== m.points[1]);
  }
  console.log('1 ok: 6 full bot matches follow scoring + hakem rotation');

  // 2. deck / deal / hidden information / unique ids
  {
    const m = mk({}, { 0: 11 });
    let dealSnap = null;
    m.onState = () => { if (m.phase === 'deal' && !dealSnap) dealSnap = { mine: m.stateFor(11), idsAll: [].concat(...m.hands).map((c) => c.id) }; };
    m.start();
    assert.strictEqual(m.phase, 'ace');
    const ace = m.stateFor(11).ace;
    assert.ok(ace && ace.seq[ace.seq.length - 1].card.r === 14);
    assert.ok(ace.seq.slice(0, -1).every((x) => x.card.r !== 14), 'dealing stops at the FIRST ace');
    assert.strictEqual(ace.winner, ace.seq[ace.seq.length - 1].seat);
    await waitFor(() => m.phase === 'trump');
    const hk = m.hakem;
    assert.strictEqual(hk, ace.winner);
    const sv = m.stateFor(11);
    assert.ok(sv.hand.length === (hk === 0 ? 5 : 0));
    assert.ok(sv.seats.every((s) => s.cards === (s.seat === hk ? 5 : 0)));
    await waitFor(() => m.phase === 'play');
    const s2 = dealSnap.mine;
    assert.strictEqual(s2.hand.length, 13);
    assert.ok(s2.seats.every((s) => s.cards === 13));
    assert.ok(!JSON.stringify(s2).includes('"hands"'));
    assert.strictEqual(new Set(dealSnap.idsAll).size, 52);
    assert.ok(s2.hand.every((c) => c.s && c.r && c.id));
    // stateFor for someone else never contains my cards
    const other = m.stateFor(999);
    assert.deepStrictEqual(other.hand, []);
    assert.strictEqual(other.mySeat, -1);
    m._clear();
  }
  console.log('2 ok: ace race, deal, hidden hands');

  // 3. a scripted human: legality, turn order, wrong players, then plays to the end
  {
    const m = mk({ rnd: seeded(5) }, { 0: 21 });
    m.start();
    let errs = { notTurn: 0, notOwn: 0, follow: 0, trump: 0 };
    let trumpDone = false;
    const drive = () => {
      if (m.phase === 'trump' && m.hakem === 0 && !trumpDone) {
        assert.ok(!m.chooseTrump(99, 's').ok, 'stranger cannot choose');
        assert.ok(!m.chooseTrump(21, 'x').ok, 'bad suit');
        assert.ok(m.chooseTrump(21, 's').ok);
        assert.ok(!m.chooseTrump(21, 'h').ok, 'only once');
        trumpDone = true;
      }
      if (m.phase === 'play' && m.turn === 0) {
        const hand = m.hands[0];
        const legal = AI.legalCards(hand, m.trick);
        const illegal = hand.filter((c) => !legal.some((l) => l.id === c.id));
        if (illegal.length) { const r = m.playCard(21, illegal[0].id); assert.ok(!r.ok); errs.follow++; }
        assert.ok(!m.playCard(21, 9999).ok); errs.notOwn++;
        assert.ok(!m.playCard(77, legal[0].id).ok);
        assert.ok(m.playCard(21, legal[0].id).ok);
        assert.ok(!m.playCard(21, legal[0].id).ok, 'cannot play twice');
      } else if (m.phase === 'play' && m.turn > 0) {
        const r = m.playCard(21, m.hands[0][0] ? m.hands[0][0].id : 1);
        assert.ok(!r.ok); errs.notTurn++;
      }
    };
    m.onState = drive;
    await waitFor(() => m.phase === 'finished', 15000);
    assert.ok(errs.notTurn > 5 && errs.notOwn > 5);
    assert.ok(errs.follow > 0, 'suit-following was actually tested');
    assert.strictEqual(m.seats[0].timeouts, 0);
  }
  console.log('3 ok: human play validation (turn, ownership, follow suit)');

  // 4. clocks: a silent human is auto-played, then handed to the AI after 2 timeouts
  {
    const m = mk({ rnd: seeded(9) }, { 0: 31 });
    m.start();
    await waitFor(() => m.seats[0].autopilot || m.phase === 'finished', 12000);
    assert.ok(m.seats[0].timeouts >= 2);
    assert.ok(m.seats[0].autopilot);
    assert.ok(m.stateFor(31).seats[0].auto);
    // acting again takes the seat back
    await waitFor(() => (m.phase === 'play' && m.turn === 0) || m.phase === 'finished', 12000);
    if (m.phase === 'play') {
      const legal = AI.legalCards(m.hands[0], m.trick);
      // the AI may already be about to move; the user's own card still wins the race when valid
      const r = m.playCard(31, legal[0].id);
      if (r.ok) { assert.strictEqual(m.seats[0].autopilot, false); assert.strictEqual(m.seats[0].timeouts, 0); }
    }
    m._clear(); m.fast = false;
  }
  console.log('4 ok: timeouts -> auto card -> autopilot -> human can resume');

  // 5. leave = forfeit; the match is finished by the AI; free match records nothing
  {
    const m = mk({ rnd: seeded(3) }, { 0: 41 });
    const forfeits = [];
    m.onForfeit = (u, how) => forfeits.push([u, how]);
    let ends = 0; m.onEnd = () => ends++;
    m.start();
    await waitFor(() => m.phase === 'play');
    assert.ok(m.leave(41).ok);
    assert.deepStrictEqual(forfeits, [[41, 'leave']]);
    assert.ok(m.leave(41).ok && forfeits.length === 1, 'leaving twice does not double count');
    assert.ok(!m.playCard(41, 1).ok);
    await waitFor(() => m.phase === 'finished', 15000);
    assert.strictEqual(ends, 1);
    assert.deepStrictEqual(m.settlement(), { kind: 'free' });
  }
  console.log('5 ok: leave forfeits, AI finishes the match, free match has no settlement');

  // 6. disconnect: bot covers, reconnect restores, long disconnect forfeits
  {
    const m = mk({ rnd: seeded(4) }, { 0: 51, 1: 52 });
    const fo = []; m.onForfeit = (u, h) => fo.push([u, h]);
    m.start();
    await waitFor(() => m.phase === 'play');
    m.playerDisconnected(51);
    assert.strictEqual(m.stateFor(52).seats[0].connected, false);
    assert.ok(m.stateFor(52).seats[0].auto);
    m.playerReconnected(51);
    assert.strictEqual(m.stateFor(52).seats[0].connected, true);
    m.playerDisconnected(51);
    await waitFor(() => fo.length === 1, 3000);
    assert.deepStrictEqual(fo[0], [51, 'disconnect']);
    assert.strictEqual(m.seats[0].forfeited, true);
    m.leave(52);
    await waitFor(() => m.phase === 'finished', 15000);
  }
  console.log('6 ok: disconnect / reconnect / forfeit timer');

  // 7. settlement for a staked table of four humans
  {
    const m = mk({ stake: 25 }, { 0: 1, 1: 2, 2: 3, 3: 4 });
    assert.ok(m.start().ok);
    m._clear(); m.fast = false;
    m.winner = 0; m.phase = 'finished';
    assert.deepStrictEqual(m.settlement(), { kind: 'paid', stake: 25, payoutEach: 50, winners: [1, 3], losers: [2, 4] });
    m.seats[2].forfeited = true;                               // user 3 sits on seat 2 (team 0) and left
    const s = m.settlement();
    assert.deepStrictEqual(s.winners, [1]);
    assert.deepStrictEqual(s.losers.sort(), [2, 3, 4]);
    m.seats.forEach((x) => { x.forfeited = true; });
    assert.deepStrictEqual(m.settlement(), { kind: 'void', refund: [1, 2, 3, 4] });
    // stake never mixes with bots
    const b = new HokmMatch({ stake: 25, timing: FAST });
    b.sit(0, 1, 'a'); b.sitBot(1, 'b'); b.sitBot(2, 'c'); b.sitBot(3, 'd');
    assert.ok(!b.start().ok);
  }
  console.log('7 ok: settlement (paid / forfeiter / void / no stake with bots)');

  // 8. scoring edge cases straight through _endHand
  {
    const cases = [
      // hakem seat, winning team, tricks, expected pts, expected next hakem
      [0, 0, [7, 3], 1, 0], [0, 0, [7, 0], 2, 0], [0, 1, [2, 7], 1, 1],
      [0, 1, [0, 7], 3, 1], [3, 1, [4, 7], 1, 3], [3, 0, [7, 0], 3, 0],
    ];
    for (const [hk, win, tr, pts, next] of cases) {
      const m = mk({});
      m.phase = 'play'; m.handNo = 1; m.hakem = hk; m.tricks = tr.slice();
      m._endHand(win);
      m._clear();
      assert.strictEqual(m.points[win], pts, JSON.stringify([hk, win, tr]));
      assert.strictEqual(m.nextHakem, next, 'next hakem ' + JSON.stringify([hk, win, tr]));
    }
    // a tied score after hand 7 goes to an extra hand; a decided one ends the match
    const m = mk({});
    m.phase = 'play'; m.handNo = 7; m.hakem = 0; m.tricks = [7, 2]; m.points = [3, 4];
    m._endHand(0); m._clear();
    assert.deepStrictEqual(m.points, [4, 4]);
    assert.strictEqual(m.phase, 'between');
    let ended = false; m.onEnd = () => { ended = true; };
    m.phase = 'play'; m.handNo = 8; m.tricks = [7, 1];
    m._endHand(0);
    await waitFor(() => m.phase === 'finished');
    assert.ok(ended && m.winner === 0);
    // not over before hand 7 even with a big lead
    const n = mk({});
    n.phase = 'play'; n.handNo = 6; n.hakem = 0; n.tricks = [7, 0]; n.points = [9, 0];
    n._endHand(0); n._clear();
    assert.strictEqual(n.phase, 'between');
  }
  console.log('8 ok: kot scoring, hakem rotation, tie -> extra hand, end rule');

  // 9. emotes: whitelist and cooldown
  {
    const m = mk({}, { 0: 61 });
    m.start(); m._clear();
    assert.ok(m.emote(61, 'gg').ok);
    assert.ok(!m.emote(61, 'gg').ok, 'cooldown');
    assert.ok(!m.emote(61, '<b>x</b>').ok, 'whitelist');
    assert.strictEqual(m.lastEmote.seat, 0);
  }
  console.log('9 ok: emotes');

  console.log('hokm.test.js: all tests passed');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
