'use strict';
/* OCTAVA — private project hub for Amir.
   Auth (primary): independent Telegram OTP via dedicated OCTAVA bot
   (TELEGRAM_BOT_TOKEN + TELEGRAM_ALLOWED_ID in server env only; independent
   from the Daniel watcher account). Passkey (fingerprint / Face ID) is an
   optional secondary. First-run passkey enrollment requires SETUP_TOKEN. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse,
} = require('@simplewebauthn/server');

const PORT = process.env.PORT || 3002;
const RP_NAME = process.env.RP_NAME || 'OCTAVA';
const RP_ID = process.env.RP_ID || 'localhost';
const ORIGIN = process.env.ORIGIN || `http://localhost:${PORT}`;
const SETUP_TOKEN = process.env.SETUP_TOKEN || '';
const ASSISTANT_TOKEN = process.env.ASSISTANT_TOKEN || '';
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TELEGRAM_ALLOWED_ID = process.env.TELEGRAM_ALLOWED_ID || '';
const TELEGRAM_API_BASE = (process.env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/$/, '');
const DATA = path.join(__dirname, 'data');
const PUB = path.join(__dirname, 'public');
fs.mkdirSync(DATA, { recursive: true });

const F = {
  projects: path.join(DATA, 'projects.json'),
  creds: path.join(DATA, 'credentials.json'),
  inbox: path.join(DATA, 'assistant-inbox.jsonl'),
  outbox: path.join(DATA, 'assistant-outbox.json'),
  magic: path.join(DATA, 'magic.json'),
  otp: path.join(DATA, 'otp.json'),
  vault: path.join(DATA, 'vault.json'),
  publicUrl: path.join(DATA, 'public-url.txt'),
};
const readJSON = (f, dflt) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return dflt; } };
const writeJSON = (f, v) => { const t = f + '.tmp'; fs.writeFileSync(t, JSON.stringify(v, null, 1)); fs.renameSync(t, f); };

if (!fs.existsSync(F.projects)) {
  writeJSON(F.projects, {
    projects: [
      { id: 'casino', name: 'کازینو', latin: 'Casino', status: 'فعال', importance: 85, nextStep: 'تأیید سلامت نسخه 637b844 روی سرور و گرفتن نظر نهایی از تست زنده', deadline: '', reminders: [{ text: 'بکاپ خودکار هر دو شب ساعت ۰۰:۰۰ (فقط فایل RAR در واتس‌اپ)', due: '' }] },
      { id: 'exchange', name: 'صرافی', latin: 'Exchange', status: 'فعال', importance: 70, nextStep: 'تأیید دیپلوی نسخه b2aec1f روی سرور', deadline: '', reminders: [] },
      { id: 'relay', name: 'رله و نظاره‌گر تلگرام', latin: 'Telegram Relay / Watcher', status: 'فعال', importance: 80, nextStep: 'گزارش‌های خودکار ساعت ۱۳ و ۰۰ با قالب نهایی (عکس کاور، درصد اهمیت)', deadline: '', reminders: [{ text: 'اگر پل دنیل قطع شد اول سلامت را دوباره چک کن، بعد ری‌استارت', due: '' }] },
      { id: 'avenra', name: 'آونرا دیجیتال', latin: 'AVENRA Digital', status: 'در انتظار پاسخ', importance: 65, nextStep: 'پیگیری پاسخ Eterna و وضعیت WEEX؛ بچ بعدی اوتریچ فقط با درخواست امیر (ردیف 844)', deadline: '', reminders: [] },
      { id: 'trading', name: 'تحقیق تریدینگ', latin: 'Trading Research', status: 'متوقف با تصمیم امیر', importance: 30, nextStep: 'تست Coinalyze یا فورواردتست 4h فقط اگر امیر گفت؛ پاین اسکریپت ممنوع تا اثبات استراتژی', deadline: '', reminders: [] },
    ],
    ideas: [],
  });
}

/* ---------- project intelligence seed/migration (Muse-maintained) ---------- */
const SEED_META = {
  casino:{repo:'amir-avenra/avenra-casino',localPath:'~/casino-server',port:3001,healthUrl:'http://127.0.0.1:3001/health',head:'637b844',backupSchedule:'هر دو شب ساعت ۰۰:۰۰ تهران — RAR در واتس‌اپ',
    analysis:{health:'نامشخص روی سرور',text:'نسخه 637b844 (حکم آنلاین + اعلان تلگرام) در بکاپ‌های ۲۱ و ۲۳ دسامبر هست، اما دیپلوی و سلامت زنده‌اش هنوز تأیید نشده. نظر نهایی امیر درباره کارت‌های پوکر، صندلی پایین و حذف مکث اجباری هنوز گرفته نشده.',risks:['دیپلوی تأییدنشده','ربات خانگی موقت میز ۱ باید بعداً حذف شود'],updatedAt:'2026-12-24T00:00:00.000Z'}},
  exchange:{repo:'amir-avenra/avenra-exchange',localPath:'~/exchange-deploy',port:3000,healthUrl:'http://127.0.0.1:3000/',head:'b2aec1f',backupSchedule:'آخرین بکاپ کامل ۱۰ دسامبر (c290ad9) — روتین خودکار ندارد',
    analysis:{health:'نامشخص روی سرور',text:'نسخه b2aec1f نمایش Pro موبایل را بازطراحی کرد (تست ۴۹/۴۹) ولی دیپلویش تأیید نشده. امیر در ۱۰ دسامبر گفت «صرافی تا اینجا اوکیه». ایموجی پریمیوم هنوز پیاده نشده و به آیدی ایموجی‌های امیر نیاز دارد.',risks:['دیپلوی تأییدنشده','شکاف بکاپ از ۱۰ دسامبر'],updatedAt:'2026-12-24T00:00:00.000Z'}},
  relay:{repo:'',localPath:'~/telegram-relay-bridge',port:8787,healthUrl:'',head:'fa26cf6',backupSchedule:'پکیج هنداوور ۲۲ دسامبر موجود است',
    analysis:{health:'زنده',text:'پل دنیل با هد fa26cf6 زنده است؛ گزارش خودکار ساعت ۱۳ و ۰۰ تهران فعال شد (عکس کاور متناسب با محتوا، فونت نسخ، عدد وزیرمتن، درصد اهمیت، وضعیت منابع). پل ممکن است خودش قطع و وصل شود؛ قبل از ری‌استارت سلامت را دوباره چک کن.',risks:['پل و tailscaled بعد از ریبوت سرور خودکار بالا نمی‌آیند'],updatedAt:'2026-12-24T00:00:00.000Z'}},
  avenra:{repo:'',localPath:'~/workspace/avenra',port:null,healthUrl:'',head:'',backupSchedule:'بکاپ ۱۰ دسامبر موجود است',
    analysis:{health:'در انتظار پاسخ',text:'اولویت WEEX با ۶۵٪ ریوشیر؛ هیچ قراردادی با هیچ صرافی امضا نشده. پاسخ Eterna از ۶ دسامبر در انتظار است. لیدهای کنیا و بنگلادش تا تأیید منطقه نگه داشته شده‌اند. اوتریچ بعدی از ردیف 844 فقط با درخواست امیر.',risks:['چت WEEX BD از ۲۰ نوامبر سرد است','امیرعلی در دسترس نیست'],updatedAt:'2026-12-24T00:00:00.000Z'}},
  trading:{repo:'',localPath:'~/workspace/trading',port:null,healthUrl:'',head:'',backupSchedule:'گزارش‌های بک‌تست در workspace',
    analysis:{health:'متوقف با تصمیم امیر',text:'هیچ استراتژی اثبات‌شده‌ای وجود ندارد: S&D و ICT مکانیکی لبه قابل معامله ندارند، اسکالپ مرده است. کاندیدای 4h sig9 فقط امیدوارکننده و اثبات‌نشده است. پاین اسکریپت تا اثبات استراتژی ممنوع.',risks:['ریسک شروع دوباره از صفر بدون یادآوری نتایج قبلی'],updatedAt:'2026-12-24T00:00:00.000Z'}},
};
(function enrich(){
  const db=readJSON(F.projects,{projects:[],ideas:[]}); let changed=false;
  for(const pr of db.projects){ const m=SEED_META[pr.id]; if(!m) continue;
    for(const k of Object.keys(m)) if(pr[k]===undefined){pr[k]=m[k];changed=true;}
    if(!pr.updatedAt){pr.updatedAt='2026-12-24T00:00:00.000Z';changed=true;}
    if(pr.lastSync===undefined){pr.lastSync='';changed=true;}
    if(!Array.isArray(pr.commits)){pr.commits=[];changed=true;}
  }
  if(changed) writeJSON(F.projects,db);
})();

if (!fs.existsSync(F.outbox)) writeJSON(F.outbox, []);
if (!fs.existsSync(F.inbox)) fs.writeFileSync(F.inbox, '');

/* ---------- sessions (in-memory; restart = re-login with passkey) ---------- */
const sessions = new Map(); // sid -> expiry
const challenges = new Map(); // key -> {challenge, exp}
function newSession(res, req) {
  const sid = crypto.randomBytes(32).toString('hex');
  const days = 30;
  sessions.set(sid, Date.now() + days * 24 * 3600e3);
  const secure = ORIGIN.startsWith('https') || (req && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https');
  res.setHeader('Set-Cookie', `octava_sid=${sid}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${days * 24 * 3600}${secure ? '; Secure' : ''}`);
}
function authed(req) {
  const m = /(?:^|;\s*)octava_sid=([a-f0-9]+)/.exec(req.headers.cookie || '');
  if (!m) return false;
  const exp = sessions.get(m[1]);
  return !!exp && exp > Date.now();
}
const creds = () => readJSON(F.creds, []);
const enrolled = () => creds().length > 0;

/* ---------- helpers ---------- */
function send(res, code, body, type = 'application/json; charset=utf-8') {
  const b = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(code, { 'Content-Type': type, 'Content-Length': b.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
  res.end(b);
}
function body(req) {
  return new Promise((resolve, reject) => {
    let d = ''; req.on('data', c => { d += c; if (d.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}
const b64url = buf => Buffer.from(buf).toString('base64url');
const fromB64url = s => new Uint8Array(Buffer.from(s, 'base64url'));


/* ---------- backup zip (store/deflate, no deps, never credentials) ---------- */
const CRC_TABLE=(()=>{const t=[];for(let n=0;n<256;n++){let c=n;for(let k=0;k<8;k++)c=c&1?0xEDB88320^(c>>>1):c>>>1;t[n]=c>>>0;}return t;})();
function crc32(buf){let c=0xFFFFFFFF;for(const b of buf)c=CRC_TABLE[(c^b)&0xFF]^(c>>>8);return (c^0xFFFFFFFF)>>>0;}
function makeZip(files){ // files: [{name,data:Buffer}]
  const chunks=[],central=[];let offset=0;const now=new Date();
  const dosTime=((now.getHours()&31)<<11)|((now.getMinutes()&63)<<5)|((now.getSeconds()/2)&31);
  const dosDate=(((now.getFullYear()-1980)&127)<<9)|(((now.getMonth()+1)&15)<<5)|(now.getDate()&31);
  for(const f of files){
    const name=Buffer.from(f.name,'utf8');const crc=crc32(f.data);const comp=zlib.deflateRawSync(f.data);
    const head=Buffer.alloc(30);head.writeUInt32LE(0x04034b50,0);head.writeUInt16LE(20,4);head.writeUInt16LE(0x0800,6);
    head.writeUInt16LE(8,8);head.writeUInt16LE(dosTime,10);head.writeUInt16LE(dosDate,12);
    head.writeUInt32LE(crc,14);head.writeUInt32LE(comp.length,18);head.writeUInt32LE(f.data.length,22);
    head.writeUInt16LE(name.length,26);head.writeUInt16LE(0,28);
    chunks.push(head,name,comp);
    const cen=Buffer.alloc(46);cen.writeUInt32LE(0x02014b50,0);cen.writeUInt16LE(20,4);cen.writeUInt16LE(20,6);
    cen.writeUInt16LE(0x0800,8);cen.writeUInt16LE(8,10);cen.writeUInt16LE(dosTime,12);cen.writeUInt16LE(dosDate,14);
    cen.writeUInt32LE(crc,16);cen.writeUInt32LE(comp.length,20);cen.writeUInt32LE(f.data.length,24);
    cen.writeUInt16LE(name.length,28);cen.writeUInt32LE(offset,42);
    central.push(cen,name);offset+=head.length+name.length+comp.length;
  }
  const cenBuf=Buffer.concat(central);const end=Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50,0);end.writeUInt16LE(files.length,8);end.writeUInt16LE(files.length,10);
  end.writeUInt32LE(cenBuf.length,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([...chunks,cenBuf,end]);
}
function backupFiles(){
  const out=[];const skip=new Set(['credentials.json','magic.json','otp.json']);
  for(const name of fs.readdirSync(DATA)){
    if(skip.has(name)||name.endsWith('.tmp'))continue;
    const fp=path.join(DATA,name);if(!fs.statSync(fp).isFile())continue;
    out.push({name:'data/'+name,data:fs.readFileSync(fp)});
  }
  out.push({name:'README-backup.txt',data:Buffer.from('OCTAVA backup '+new Date().toISOString()+'\ncredentials.json و هیچ رازی داخل این بکاپ نیست.\ndata/vault.json فقط متن رمزشده گاوصندوق است؛ عبارت عبور داخل بکاپ نیست و بدون آن گاوصندوق باز نمی‌شود.\n','utf8')});
  return out;
}
/* ---------- GitHub public sync (repos are public; no token) ---------- */
async function githubCommits(repo){
  const r=await fetch(`https://api.github.com/repos/${repo}/commits?per_page=10`,{headers:{'User-Agent':'OCTAVA','Accept':'application/vnd.github+json'},signal:AbortSignal.timeout(15000)});
  if(!r.ok) throw new Error('GitHub HTTP '+r.status);
  const j=await r.json();
  return j.map(c=>({sha:String(c.sha).slice(0,7),message:String(c.commit.message).split('\n')[0].slice(0,160),date:c.commit.author.date,author:c.commit.author.name}));
}

/* ---------- magic links (assistant-minted, one-time, for tunnel URLs) ---------- */
const magicAttempts = new Map(); // ip -> [timestamps]
function clientIp(req){ return String(req.headers['x-forwarded-for']||'').split(',')[0].trim() || req.socket.remoteAddress || 'unknown'; }
function magicRateLimited(req){
  const ip=clientIp(req), now=Date.now();
  const list=(magicAttempts.get(ip)||[]).filter(t=>now-t<10*60e3);
  list.push(now); magicAttempts.set(ip,list);
  return list.length>10;
}
const sha256 = v => crypto.createHash('sha256').update(v).digest('hex');
function publicUrl(){
  try{ const u=fs.readFileSync(F.publicUrl,'utf8').trim(); return /^https:\/\/[\w.-]+(?::\d+)?$/.test(u)?u:''; }catch{ return ''; }
}
function tokenOk(given){
  if(!ASSISTANT_TOKEN || !given) return false;
  const a=Buffer.from(String(given)), b=Buffer.from(ASSISTANT_TOKEN);
  return a.length===b.length && crypto.timingSafeEqual(a,b);
}
const magicError = msg => `<!doctype html><html lang="fa" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OCTAVA</title><body style="font-family:sans-serif;background:#0b0e14;color:#e8ecf4;display:grid;place-items:center;min-height:100vh;margin:0"><div style="text-align:center;padding:24px"><h1>OCTAVA</h1><p>${msg}</p><p>از Muse یک لینک تازه بخواه.</p></div></body></html>`;


/* ---------- Telegram OTP login (dedicated OCTAVA bot, independent of Daniel) ---------- */
const otpRequests = new Map(); // ip -> [timestamps]
const otpConfigured = () => !!(TELEGRAM_BOT_TOKEN && TELEGRAM_ALLOWED_ID);
const otpHash = code => sha256('octava-otp:' + TELEGRAM_ALLOWED_ID + ':' + code);
async function sendTelegramCode(code){
  const r = await fetch(`${TELEGRAM_API_BASE}/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({ chat_id: TELEGRAM_ALLOWED_ID,
      text: `کد ورود OCTAVA: ${code}\nاین کد ۵ دقیقه اعتبار دارد. اگر خودت درخواست ندادی، نادیده‌اش بگیر.` }),
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error('telegram send failed');
  const j = await r.json().catch(()=>({}));
  if (j && j.ok === false) throw new Error('telegram send failed');
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;

    if (p === '/health') { const pu=publicUrl(); return send(res, 200, { ok: true, app: 'octava', enrolled: enrolled(), time: new Date().toISOString(), ...(pu?{publicUrl:pu}:{}) }); }



    /* ----- Telegram OTP: request + verify (primary login) ----- */
    if (p === '/auth/telegram/request' && req.method === 'POST') {
      if (!otpConfigured()) return send(res, 503, { error: 'ربات تلگرام OCTAVA هنوز روی سرور تنظیم نشده است' });
      const ip = clientIp(req), now = Date.now();
      const list = (otpRequests.get(ip)||[]).filter(t => now - t < 3600e3);
      if (list.length && now - list[list.length-1] < 60e3)
        return send(res, 429, { error: 'کمی صبر کن؛ هر دقیقه فقط یک کد می‌شود گرفت' });
      if (list.length >= 5)
        return send(res, 429, { error: 'سقف درخواست کد در این ساعت پر شده؛ بعداً دوباره امتحان کن' });
      list.push(now); otpRequests.set(ip, list);
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      writeJSON(F.otp, { hash: otpHash(code), exp: now + 5*60e3, attempts: 0, createdAt: new Date(now).toISOString() });
      try { await sendTelegramCode(code); }
      catch { try { fs.unlinkSync(F.otp); } catch {} return send(res, 502, { error: 'ارسال کد تلگرام نشد؛ چند لحظه دیگر دوباره امتحان کن' }); }
      return send(res, 200, { ok: true, expiresInSec: 300 });
    }
    if (p === '/auth/telegram/verify' && req.method === 'POST') {
      const b = await body(req);
      const code = String(b.code || '').trim();
      if (!/^\d{6}$/.test(code)) return send(res, 400, { error: 'کد باید ۶ رقم باشد' });
      const rec = readJSON(F.otp, null);
      if (!rec) return send(res, 400, { error: 'کد فعالی نیست؛ اول کد تازه بگیر' });
      if (rec.exp <= Date.now()) { try { fs.unlinkSync(F.otp); } catch {}
        return send(res, 400, { error: 'مهلت این کد تمام شده؛ کد تازه بگیر' }); }
      if ((rec.attempts||0) >= 5) { try { fs.unlinkSync(F.otp); } catch {}
        return send(res, 429, { error: 'تلاش‌های این کد تمام شد؛ کد تازه بگیر' }); }
      const a = Buffer.from(otpHash(code)), bb = Buffer.from(String(rec.hash||''));
      const ok = a.length === bb.length && crypto.timingSafeEqual(a, bb);
      if (!ok) {
        rec.attempts = (rec.attempts||0) + 1;
        if (rec.attempts >= 5) { try { fs.unlinkSync(F.otp); } catch {} }
        else writeJSON(F.otp, rec);
        return send(res, 400, { error: 'کد اشتباه است' });
      }
      try { fs.unlinkSync(F.otp); } catch {} // single use
      newSession(res, req);
      return send(res, 200, { verified: true });
    }

    /* ----- magic link: mint (assistant only) + one-time login ----- */
    if (p === '/auth/magic/mint' && req.method === 'POST') {
      if (!tokenOk(req.headers['x-assistant-token'])) return send(res, 403, { error: 'forbidden' });
      const token = crypto.randomBytes(32).toString('base64url');
      const now = Date.now();
      const list = readJSON(F.magic, []).filter(m => m.exp > now);
      list.push({ hash: sha256(token), exp: now + 10 * 60e3, createdAt: new Date(now).toISOString() });
      writeJSON(F.magic, list);
      return send(res, 200, { token, path: '/auth/magic/' + token, expiresAt: new Date(now + 10 * 60e3).toISOString() });
    }
    const mMagic = /^\/auth\/magic\/([A-Za-z0-9_-]{20,})$/.exec(p);
    if (mMagic && req.method === 'GET') {
      if (magicRateLimited(req)) return send(res, 429, magicError('تلاش‌های زیادی انجام شده؛ چند دقیقه صبر کن.'), 'text/html; charset=utf-8');
      const hash = sha256(mMagic[1]);
      const list = readJSON(F.magic, []);
      const i = list.findIndex(m => m.hash === hash);
      if (i < 0) return send(res, 400, magicError('این لینک معتبر نیست یا قبلاً استفاده شده.'), 'text/html; charset=utf-8');
      const entry = list[i];
      list.splice(i, 1); writeJSON(F.magic, list); // single use: consume even if expired
      if (entry.exp <= Date.now()) return send(res, 400, magicError('مهلت این لینک تمام شده.'), 'text/html; charset=utf-8');
      newSession(res, req);
      res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
      return res.end();
    }

    /* ----- WebAuthn registration (first-run: SETUP_TOKEN; later: must be logged in) ----- */
    if (p === '/auth/register/options' && req.method === 'POST') {
      const b = await body(req);
      if (!enrolled()) {
        if (!SETUP_TOKEN || b.setupToken !== SETUP_TOKEN) return send(res, 403, { error: 'setup token required' });
      } else if (!authed(req)) return send(res, 401, { error: 'login first to add a device' });
      const opts = await generateRegistrationOptions({
        rpName: RP_NAME, rpID: RP_ID,
        userName: 'amir', userDisplayName: 'امیر',
        userID: new TextEncoder().encode('amir-octava'),
        attestationType: 'none',
        excludeCredentials: creds().map(c => ({ id: c.id, transports: c.transports })),
        authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
      });
      challenges.set('reg', { challenge: opts.challenge, exp: Date.now() + 5 * 60e3 });
      return send(res, 200, opts);
    }
    if (p === '/auth/register/verify' && req.method === 'POST') {
      const b = await body(req);
      if (!enrolled()) {
        if (!SETUP_TOKEN || b.setupToken !== SETUP_TOKEN) return send(res, 403, { error: 'setup token required' });
      } else if (!authed(req)) return send(res, 401, { error: 'login first to add a device' });
      const ch = challenges.get('reg');
      if (!ch || ch.exp < Date.now()) return send(res, 400, { error: 'challenge expired' });
      const v = await verifyRegistrationResponse({
        response: b.response, expectedChallenge: ch.challenge,
        expectedOrigin: ORIGIN, expectedRPID: RP_ID, requireUserVerification: false,
      });
      if (!v.verified || !v.registrationInfo) return send(res, 400, { error: 'not verified' });
      const c = v.registrationInfo.credential;
      const list = creds();
      list.push({ id: c.id, publicKey: b64url(c.publicKey), counter: c.counter, transports: b.response.response.transports || [], device: String(b.device || 'دستگاه').slice(0, 60), createdAt: new Date().toISOString() });
      writeJSON(F.creds, list);
      challenges.delete('reg');
      newSession(res, req);
      return send(res, 200, { verified: true });
    }

    /* ----- WebAuthn login ----- */
    if (p === '/auth/login/options' && req.method === 'POST') {
      if (!enrolled()) return send(res, 409, { error: 'not enrolled yet' });
      const opts = await generateAuthenticationOptions({
        rpID: RP_ID, userVerification: 'preferred',
        allowCredentials: creds().map(c => ({ id: c.id, transports: c.transports })),
      });
      challenges.set('login', { challenge: opts.challenge, exp: Date.now() + 5 * 60e3 });
      return send(res, 200, opts);
    }
    if (p === '/auth/login/verify' && req.method === 'POST') {
      const b = await body(req);
      const ch = challenges.get('login');
      if (!ch || ch.exp < Date.now()) return send(res, 400, { error: 'challenge expired' });
      const cred = creds().find(c => c.id === b.response.id);
      if (!cred) return send(res, 400, { error: 'unknown credential' });
      const v = await verifyAuthenticationResponse({
        response: b.response, expectedChallenge: ch.challenge,
        expectedOrigin: ORIGIN, expectedRPID: RP_ID, requireUserVerification: false,
        credential: { id: cred.id, publicKey: fromB64url(cred.publicKey), counter: cred.counter, transports: cred.transports },
      });
      if (!v.verified) return send(res, 400, { error: 'not verified' });
      const list = creds().map(c => c.id === cred.id ? { ...c, counter: v.authenticationInfo.newCounter } : c);
      writeJSON(F.creds, list);
      challenges.delete('login');
      newSession(res, req);
      return send(res, 200, { verified: true });
    }
    if (p === '/auth/logout' && req.method === 'POST') {
      const m = /(?:^|;\s*)octava_sid=([a-f0-9]+)/.exec(req.headers.cookie || '');
      if (m) sessions.delete(m[1]);
      res.setHeader('Set-Cookie', 'octava_sid=; HttpOnly; Path=/; Max-Age=0');
      return send(res, 200, { ok: true });
    }
    if (p === '/auth/state') return send(res, 200, { enrolled: enrolled(), authed: authed(req), telegramOtp: otpConfigured() });

    /* ----- API (login required) ----- */
    if (p.startsWith('/api/')) {
      if (!authed(req)) return send(res, 401, { error: 'login required' });
      const db = readJSON(F.projects, { projects: [], ideas: [] });

      if (p === '/api/data' && req.method === 'GET') {
        const inbox = fs.readFileSync(F.inbox, 'utf8').trim().split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
        return send(res, 200, { ...db, assistant: { inbox, outbox: readJSON(F.outbox, []) } });
      }
      /* ----- encrypted vault: server stores ONLY ciphertext blob.
         Passphrase/key/plaintext are derived and kept in the browser
         (PBKDF2 -> AES-GCM); they never reach this server. ----- */
      if (p === '/api/vault' && req.method === 'GET') {
        const v = readJSON(F.vault, null);
        if (!v) return send(res, 200, { exists: false });
        return send(res, 200, { exists: true, salt: v.salt, iv: v.iv, ciphertext: v.ciphertext, updatedAt: v.updatedAt });
      }
      if (p === '/api/vault' && req.method === 'PUT') {
        const b = await body(req);
        const isB64 = s => typeof s === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(s);
        if (!isB64(b.salt) || !isB64(b.iv) || !isB64(b.ciphertext))
          return send(res, 400, { error: 'قالب گاوصندوق معتبر نیست' });
        if (b.salt.length > 100 || b.iv.length > 100 || b.ciphertext.length > 900000)
          return send(res, 413, { error: 'گاوصندوق بیش از حد بزرگ است' });
        const blob = { salt: b.salt, iv: b.iv, ciphertext: b.ciphertext, updatedAt: new Date().toISOString() };
        writeJSON(F.vault, blob);
        return send(res, 200, { ok: true, updatedAt: blob.updatedAt });
      }
      if (p === '/api/projects' && req.method === 'POST') {
        const b = await body(req);
        const proj = {
          id: crypto.randomBytes(6).toString('hex'),
          name: String(b.name || 'بدون نام').slice(0, 120),
          latin: String(b.latin || '').slice(0, 120),
          status: String(b.status || 'ایده').slice(0, 60),
          importance: Math.max(0, Math.min(100, +b.importance || 50)),
          nextStep: String(b.nextStep || '').slice(0, 500),
          deadline: String(b.deadline || '').slice(0, 40),
          reminders: Array.isArray(b.reminders) ? b.reminders.slice(0, 20) : [],
          repo: String(b.repo||'').slice(0,120), localPath: String(b.localPath||'').slice(0,200),
          port: b.port?+b.port:null, healthUrl: String(b.healthUrl||'').slice(0,300),
          head:'', lastSync:'', commits:[], backupSchedule:String(b.backupSchedule||'').slice(0,200),
          analysis:{health:'',text:'',risks:[],updatedAt:''}, updatedAt:new Date().toISOString(),
        };
        db.projects.push(proj); writeJSON(F.projects, db);
        return send(res, 200, proj);
      }
      const mProj = /^\/api\/projects\/([\w-]+)$/.exec(p);
      if (mProj && req.method === 'PUT') {
        const b = await body(req);
        const i = db.projects.findIndex(x => x.id === mProj[1]);
        if (i < 0) return send(res, 404, { error: 'not found' });
        const cur = db.projects[i];
        db.projects[i] = {
          ...cur,
          name: String(b.name ?? cur.name).slice(0, 120),
          latin: String(b.latin ?? cur.latin ?? '').slice(0, 120),
          status: String(b.status ?? cur.status).slice(0, 60),
          importance: Math.max(0, Math.min(100, +(b.importance ?? cur.importance))),
          nextStep: String(b.nextStep ?? cur.nextStep).slice(0, 500),
          deadline: String(b.deadline ?? cur.deadline ?? '').slice(0, 40),
          reminders: Array.isArray(b.reminders) ? b.reminders.slice(0, 20) : cur.reminders,
          repo: String(b.repo ?? cur.repo ?? '').slice(0,120),
          localPath: String(b.localPath ?? cur.localPath ?? '').slice(0,200),
          port: b.port!==undefined?(b.port?+b.port:null):(cur.port??null),
          healthUrl: String(b.healthUrl ?? cur.healthUrl ?? '').slice(0,300),
          backupSchedule: String(b.backupSchedule ?? cur.backupSchedule ?? '').slice(0,200),
          updatedAt: new Date().toISOString(),
        };
        writeJSON(F.projects, db);
        return send(res, 200, db.projects[i]);
      }
      const mDone = /^\/api\/projects\/([\w-]+)\/done$/.exec(p);
      if (mDone && req.method === 'POST') {
        const b = await body(req);
        const proj = db.projects.find(x => x.id === mDone[1]);
        if (!proj) return send(res, 404, { error: 'not found' });
        proj.history = proj.history || [];
        if (proj.nextStep) proj.history.push({ step: proj.nextStep, doneAt: new Date().toISOString() });
        proj.nextStep = String(b.nextStep || '').slice(0, 500); proj.updatedAt=new Date().toISOString();
        writeJSON(F.projects, db);
        return send(res, 200, proj);
      }
      
      const mSync = /^\/api\/projects\/([\w-]+)\/sync$/.exec(p);
      if (mSync && req.method === 'POST') {
        const proj = db.projects.find(x => x.id === mSync[1]);
        if (!proj) return send(res, 404, { error: 'not found' });
        if (!proj.repo) return send(res, 400, { error: 'این پروژه ریپو ندارد؛ وضعیتش را Muse نگه می‌دارد' });
        const commits = await githubCommits(proj.repo);
        const prevHead = proj.head || '';
        const latest = commits[0] || null;
        const idx = commits.findIndex(c => c.sha === prevHead);
        const newCommits = prevHead ? (idx >= 0 ? commits.slice(0, idx) : commits) : commits.slice(0, 1);
        proj.commits = commits;
        proj.head = latest ? latest.sha : proj.head;
        proj.lastSync = new Date().toISOString();
        proj.updatedAt = proj.lastSync;
        writeJSON(F.projects, db);
        return send(res, 200, { project: proj, prevHead, latest, newCommits, changed: !!latest && latest.sha !== prevHead });
      }
      if (p === '/api/backup' && req.method === 'GET') {
        const zip = makeZip(backupFiles());
        const stamp = new Date().toISOString().slice(0, 10);
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': zip.length,
          'Content-Disposition': `attachment; filename="octava-backup-${stamp}.zip"`, 'Cache-Control': 'no-store' });
        return res.end(zip);
      }
      if (p === '/api/ideas' && req.method === 'POST') {
        const b = await body(req);
        const idea = { id: crypto.randomBytes(6).toString('hex'), text: String(b.text || '').slice(0, 1000), createdAt: new Date().toISOString() };
        if (!idea.text) return send(res, 400, { error: 'empty' });
        db.ideas.unshift(idea); writeJSON(F.projects, db);
        return send(res, 200, idea);
      }
      if (p === '/api/assistant' && req.method === 'POST') {
        const b = await body(req);
        const msg = { id: crypto.randomBytes(6).toString('hex'), text: String(b.text || '').slice(0, 4000), createdAt: new Date().toISOString(), status: 'new' };
        if (!msg.text) return send(res, 400, { error: 'empty' });
        fs.appendFileSync(F.inbox, JSON.stringify(msg) + '\n');
        return send(res, 200, msg);
      }
      return send(res, 404, { error: 'not found' });
    }

    /* ----- static ----- */
    const file = p === '/' ? 'index.html' : p.slice(1);
    if (!/^[\w.-]+$/.test(file)) return send(res, 404, 'not found', 'text/plain');
    const fp = path.join(PUB, file);
    if (!fs.existsSync(fp)) return send(res, 404, 'not found', 'text/plain');
    const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
    return send(res, 200, fs.readFileSync(fp), types[path.extname(fp)] || 'application/octet-stream');
  } catch (e) {
    console.error(e);
    return send(res, 500, { error: String(e.message || e) });
  }
});
server.listen(PORT, () => console.log(`OCTAVA on :${PORT} rp=${RP_ID} origin=${ORIGIN} enrolled=${enrolled()}`));
