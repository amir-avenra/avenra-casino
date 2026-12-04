// Telegram profile photos: fetched server-side with the bot token (the token
// never leaves the server) and cached under data/avatars. Served at
// /avatars/<tgid>.jpg. If a user has no photo, or the bot cannot see it,
// avatarUrlFor() returns null and the client falls back to initials.
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'data', 'avatars');
const known = new Map(); // userId ('tg:123') -> '/avatars/123.jpg'
const missing = new Map(); // userId -> time of the last failed lookup (no photo / API error)
const MISSING_TTL_MS = 60 * 60 * 1000;

function fileFor(userId) {
  const m = /^tg:(\d+)$/.exec(userId || '');
  return m ? path.join(DIR, m[1] + '.jpg') : null;
}
function urlFor(userId) {
  const m = /^tg:(\d+)$/.exec(userId || '');
  return m ? '/avatars/' + m[1] + '.jpg' : null;
}

// Pre-populate from disk so avatars survive a restart.
try {
  fs.mkdirSync(DIR, { recursive: true });
  for (const f of fs.readdirSync(DIR)) {
    const m = /^(\d+)\.jpg$/.exec(f);
    if (m) known.set('tg:' + m[1], '/avatars/' + f);
  }
} catch { /* avatars are optional */ }

function avatarUrlFor(userId) { return known.get(userId) || null; }

async function fetchAvatar(token, userId) {
  if (!token || !/^tg:\d+$/.test(userId || '')) return null;
  if (known.has(userId)) return known.get(userId);
  const lastMiss = missing.get(userId);
  if (lastMiss && Date.now() - lastMiss < MISSING_TTL_MS) return null; // do not hammer the Telegram API on every login
  missing.set(userId, Date.now());
  try {
    const tgId = userId.slice(3);
    const call = async (method, body) => {
      const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      const data = await res.json().catch(() => ({}));
      if (!data.ok) throw new Error(data.description || method + ' failed');
      return data.result;
    };
    const photos = await call('getUserProfilePhotos', { user_id: Number(tgId), limit: 1 });
    if (!photos || !photos.photos || !photos.photos.length) return null;
    const sizes = photos.photos[0];
    const best = sizes[sizes.length - 1];
    const file = await call('getFile', { file_id: best.file_id });
    if (!file || !file.file_path) return null;
    const img = await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`, {
      signal: AbortSignal.timeout(20000),
    });
    if (!img.ok) return null;
    const buf = Buffer.from(await img.arrayBuffer());
    if (buf.length < 100) return null;
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(fileFor(userId), buf);
    const url = urlFor(userId);
    known.set(userId, url);
    return url;
  } catch (err) {
    console.error('[avatar] fetch failed for', userId, err.message);
    return null;
  }
}

function avatarRouter() {
  const express = require('express');
  const r = express.Router();
  r.get('/:file', (req, res) => {
    const m = /^(\d+)\.jpg$/.exec(req.params.file || '');
    if (!m) return res.sendStatus(404);
    const p = path.join(DIR, m[1] + '.jpg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(p, (err) => { if (err) res.sendStatus(404); });
  });
  return r;
}

module.exports = { avatarUrlFor, fetchAvatar, avatarRouter };
