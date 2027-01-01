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
// Balance honesty: this bot has no access to the ledger/store, so the
// menu table shows the starting balance every player begins with, never
// a made-up personal balance. Personal balance lives inside the Mini App.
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

// Pure function (no network) so tests can check the message text.
// Plain fallback welcome, used only if the rich message is rejected.
function buildStartMessage(miniAppUrl, isAdmin) {
  const url = resolveMiniAppUrl({ TELEGRAM_MINI_APP_URL: miniAppUrl || '' });
  const text =
    '👋 به کازینو خوش اومدی!\n\n' +
    'اینجا می‌تونی حکم، کرش، تخته نرد و پوکر آنلاین هولدم بازی کنی؛ ' +
    'با بازیکن‌های واقعی، با دلار بازی — بدون پول واقعی.\n\n' +
    'هر بازیکن با ۲٫۰۰ $ شروع می‌کند.\n\n' +
    '👇 برای ورود به کازینو، دکمه‌ی زیر رو بزن:' +
    (isAdmin
      ? '\n\n🛠 شما ادمین هستید؛ پنل مدیریت (افزودن/کم‌کردن دلار، بن و رفع بن، مشاهده کاربر) داخل مینی‌اپ، در بخش پروفایل، در دسترس است.'
      : '');
  const reply_markup = url
    ? { inline_keyboard: [[{ text: '🎰 ورود به کازینو', web_app: { url } }]] }
    : { inline_keyboard: [] };
  return { text, reply_markup };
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
function buildRichStartMessage(miniAppUrl, isAdmin) {
  const url = resolveMiniAppUrl({ TELEGRAM_MINI_APP_URL: miniAppUrl || '' });
  const blocks = [
    { type: 'heading', size: 1, text: 'منوی اصلی کازینو' },
    { type: 'divider' },
    para('به کازینو خوش آمدی! موجودی و دکمه‌های ورود اینجاست، همه داخل همین یک پیام.'),
    {
      type: 'table',
      is_bordered: true,
      is_compact: true,
      cells: [
        [cell('موجودی شروع هر بازیکن', 'right', true), cell('$2.00', 'left')],
        [cell('نوع بازی', 'right', true), cell('دلار بازی، بدون پول واقعی', 'left')],
      ],
    },
    ...(url ? [{
      type: 'buttons',
      align: 'center',
      buttons: [
        { text: 'ورود به میزها', web_app: { url }, style: 'success' },
      ],
    }] : []),
    {
      type: 'buttons',
      align: 'center',
      buttons: [
        { text: 'چرخ شانس روزانه', callback_data: 'menu:wheel', style: 'primary' },
        { text: 'تاریخچه بازی‌ها', callback_data: 'menu:history', style: 'primary' },
      ],
    },
    {
      type: 'buttons',
      align: 'center',
      buttons: [
        { text: 'افزایش موجودی', callback_data: 'menu:topup', style: 'primary' },
      ],
    },
    {
      type: 'details',
      summary: 'قوانین و راهنمای بازی',
      blocks: [
        para('حکم، کرش، تخته نرد و پوکر آنلاین هولدم؛ با بازیکن‌های واقعی و دلار بازی.'),
        para('هر بازیکن با ۲٫۰۰ $ شروع می‌کند. موجودی شخصی و نتیجه هر بازی داخل مینی‌اپ دیده می‌شود.'),
        para('چرخ شانس روزی یک بار است و جایزه‌اش داخل مینی‌اپ مشخص می‌شود.'),
      ],
    },
    {
      type: 'details',
      summary: 'برندگان امروز',
      blocks: [
        para('برنده‌ای برای نمایش در منو ثبت نشده است؛ نتیجه‌ها داخل مینی‌اپ در تاریخچه دیده می‌شود.'),
      ],
    },
  ];
  if (isAdmin) {
    blocks.push(para('شما ادمین هستید؛ پنل مدیریت داخل مینی‌اپ، در بخش پروفایل، در دسترس است.'));
  }
  blocks.push({ type: 'footer', text: 'با زدن دکمه‌ها همین پیام به‌روز می‌شود؛ پیام تازه‌ای نمی‌آید.' });
  return { is_rtl: true, skip_entity_detection: true, blocks };
}

const SUBMENUS = {
  wheel: {
    title: 'چرخ شانس روزانه',
    body: 'چرخ شانس روزی یک بار داخل مینی‌اپ می‌چرخد و جایزه همان‌جا به موجودی اضافه می‌شود.',
  },
  history: {
    title: 'تاریخچه بازی‌ها',
    body: 'نتیجه همه بازی‌ها و تغییر موجودی داخل مینی‌اپ، در بخش تاریخچه، دیده می‌شود.',
  },
  topup: {
    title: 'افزایش موجودی',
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
          { text: 'باز کردن کازینو', web_app: { url }, style: 'success' },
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
async function sendStartMenu(token, chatId, miniAppUrl, isAdmin) {
  try {
    await callApi(token, 'sendRichMessage', {
      chat_id: chatId,
      rich_message: buildRichStartMessage(miniAppUrl, isAdmin),
    });
    return 'rich';
  } catch (err) {
    console.error(`[bot] rich menu rejected (${err.message}); sending plain welcome`);
    const { text, reply_markup } = buildStartMessage(miniAppUrl, isAdmin);
    await callApi(token, 'sendMessage', { chat_id: chatId, text, reply_markup });
    return 'plain';
  }
}

// Handle a menu callback tap: answer it, then edit the same message
// into the submenu (or back home). Editing keeps one menu message in
// the chat instead of stacking new ones.
async function handleMenuCallback(token, callbackQuery, miniAppUrl) {
  const data = String((callbackQuery && callbackQuery.data) || '');
  if (!data.startsWith('menu:')) return false;
  const view = data.slice('menu:'.length);
  const msg = callbackQuery.message;
  await callApi(token, 'answerCallbackQuery', { callback_query_id: callbackQuery.id }).catch(() => {});
  if (!msg || !msg.chat) return true;
  const isAdmin = callbackQuery.from && isAdminId(callbackQuery.from.id);
  const rich = view === 'home'
    ? buildRichStartMessage(miniAppUrl, isAdmin)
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
        const kind = await sendStartMenu(token, msg.chat.id, miniAppUrl, isAdmin);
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
};
