// Telegram bot for the casino (@Black_bet_bot): answers /start with a
// Persian rich-message menu (Bot API sendRichMessage: heading, balance
// table, coloured in-message buttons, collapsible details) that opens
// the Mini App. If Telegram rejects the rich message for any reason, the
// bot falls back to the plain welcome message, so /start never breaks.
// Runs on long polling (getUpdates) — no webhook needed.
//
// Env: TELEGRAM_BOT_TOKEN (required), TELEGRAM_MINI_APP_URL (the mini-app
// address; update it in .env whenever the public address changes),
// TELEGRAM_ADMIN_IDS (comma-separated numeric Telegram ids, e.g. 704758220).
// The welcome recognises an admin by numeric id and tells them the admin
// panel is available inside the Mini App; other users get the normal
// welcome only. The bot never decides admin rights for the Mini App —
// the server re-verifies initData + admin id on every admin request.
//
// Balance: fetched per Telegram user from the unified ledger service
// (same balance as the Mini App). A new user is 0 GRAM; if the ledger
// is unreachable the menu says so instead of showing a fake zero.
const DEFAULT_MINI_APP_URL = 'https://example.invalid/casino';

// Single source for the Mini App address: same configured URL the
// BotFather menu button uses. CASINO_PUBLIC_BASE_URL is the fallback
// (same public tunnel). Never fall back to a placeholder host: a
// web_app button pointing at example.invalid gives the user
// ERR_NAME_NOT_RESOLVED, so invalid/missing config yields '' and
// builders omit the button instead of shipping a broken link.
function resolveMiniAppUrl(env = process.env) {
  const raw = (env.TELEGRAM_MINI_APP_URL || env.CASINO_PUBLIC_BASE_URL || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || !u.hostname || u.hostname.endsWith('.invalid')) return '';
    return raw.replace(/\/+$/, '');
  } catch { return ''; }
}

function adminIds() {
  return (process.env.TELEGRAM_ADMIN_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function isAdminId(tgId) {
  return adminIds().includes(String(tgId));
}


// --- Ledger balance for the menu -------------------------------------
// Same service the Mini App balance comes from (127.0.0.1 only).
// Returns {state:'ok', gram, usd} or {state:'unavailable'}.
async function fetchMenuBalance(tgId, fetchFn = fetch, env = process.env) {
  if (!tgId || env.CASINO_LEDGER_TEST !== '1') return { state: 'unavailable' };
  const base = (env.CASINO_LEDGER_TEST_URL || 'http://127.0.0.1:8791').replace(/\/+$/, '');
  const get = async (path) => {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), 4000);
    try {
      const r = await fetchFn(base + path, { signal: c.signal });
      if (!r.ok) throw new Error('http_' + r.status);
      return await r.json();
    } finally { clearTimeout(t); }
  };
  try {
    const bal = await get(`/balance?user_id=${encodeURIComponent(tgId)}`);
    const n = bal.balances_nano || {};
    const totalNano = (n.available || 0) + (n.held_for_game || 0) + (n.held_for_withdrawal || 0);
    const gram = totalNano / 1e9;
    let usd = null;
    try {
      const price = await get('/price');
      if (price && typeof price.usd === 'number' && price.usd > 0) usd = gram * price.usd;
    } catch { /* USD equivalent is display-only; GRAM still shows */ }
    return { state: 'ok', gram, usd };
  } catch {
    return { state: 'unavailable' };
  }
}

function formatBalance(info) {
  if (!info || info.state !== 'ok') return 'موجودی در دسترس نیست';
  const g = info.gram >= 0.01 || info.gram === 0
    ? info.gram.toFixed(2)
    : info.gram.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  return `${g} GRAM` + (info.usd != null ? ` ≈ $${info.usd.toFixed(2)}` : '');
}

// Pure function (no network) so tests can check the message text.
// Plain fallback welcome, used only if the rich message is rejected.
function buildStartMessage(miniAppUrl, isAdmin, balanceInfo) {
  const url = resolveMiniAppUrl({ TELEGRAM_MINI_APP_URL: miniAppUrl || '' });
  const text =
    '👋 به کازینو خوش اومدی!\n\n' +
    'پوکر، حکم، تخته‌نرد، کرش، پنالتی، مسابقهٔ ماشین، گردونه و ترید؛\n' +
    'با پول واقعی و موجودی GRAM.\n\n' +
    '💰 موجودی تو: ' + formatBalance(balanceInfo) + '\n\n' +
    '👇 برای ورود به کازینو، دکمه‌ی زیر رو بزن:' +
    (isAdmin
      ? '\n\n🛠 شما ادمین هستید؛ پنل مدیریت (افزودن/کم‌کردن دلار، بن و رفع بن، مشاهده کاربر) داخل مینی‌اپ، در بخش پروفایل، در دسترس است.'
      : '');
  const reply_markup = url
    ? { inline_keyboard: [[{ text: '🎰 ورود به کازینو', web_app: { url } }]] }
    : { inline_keyboard: [] };
  return { text, reply_markup };
}

// Premium (custom) emoji IDs found by Daniel (Team Core msg 1633).
// This menu sends blocks, not HTML: tg-emoji tags would show literally
// and InputRichMessageButton has no icon field (that field belongs to
// inline-keyboard buttons). The blocks form is a RichTextCustomEmoji
// object inside the text array, with the standard emoji as
// alternative_text so the menu never breaks if premium display is
// unavailable for this bot.
const PREMIUM = {
  title: ['5438480588845652367', '🎰'],
  balance: ['5199594121295047860', '💰'],
  entry: ['5199800485883685380', '🎮'],
  wheel: ['5206334617199581879', '🎡'],
  history: ['5303265904446971491', '🕒'],
  topup: ['5364263511021104021', '💵'],
  rules: ['5321270428826606374', '📔'],
  poker: ['5199516987977378988', '🃏'],
  hokm: ['5375099241062506431', '♠️'],
  penalty: ['5199634219109723816', '⚽️'],
  race: ['5368603575473708147', '🏎'],
  crash: ['5303391304607115756', '🚀'],
  nardi: ['5375543125932550466', '🎲'],
  trade: ['5305732671668790148', '📈'],
  gift: ['5215440433198413312', '🎁'],
};
// InputRichText: [custom-emoji object, ' rest of the label']
function tg(key, rest) {
  const [id, fallback] = PREMIUM[key];
  return [
    { type: 'custom_emoji', custom_emoji_id: id, alternative_text: fallback },
    rest,
  ];
}

function cell(text, align, isHeader) {
  const c = { text, align, valign: 'middle' };
  if (isHeader) c.is_header = true;
  return c;
}

function para(text) {
  return { type: 'paragraph', text };
}

// Rich /start menu. Pure function (no network) so tests can check the
// block structure. Returns an InputRichMessage for sendRichMessage /
// editMessageText.
function buildRichStartMessage(miniAppUrl, isAdmin, balanceInfo) {
  const url = resolveMiniAppUrl({ TELEGRAM_MINI_APP_URL: miniAppUrl || '' });
  const blocks = [
    { type: 'heading', size: 1, text: tg('title', ' منوی اصلی کازینو') },
    { type: 'divider' },
    para('به کازینو خوش آمدی!\nبازی با پول واقعی است و موجودی با GRAM حساب می‌شود.'),
    {
      type: 'table',
      is_bordered: true,
      is_compact: true,
      cells: [
        [cell(tg('balance', ' موجودی تو'), 'right', true), cell(formatBalance(balanceInfo), 'left')],
        [cell('نوع بازی', 'right', true), cell('پول واقعی', 'left')],
      ],
    },
    ...(url ? [{
      type: 'buttons',
      align: 'center',
      buttons: [
        { text: tg('entry', ' ورود به میزها'), web_app: { url }, style: 'success' },
      ],
    }] : []),
    {
      type: 'buttons',
      align: 'center',
      buttons: [
        { text: tg('wheel', ' چرخ شانس روزانه'), callback_data: 'menu:wheel', style: 'primary' },
        { text: tg('history', ' تاریخچه بازی‌ها'), callback_data: 'menu:history', style: 'primary' },
      ],
    },
    {
      type: 'buttons',
      align: 'center',
      buttons: [
        { text: tg('topup', ' افزایش موجودی'), callback_data: 'menu:topup', style: 'primary' },
      ],
    },
    {
      type: 'details',
      summary: tg('rules', ' قوانین و راهنما'),
      blocks: [
        para('موجودی کاربر جدید صفر است.\nبرای بازی اول واریز کن.\nبرداشت با تأیید دستی انجام می‌شود.'),
        para(tg('poker', ' پوکر هولدم\nبا مبلغ ورود دلخواه سر میز بنشین.\nبهترین دست پنج‌کارتی پات را می‌برد.')),
        para(tg('hokm', ' حکم\nچهار نفره و تیمی است.\nتیمی که زودتر دست‌های لازم را بگیرد، برنده است.')),
        para(tg('nardi', ' تخته‌نرد\nمهره‌ها را زودتر از حریف جمع کن.\nمکعب دوبل شرط را بیشتر می‌کند.')),
        para(tg('crash', ' کرش\nقبل از سقوط ضریب برداشت کن.\nاگر دیر برداشت کنی، شرط می‌سوزد.')),
        para(tg('penalty', ' پنالتی\nپنج ضربه به حریف بزن.\nگل بیشتر، برد مسابقه است.')),
        para(tg('race', ' مسابقهٔ ماشین\nزودتر از حریف به خط پایان برس.')),
        para(tg('wheel', ' گردونه\nروزی یک بار بچرخان.\nشانس برد و جایزه داخل بازی نوشته شده است.')),
        para(tg('trade', ' ترید\nجهت حرکت قیمت را درست حدس بزن.\nنتیجه در پایان زمان معامله مشخص می‌شود.')),
      ],
    },
  ];
  return { is_rtl: true, skip_entity_detection: true, blocks };
}

const SUBMENUS = {
  wheel: {
    title: tg('wheel', ' چرخ شانس روزانه'),
    body: 'چرخ شانس روزی یک بار داخل مینی‌اپ می‌چرخد و جایزه همان‌جا به موجودی اضافه می‌شود.',
  },
  history: {
    title: tg('history', ' تاریخچه بازی‌ها'),
    body: 'نتیجه همه بازی‌ها و تغییر موجودی داخل مینی‌اپ، در بخش تاریخچه، دیده می‌شود.',
  },
  topup: {
    title: tg('topup', ' افزایش موجودی'),
    body: 'افزایش موجودی داخل مینی‌اپ، در بخش کیف پول، انجام می‌شود؛ از همین‌جا وارد شو.',
  },
};

// Rich submenu shown by editing the same message in place when a
// callback button is tapped. Pure function; returns null for views
// that are not submenus ('home' is handled by buildRichStartMessage).
function buildRichSubmenu(view, miniAppUrl) {
  const sub = SUBMENUS[view];
  if (!sub) return null;
  const url = resolveMiniAppUrl({ TELEGRAM_MINI_APP_URL: miniAppUrl || '' });
  return {
    is_rtl: true,
    skip_entity_detection: true,
    blocks: [
      { type: 'heading', size: 1, text: sub.title },
      { type: 'divider' },
      para(sub.body),
      ...(url ? [{
        type: 'buttons',
        align: 'center',
        buttons: [
          { text: tg('entry', ' باز کردن کازینو'), web_app: { url }, style: 'success' },
        ],
      }] : []),
      {
        type: 'buttons',
        align: 'center',
        buttons: [
          { text: 'بازگشت به منوی اصلی', callback_data: 'menu:home', style: 'primary' },
        ],
      },
    ],
  };
}

async function callApi(token, method, body, timeoutMs = 40000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) throw new Error(`Telegram ${method} failed: ${data.description || res.status}`);
    return data.result;
  } finally {
    clearTimeout(timer);
  }
}

// Send the rich menu; on any rejection fall back to the plain welcome
// so /start always answers. Returns 'rich' or 'plain' for logging/tests.
async function sendStartMenu(token, chatId, miniAppUrl, isAdmin, tgId, deps = {}) {
  const balanceInfo = await (deps.fetchBalance || fetchMenuBalance)(tgId);
  try {
    await callApi(token, 'sendRichMessage', {
      chat_id: chatId,
      rich_message: buildRichStartMessage(miniAppUrl, isAdmin, balanceInfo),
    });
    return 'rich';
  } catch (err) {
    console.error(`[bot] rich menu rejected (${err.message}); sending plain welcome`);
    const { text, reply_markup } = buildStartMessage(miniAppUrl, isAdmin, balanceInfo);
    await callApi(token, 'sendMessage', { chat_id: chatId, text, reply_markup });
    return 'plain';
  }
}

// Handle a menu callback tap: answer it, then edit the same message
// into the submenu (or back home). Editing keeps one menu message in
// the chat instead of stacking new ones.
async function handleMenuCallback(token, callbackQuery, miniAppUrl, deps = {}) {
  const data = String((callbackQuery && callbackQuery.data) || '');
  if (!data.startsWith('menu:')) return false;
  const view = data.slice('menu:'.length);
  const msg = callbackQuery.message;
  await callApi(token, 'answerCallbackQuery', { callback_query_id: callbackQuery.id }).catch(() => {});
  if (!msg || !msg.chat) return true;
  const isAdmin = callbackQuery.from && isAdminId(callbackQuery.from.id);
  const rich = view === 'home'
    ? buildRichStartMessage(miniAppUrl, isAdmin,
        await (deps.fetchBalance || fetchMenuBalance)(callbackQuery.from && callbackQuery.from.id))
    : buildRichSubmenu(view, miniAppUrl);
  if (!rich) return true;
  try {
    await callApi(token, 'editMessageText', {
      chat_id: msg.chat.id,
      message_id: msg.message_id,
      rich_message: rich,
    });
  } catch (err) {
    // 'message is not modified' and friends must never break the bot.
    console.error(`[bot] menu edit failed (${err.message})`);
  }
  return true;
}

// Long-polling loop. Never throws: network errors are logged and retried
// with a backoff, so a Telegram outage can never take the casino down.
async function runBotLoop(token, miniAppUrl) {
  let offset = 0;
  let backoffMs = 1000;
  for (;;) {
    try {
      const updates = await callApi(token, 'getUpdates', { offset, timeout: 30, allowed_updates: ['message', 'callback_query'] }, 35000);
      backoffMs = 1000;
      for (const update of updates || []) {
        offset = Math.max(offset, update.update_id + 1);
        if (update.callback_query) {
          await handleMenuCallback(token, update.callback_query, miniAppUrl);
          continue;
        }
        const msg = update.message;
        if (!msg || typeof msg.text !== 'string') continue;
        if (!msg.text.trim().startsWith('/start')) continue;
        const isAdmin = msg.from && isAdminId(msg.from.id);
        const kind = await sendStartMenu(token, msg.chat.id, miniAppUrl, isAdmin, msg.from && msg.from.id);
        console.log(`[bot] welcomed chat ${msg.chat.id} (${kind} menu)${isAdmin ? ' (admin)' : ''}`);
      }
    } catch (err) {
      console.error(`[bot] poll error (${err.message}); retrying in ${backoffMs}ms`);
      await new Promise((r) => setTimeout(r, backoffMs));
      backoffMs = Math.min(backoffMs * 2, 30000);
    }
  }
}

// Start the bot in the background (fire-and-forget). If there is no bot
// token configured, the bot simply does not start — the casino works
// exactly as before (except Telegram login, which needs the token).
function startBot() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    console.log('[bot] TELEGRAM_BOT_TOKEN not set — /start welcome disabled');
    return;
  }
  const miniAppUrl = resolveMiniAppUrl();
  if (!miniAppUrl) console.error('[bot] TELEGRAM_MINI_APP_URL/CASINO_PUBLIC_BASE_URL missing or invalid — menu shown without web_app button');
  console.log(`[bot] starting /start rich menu (mini app: ${miniAppUrl})`);
  runBotLoop(token, miniAppUrl).catch((err) => {
    console.error('[bot] loop crashed (will not restart automatically):', err.message);
  });
}

module.exports = {
  buildStartMessage,
  buildRichStartMessage,
  buildRichSubmenu,
  sendStartMenu,
  handleMenuCallback,
  startBot,
  isAdminId,
  adminIds,
  callApi,
  DEFAULT_MINI_APP_URL,
  resolveMiniAppUrl,
  fetchMenuBalance,
  formatBalance,
  PREMIUM,
};
