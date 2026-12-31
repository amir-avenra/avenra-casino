// Small, dependency-free security helpers used by server.js.
//  - securityHeaders: CSP + clickjacking / sniffing protection
//  - createRateLimiter: fixed-window counter per key (HTTP)
//  - createBucket: token bucket for a single WebSocket connection
//  - clientIp: the real client IP (X-Forwarded-For only when TRUST_PROXY)

// The Mini App is one page with inline <script>/<style>, so the CSP has to
// allow 'unsafe-inline' for those two; everything else is locked down.
// frame-ancestors lists the Telegram web clients that embed Mini Apps.
function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://telegram.org https://unpkg.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob: https:",
    "media-src 'self' data: blob:",
    "connect-src 'self' ws: wss: https://telegram.org https://bridge.tonapi.io https://raw.githubusercontent.com https://*.tonapi.io https://config.ton.org https://*.tonkeeper.com https://*.tonhubapi.com",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org https://telegram.org",
  ].join('; '));
  next();
}

function clientIp(req, trustProxy) {
  if (trustProxy) {
    const xff = req.headers && req.headers['x-forwarded-for'];
    if (xff) return String(xff).split(',')[0].trim();
  }
  return (req.socket && req.socket.remoteAddress) || (req.connection && req.connection.remoteAddress) || 'unknown';
}

function createRateLimiter({ windowMs, max }) {
  const hits = new Map(); // key -> { n, reset }
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
  }, Math.max(1000, windowMs));
  if (timer.unref) timer.unref();
  return {
    // true = allowed, false = over the limit
    hit(key) {
      const now = Date.now();
      let r = hits.get(key);
      if (!r || r.reset <= now) { r = { n: 0, reset: now + windowMs }; hits.set(key, r); }
      r.n++;
      return r.n <= max;
    },
    middleware(getKey) {
      return (req, res, next) => {
        if (this.hit(getKey(req))) return next();
        res.setHeader('Retry-After', String(Math.ceil(windowMs / 1000)));
        res.status(429).json({ error: 'تعداد درخواست‌ها زیاد است؛ کمی بعد دوباره تلاش کن.' });
      };
    },
  };
}

// Token bucket: `rate` tokens / second, up to `burst`.
function createBucket(rate, burst) {
  let tokens = burst, last = Date.now();
  return function take() {
    const now = Date.now();
    tokens = Math.min(burst, tokens + ((now - last) / 1000) * rate);
    last = now;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
}

// Origin check for the WebSocket upgrade: a browser always sends Origin;
// it must be this site (or listed in ALLOWED_ORIGINS). Non-browser clients
// (no Origin) are allowed — they still need a valid Telegram signature.
function originAllowed(origin, host, allowList) {
  if (!origin) return true;
  let u;
  try { u = new URL(origin); } catch { return false; }
  if (allowList && allowList.includes(u.origin)) return true;
  return !!host && u.host === host;
}

module.exports = { securityHeaders, clientIp, createRateLimiter, createBucket, originAllowed };
