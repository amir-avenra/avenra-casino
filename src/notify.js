// Telegram push messages for the normal-trade race: sent ONLY to a human
// player whose app is closed (socket gone), so nobody who is watching gets
// spammed. Pure message builders + a rate-limited sender, so tests can run
// with a fake `send` and no network. A failed send (user never pressed
// Start, blocked the bot, Telegram down) is swallowed: it must never touch
// the game.
const MAX_PER_HOUR = 20;
const COOLDOWN_MS = { 'near-liq': 120000, tp: 3000, sl: 3000, liquidation: 3000, 'limit-filled': 3000, 'limit-cancelled': 3000, disconnect: 60000, 'match-end': 3000,
  'friend-joined': 2000, 'room-full': 3000, 'room-knock': 60000 };
const ROOM_KINDS = new Set(['friend-joined', 'room-full', 'room-knock']);

const faDigits = (s) => String(s).replace(/\d/g, (d) => '۰۱۲۳۴۵۶۷۸۹'[d]);
const money = (n) => '$' + Math.abs(n).toFixed(2);
const signed = (n) => (n >= 0 ? '+' : '−') + money(n);
const lvl = (n) => (n == null ? '—' : Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const cleanName = (n) => String(n || 'یک دوست').replace(/[\r\n]+/g, ' ').slice(0, 24);
const dirFa = (d) => (d === 'long' ? 'لانگ' : 'شورت');

const CANCEL_FA = {
  insufficient: 'موجودی برای مارجین سفارش کافی نبود',
  tpsl: 'قیمت از حد سود یا ضرر سفارش رد شده بود',
  manual: 'لغو شد',
  end: 'مسابقه تمام شد',
};

// Returns the Persian text for one event, or null if the event has no message.
function buildTradeMessage(kind, d) {
  d = d || {};
  switch (kind) {
    case 'near-liq':
      return '⚠️ نزدیک لیکویید شدی!\n' +
        `پوزیشن ${dirFa(d.dir)} ${faDigits(d.leverage)}x: قیمت الان ${lvl(d.price)} است و لیکویید در ${lvl(d.liq)} (فقط ${faDigits(d.pct.toFixed(d.pct < 1 ? 2 : 1))}٪ فاصله).\n` +
        'برگرد و پوزیشن را ببند یا حد ضرر بگذار.';
    case 'tp':
      return `🎯 حد سودت خورد!\nسود ${signed(d.pnl)} · موجودی ${money(d.balance)}`;
    case 'sl':
      return `🛑 حد ضررت خورد.\nنتیجه ${signed(d.pnl)} · موجودی ${money(d.balance)}`;
    case 'liquidation':
      return '💥 لیکویید شدی و مسابقه را باختی.\nدفعهٔ بعد با اهرم کمتر یا با حد ضرر وارد شو.';
    case 'limit-filled':
      return `✅ سفارشت پر شد!\n${dirFa(d.dir)} ${faDigits(d.leverage)}x در قیمت ${lvl(d.price)} باز شد (مارجین ${money(d.margin)}).`;
    case 'limit-cancelled':
      return `❌ سفارش در انتظارت لغو شد: ${CANCEL_FA[d.reason] || 'لغو شد'}.`;
    case 'disconnect':
      return `🔌 اتصالت از مسابقه قطع شده.\nتا ${faDigits(Math.max(1, Math.round(d.ms / 60000)))} دقیقهٔ دیگر برنگردی، مسابقه را می‌بازی.`;
    case 'match-end':
      return d.result === 'win' ? '🏆 مسابقهٔ ترید تمام شد و بردی! جایزه به موجودی‌ات اضافه شد.'
        : d.result === 'draw' ? '🤝 مسابقهٔ ترید مساوی شد؛ شرطت برگشت.'
        : '🏁 مسابقهٔ ترید تمام شد و این بار باختی.';
    case 'friend-joined': {
      const nm = cleanName(d.name);
      const left = Math.max(0, 4 - (d.count || 0));
      return `🤝 ${nm} وارد اتاق حکمت شد (${faDigits(d.count)} از ۴).\n` +
        (left > 0 ? `${faDigits(left)} نفر دیگر لازم است. ` : '') +
        `اتاق تا ${faDigits(d.ttlMin || 10)} دقیقهٔ دیگر باز می‌ماند.`;
    }
    case 'room-full':
      return '🃏 اتاق حکمت پر شد و منتظر توست!\nبرگرد تا بازی خودکار شروع شود' + (d.ttlMin ? ` (اتاق تا ${faDigits(d.ttlMin)} دقیقهٔ دیگر باز است).` : '.');
    case 'room-knock':
      return `👋 ${cleanName(d.name)} می‌خواهد وارد اتاق ${d.game || 'بازی'}ت شود ولی تو آنلاین نیستی.\nبرگرد تا بازی شروع شود.`;
    default:
      return null;
  }
}

// send(userId, text, replyMarkup) -> Promise. Returns a function
// notify(userId, kind, data) -> boolean (true = a message was attempted).
function makeNotifier({ send, miniAppUrl, now }) {
  const clock = now || (() => Date.now());
  const last = new Map();   // userId|kind -> time
  const hourly = new Map(); // userId -> [times]
  return function notify(userId, kind, data) {
    // Real accounts are 'tg:<telegram id>' (plain digits also accepted); guests and house bots have no Telegram chat.
    const id = String(userId).replace(/^tg:/, '');
    if (!/^\d+$/.test(id)) return false;
    const text = buildTradeMessage(kind, data);
    if (!text) return false;
    const t = clock();
    const k = id + '|' + kind;
    if (last.has(k) && t - last.get(k) < (COOLDOWN_MS[kind] || 5000)) return false;
    const arr = (hourly.get(id) || []).filter((x) => t - x < 3600000);
    if (arr.length >= MAX_PER_HOUR) { hourly.set(id, arr); return false; }
    arr.push(t); hourly.set(id, arr); last.set(k, t);
    const markup = miniAppUrl ? { inline_keyboard: [[{ text: ROOM_KINDS.has(kind) ? '🤝 برگرد به اتاق' : '🎰 برگرد به مسابقه', web_app: { url: miniAppUrl } }]] } : undefined;
    Promise.resolve().then(() => send(id, text, markup)).catch(() => {});
    return true;
  };
}

module.exports = { buildTradeMessage, makeNotifier, MAX_PER_HOUR };
