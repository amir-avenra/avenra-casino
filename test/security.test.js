// Unit tests for src/security.js (headers, limiter, bucket, origin check).
const assert = require('assert');
const { securityHeaders, createRateLimiter, createBucket, originAllowed, clientIp } = require('../src/security');

// headers
const h = {};
securityHeaders({}, { setHeader: (k, v) => { h[k] = v; } }, () => {});
assert.strictEqual(h['X-Content-Type-Options'], 'nosniff');
assert.ok(/frame-ancestors[^;]*web\.telegram\.org/.test(h['Content-Security-Policy']), 'only Telegram may frame the app');
assert.ok(/object-src 'none'/.test(h['Content-Security-Policy']));
assert.ok(!/script-src[^;]*\*(?!\.)/.test(h['Content-Security-Policy'].replace(/https:\/\/\*\.[a-z.-]+/g, '')), 'no wildcard script source');

// limiter
const rl = createRateLimiter({ windowMs: 1000, max: 3 });
assert.deepStrictEqual([1, 2, 3, 4].map(() => rl.hit('a')), [true, true, true, false]);
assert.strictEqual(rl.hit('b'), true, 'separate keys are independent');

// bucket
const take = createBucket(10, 5);
let ok = 0; for (let i = 0; i < 20; i++) if (take()) ok++;
assert.ok(ok >= 5 && ok <= 6, 'burst of 5 then throttled, got ' + ok);

// origin
assert.strictEqual(originAllowed('https://a.com', 'a.com', []), true);
assert.strictEqual(originAllowed('https://b.com', 'a.com', []), false);
assert.strictEqual(originAllowed('https://b.com', 'a.com', ['https://b.com']), true);
assert.strictEqual(originAllowed('not a url', 'a.com', []), false);
assert.strictEqual(originAllowed('', 'a.com', []), true);

// client ip: X-Forwarded-For only when trusted
const req = { headers: { 'x-forwarded-for': '1.2.3.4, 5.6.7.8' }, socket: { remoteAddress: '9.9.9.9' } };
assert.strictEqual(clientIp(req, false), '9.9.9.9', 'spoofable header ignored by default');
assert.strictEqual(clientIp(req, true), '1.2.3.4');
console.log('security: all checks passed');
