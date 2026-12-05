// Store durability + integrity: atomic writes, corruption handling,
// invalid deltas, stats and feed. No network, no express needed.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStore, START_COINS } = require('../src/store');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'casino-store-'));

// 1. Fresh store: start balance, integer-only deltas, no negative balances.
let s = createStore(dir);
assert.strictEqual(s.getCoins('tg:1'), START_COINS);
assert.strictEqual(s.addCoins('tg:1', 50), START_COINS + 50);
assert.strictEqual(s.addCoins('tg:1', 1.5), null, 'fractions rejected');
assert.strictEqual(s.addCoins('tg:1', NaN), null, 'NaN rejected');
assert.strictEqual(s.addCoins('tg:1', Infinity), null, 'Infinity rejected');
assert.strictEqual(s.addCoins('tg:1', '5'), null, 'strings rejected');
assert.strictEqual(s.addCoins('tg:1', -10000), null, 'overdraft rejected');
assert.strictEqual(s.getCoins('tg:1'), START_COINS + 50, 'balance untouched by rejected deltas');

// 2. Stats + feed.
s.recordMatch('tg:1', 'win', 25); s.recordMatch('tg:1', 'loss', -25); s.recordMatch('tg:1', 'win', 40);
const st = s.getStats('tg:1');
assert.deepStrictEqual([st.played, st.wins, st.losses, st.best, st.net], [3, 2, 1, 40, 40]);
// A negative point never counts as a played game — it only feeds the level.
assert.strictEqual(st.negatives, 0, 'fresh users start with no negative points');
s.recordNegative('tg:1'); s.recordNegative('tg:1');
assert.strictEqual(s.getStats('tg:1').negatives, 2, 'negatives accumulate');
assert.strictEqual(s.getStats('tg:1').played, 3, 'negatives do not inflate played games');
for (let i = 0; i < 30; i++) s.pushFeed({ game: 'race', name: 'N' + i, stake: 10, payout: 20 });
assert.strictEqual(s.getFeed().length, 10);
assert.strictEqual(s.getFeed()[0].name, 'N29', 'newest first');

// 3. flush() is synchronous and atomic: files parse, no temp files remain.
s.flush();
assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'balances.json'), 'utf8'))['tg:1'], START_COINS + 50);
assert.ok(!fs.readdirSync(dir).some((f) => f.includes('.tmp-')), 'no temp files left behind');

// 4. Reload keeps data.
s = createStore(dir);
assert.strictEqual(s.getCoins('tg:1'), START_COINS + 50);
assert.strictEqual(s.getStats('tg:1').wins, 2);

// 5. A second write creates the .bak; corrupting the main file recovers from it.
s.addCoins('tg:1', 1); s.flush();
assert.ok(fs.existsSync(path.join(dir, 'balances.json.bak')), 'backup written');
fs.writeFileSync(path.join(dir, 'balances.json'), '{"tg:1": 12'); // truncated JSON
s = createStore(dir);
assert.ok(s.getCoins('tg:1') >= START_COINS + 50, 'recovered from backup, not reset to the start balance');

// 6. Corrupt main AND backup: refuse to start (never silently reset).
fs.writeFileSync(path.join(dir, 'balances.json'), 'garbage');
fs.writeFileSync(path.join(dir, 'balances.json.bak'), 'garbage');
assert.throws(() => createStore(dir), /Refusing to start/);

// 7. Ban reason is clipped.
fs.rmSync(dir, { recursive: true, force: true });
const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'casino-store-'));
const s2 = createStore(d2);
s2.ban('tg:9', 'x'.repeat(1000));
assert.strictEqual(s2.banInfo('tg:9').reason.length, 200);
s2.flush(); fs.rmSync(d2, { recursive: true, force: true });
console.log('store: all checks passed');
