/* Backgammon rules engine + computer opponent (no DOM, no globals).
 * Loaded two ways: concatenated into the mini-app script block (exposes
 * NardiEngine) and require()d by test/nardi.test.js.
 *
 * Board: pts[0..23] = points 1..24, signed (white > 0, black < 0).
 * White moves 24 -> 1 (index 23 -> 0), home = idx 0..5, enters from the bar
 * on idx 24-die. Black moves 1 -> 24 (idx 0 -> 23), home = idx 18..23,
 * enters on idx die-1. bar / off are counted per colour.
 * Move = { from: idx | 'bar', to: idx | 'off', die }.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.NardiEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function opp(c) { return c === 'w' ? 'b' : 'w'; }
  function sgn(c) { return c === 'w' ? 1 : -1; }

  function newState() {
    var pts = [], i;
    for (i = 0; i < 24; i++) pts.push(0);
    pts[23] = 2; pts[12] = 5; pts[7] = 3; pts[5] = 5;        // white
    pts[0] = -2; pts[11] = -5; pts[16] = -3; pts[18] = -5;   // black
    return { pts: pts, bar: { w: 0, b: 0 }, off: { w: 0, b: 0 } };
  }
  function clone(s) {
    return { pts: s.pts.slice(), bar: { w: s.bar.w, b: s.bar.b }, off: { w: s.off.w, b: s.off.b } };
  }
  function key(s) { return s.pts.join(',') + '|' + s.bar.w + ',' + s.bar.b + '|' + s.off.w + ',' + s.off.b; }

  function count(s, c, idx) { var n = s.pts[idx] * sgn(c); return n > 0 ? n : 0; }
  function blocked(s, c, idx) { return count(s, opp(c), idx) >= 2; }

  function allHome(s, c) {
    if (s.bar[c] > 0) return false;
    for (var i = 0; i < 24; i++) {
      if (count(s, c, i) > 0) {
        if (c === 'w' && i > 5) return false;
        if (c === 'b' && i < 18) return false;
      }
    }
    return true;
  }

  /* Every legal single-die move for `c` (bar first; bearing off only when
     all checkers are home; a bigger die may bear off the rearmost checker). */
  function singleMoves(s, c, die) {
    var out = [], i, d;
    if (s.bar[c] > 0) {
      d = c === 'w' ? 24 - die : die - 1;
      if (!blocked(s, c, d)) out.push({ from: 'bar', to: d, die: die });
      return out;
    }
    var bear = allHome(s, c);
    for (i = 0; i < 24; i++) {
      if (count(s, c, i) === 0) continue;
      d = c === 'w' ? i - die : i + die;
      if (d >= 0 && d <= 23) {
        if (!blocked(s, c, d)) out.push({ from: i, to: d, die: die });
      } else if (bear) {
        var exact = c === 'w' ? d === -1 : d === 24;
        var ok = exact;
        if (!ok) {
          ok = true;                       // overshoot: only if nothing farther back
          for (var j = 0; j < 24; j++) {
            if (count(s, c, j) > 0 && (c === 'w' ? j > i : j < i)) { ok = false; break; }
          }
        }
        if (ok) out.push({ from: i, to: 'off', die: die });
      }
    }
    return out;
  }

  /* Applies a move in place. Returns { hit: bool }. */
  function apply(s, c, m) {
    var sg = sgn(c), hit = false;
    if (m.from === 'bar') s.bar[c]--; else s.pts[m.from] -= sg;
    if (m.to === 'off') s.off[c]++;
    else {
      if (s.pts[m.to] === -sg) { s.pts[m.to] = 0; s.bar[opp(c)]++; hit = true; }
      s.pts[m.to] += sg;
    }
    return { hit: hit };
  }

  function removeDie(dice, d) {
    var r = dice.slice(), i = r.indexOf(d);
    if (i >= 0) r.splice(i, 1);
    return r;
  }
  function distinct(dice) {
    var seen = {}, out = [];
    dice.forEach(function (d) { if (!seen[d]) { seen[d] = 1; out.push(d); } });
    return out;
  }

  /* Most dice that can be played in total from here (memoised DFS). */
  function maxUse(s, c, dice, memo) {
    if (!dice.length) return 0;
    memo = memo || {};
    var k = key(s) + '#' + dice.slice().sort().join('');
    if (memo[k] !== undefined) return memo[k];
    var best = 0, ds = distinct(dice);
    for (var a = 0; a < ds.length && best < dice.length; a++) {
      var ms = singleMoves(s, c, ds[a]);
      for (var b = 0; b < ms.length; b++) {
        var ns = clone(s); apply(ns, c, ms[b]);
        var u = 1 + maxUse(ns, c, removeDie(dice, ds[a]), memo);
        if (u > best) best = u;
        if (best === dice.length) break;
      }
    }
    memo[k] = best;
    return best;
  }

  /* The moves the rules allow RIGHT NOW with the dice still unused:
     both dice must be used if possible, otherwise as many as possible,
     and when only one can be played it must be the larger one. */
  function legalNext(s, c, dice) {
    var memo = {}, M = maxUse(s, c, dice, memo);
    if (M === 0) return [];
    var out = [], seen = {};
    distinct(dice).forEach(function (d) {
      singleMoves(s, c, d).forEach(function (m) {
        var ns = clone(s); apply(ns, c, m);
        if (1 + maxUse(ns, c, removeDie(dice, d), memo) !== M) return;
        var k = m.from + '>' + m.to + '>' + m.die;
        if (!seen[k]) { seen[k] = 1; out.push(m); }
      });
    });
    if (M === 1 && dice.length === 2 && dice[0] !== dice[1]) {
      var hi = Math.max(dice[0], dice[1]);
      var big = out.filter(function (m) { return m.die === hi; });
      if (big.length) out = big;
    }
    return out;
  }

  /* All complete turns (as move lists) with their resulting positions. */
  function sequences(s, c, dice) {
    var memo = {}, M = maxUse(s, c, dice, memo);
    if (M === 0) return [];
    var results = {};
    (function rec(st, rem, seq) {
      if (seq.length === M) {
        var k = key(st);
        if (!results[k]) results[k] = { moves: seq.slice(), state: st };
        return;
      }
      distinct(rem).forEach(function (d) {
        singleMoves(st, c, d).forEach(function (m) {
          var ns = clone(st); apply(ns, c, m);
          var rest = removeDie(rem, d);
          if (seq.length + 1 + maxUse(ns, c, rest, memo) < M) return;
          seq.push(m); rec(ns, rest, seq); seq.pop();
        });
      });
    })(clone(s), dice.slice(), []);
    var list = Object.keys(results).map(function (k) { return results[k]; });
    if (M === 1 && dice.length === 2 && dice[0] !== dice[1]) {
      var hi = Math.max(dice[0], dice[1]);
      var big = list.filter(function (r) { return r.moves[0].die === hi; });
      if (big.length) list = big;
    }
    return list;
  }

  /* Every place ONE checker can reach by chaining the remaining dice
     (shortest path kept): [{ to, moves:[...] }]. Used for tap-to-move. */
  function paths(s, c, dice, from) {
    var best = {};
    (function rec(st, rem, pos, trail) {
      legalNext(st, c, rem).filter(function (m) { return m.from === pos; }).forEach(function (m) {
        var ns = clone(st); apply(ns, c, m);
        trail.push(m);
        var k = String(m.to);
        if (!best[k] || best[k].moves.length > trail.length) best[k] = { to: m.to, moves: trail.slice() };
        if (m.to !== 'off') rec(ns, removeDie(rem, m.die), m.to, trail);
        trail.pop();
      });
    })(s, dice.slice(), from, []);
    return Object.keys(best).map(function (k) { return best[k]; });
  }

  function pips(s, c) {
    var t = 0, i, n;
    for (i = 0; i < 24; i++) {
      n = count(s, c, i);
      if (n) t += n * (c === 'w' ? i + 1 : 24 - i);
    }
    return t + 25 * s.bar[c];
  }
  function finished(s, c) { return s.off[c] >= 15; }

  /* 1 = single game, 2 = gammon, 3 = backgammon (loser has borne off nothing
     and still has a checker on the bar or in the winner's home board). */
  function gameValue(s, winner) {
    var loser = opp(winner);
    if (s.off[loser] > 0) return 1;
    if (s.bar[loser] > 0) return 3;
    for (var i = 0; i < 24; i++) {
      if (count(s, loser, i) > 0 && (winner === 'w' ? i <= 5 : i >= 18)) return 3;
    }
    return 2;
  }

  /* Is there still contact (can any checker still hit another)? */
  function hasContact(s) {
    var wMax = s.bar.w > 0 ? 24 : -1, bMin = s.bar.b > 0 ? -1 : 24, i;
    for (i = 0; i < 24; i++) {
      if (s.pts[i] > 0 && i > wMax) wMax = i;
      if (s.pts[i] < 0 && i < bMin) bMin = i;
    }
    return wMax > bMin;
  }

  /* Chance (0..1) that `hitter` can hit a blot on idx next roll. */
  function hitChance(s, victim, idx) {
    var h = opp(victim), hits = 0, a, b, i;
    var spots = [];
    if (s.bar[h] > 0) spots.push({ p: h === 'w' ? 24 : -1, n: s.bar[h] });
    else for (i = 0; i < 24; i++) { var n = count(s, h, i); if (n) spots.push({ p: i, n: n }); }
    function dist(p) { return h === 'w' ? p - idx : idx - p; }
    function step(p, d) { return h === 'w' ? p - d : p + d; }
    function open(p) { return !(p >= 0 && p <= 23) || !blocked(s, h, p); }
    for (a = 1; a <= 6; a++) for (b = 1; b <= 6; b++) {
      var ok = false;
      for (i = 0; i < spots.length && !ok; i++) {
        var D = dist(spots[i].p);
        if (D <= 0) continue;
        if (a === b) {
          if (D % a === 0 && D / a <= 4) {
            var good = true;
            for (var k = 1; k < D / a; k++) if (!open(step(spots[i].p, a * k))) { good = false; break; }
            ok = good;
          }
        } else if (D === a || D === b) ok = true;
        else if (D === a + b && (s.bar[h] === 0 || spots[i].n === 1)) {
          ok = open(step(spots[i].p, a)) || open(step(spots[i].p, b));
        }
      }
      if (ok) hits++;
    }
    return hits / 36;
  }

  /* Position value for `c` in rough "pips" (bigger = better for c). */
  function evaluate(s, c) {
    var o = opp(c), score = pips(s, o) - pips(s, c);
    if (!hasContact(s)) return score * 1.15;
    score += s.bar[o] * 30 - s.bar[c] * 34;
    var homeMade = 0, run = 0, bestRun = 0, i, n, p, lost;
    for (i = 0; i < 24; i++) {
      var idx = c === 'w' ? i : 23 - i;          // walk from my home outward
      n = count(s, c, idx);
      if (n === 1) {
        p = hitChance(s, c, idx);
        lost = c === 'w' ? 24 - idx : idx + 1;
        score -= p * (lost + 14 + 3 * oppHomeMade(s, c));
        run = 0;
      } else if (n >= 2) {
        score += 3 + (i <= 5 ? 2 : 0) + (i === 4 || i === 5 || i === 6 ? 1.5 : 0) - Math.max(0, n - 3) * 1.4;
        if (i >= 18) score += 2;                 // an advanced anchor
        if (i <= 5) homeMade++;
        run++; if (run > bestRun) bestRun = run;
      } else run = 0;
    }
    score += [0, 0, 2, 6, 12, 22, 34][Math.min(bestRun, 6)];
    score += homeMade * 1.2;
    return score;
  }
  function oppHomeMade(s, c) {
    var o = opp(c), t = 0;
    for (var i = o === 'w' ? 0 : 18; i < (o === 'w' ? 6 : 24); i++) if (count(s, o, i) >= 2) t++;
    return t;
  }

  /* Rough win chance for `c` (0..1). */
  function winChance(s, c) {
    var avg = (pips(s, 'w') + pips(s, 'b')) / 2;
    var scale = 0.1 * avg + 8;
    return 1 / (1 + Math.exp(-evaluate(s, c) / scale));
  }

  var LEVELS = {
    easy:   { noise: 26, blunder: 0.22, take: 0.18, doubleAt: 0.9 },
    normal: { noise: 9,  blunder: 0.04, take: 0.22, doubleAt: 0.78 },
    pro:    { noise: 0,  blunder: 0,    take: 0.25, doubleAt: 0.70 }
  };

  /* Chooses a whole turn for the computer. rng() -> [0,1). */
  function chooseTurn(s, c, dice, level, rng) {
    var L = LEVELS[level] || LEVELS.normal;
    rng = rng || Math.random;
    var list = sequences(s, c, dice);
    if (!list.length) return [];
    if (L.blunder && rng() < L.blunder) return list[Math.floor(rng() * list.length)].moves;
    var best = null, bestV = -Infinity;
    list.forEach(function (r) {
      var v = evaluate(r.state, c) + (L.noise ? (rng() - 0.5) * 2 * L.noise : 0);
      if (v > bestV) { bestV = v; best = r; }
    });
    return best.moves;
  }

  /* The best single next move for a hint (from the best complete turn). */
  function hint(s, c, dice) {
    var seq = chooseTurn(s, c, dice, 'pro', function () { return 0.5; });
    return seq.length ? seq[0] : null;
  }

  function rollDie(rng) { return 1 + Math.floor((rng || Math.random)() * 6); }
  function diceFor(a, b) { return a === b ? [a, a, a, a] : [a, b]; }

  return {
    newState: newState, clone: clone, key: key, opp: opp, count: count,
    singleMoves: singleMoves, apply: apply, legalNext: legalNext, sequences: sequences,
    paths: paths, maxUse: maxUse, pips: pips, finished: finished, gameValue: gameValue,
    hasContact: hasContact, hitChance: hitChance, evaluate: evaluate, winChance: winChance,
    chooseTurn: chooseTurn, hint: hint, rollDie: rollDie, diceFor: diceFor, allHome: allHome,
    LEVELS: LEVELS
  };
});
