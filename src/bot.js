// Telegram bot for the casino (@Black_bet_bot): answers /start with a
// Persian welcome message that opens the Mini App. Runs on long polling
// (getUpdates) — no webhook needed. Same pattern as the exchange bot.
//
// Env: TELEGRAM_BOT_TOKEN (required), TELEGRAM_MINI_APP_URL (the mini-app
// address; update it in .env whenever the public address changes),
// TELEGRAM_ADMIN_IDS (comma-separated numeric Telegram ids, e.g. 704758220).
// The welcome recognises an admin by numeric id and tells them the admin
// panel is available inside the Mini App; other users get the normal
// welcome only. The bot never decides admin rights for the Mini App —
// the server re-verifies initData + admin id on every admin request.
const DEFAULT_MINI_APP_URL = 'https://example.invalid/casino';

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
function buildStartMessage(miniAppUrl, isAdmin) {
  const url = (miniAppUrl || DEFAULT_MINI_APP_URL).trim();
  const text =
    '👋 به کازینو خوش اومدی!\n\n' +
    'اینجا می‌تونی حکم، کرش، تخته نرد و پوکر آنلاین هولدم بازی کنی؛ ' +
    'با بازیکن‌های واقعی، با دلار بازی — بدون پول واقعی.\n\n' +
    'هر بازیکن با ۲٫۰۰ $ شروع می‌کند.\n\n' +
    '👇 برای ورود به کازینو، دکمه‌ی زیر رو بزن:' +
    (isAdmin
      ? '\n\n🛠 شما ادمین هستید؛ پنل مدیریت (افزودن/کم‌کردن دلار، بن و رفع بن، مشاهده کاربر) داخل مینی‌اپ، در بخش پروفایل، در دسترس است.'
      : '');
  const reply_markup = {
    inline_keyboard: [
      [{ text: '🎰 ورود به کازینو', web_app: { url } }],
    ],
  };
  return { text, reply_markup };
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

// Long-polling loop. Never throws: network errors are logged and retried
// with a backoff, so a Telegram outage can never take the casino down.
async function runBotLoop(token, miniAppUrl) {
  let offset = 0;
  let backoffMs = 1000;
  for (;;) {
    try {
      const updates = await callApi(token, 'getUpdates', { offset, timeout: 30, allowed_updates: ['message'] }, 35000);
      backoffMs = 1000;
      for (const update of updates || []) {
        offset = Math.max(offset, update.update_id + 1);
        const msg = update.message;
        if (!msg || typeof msg.text !== 'string') continue;
        if (!msg.text.trim().startsWith('/start')) continue;
        const isAdmin = msg.from && isAdminId(msg.from.id);
        const { text, reply_markup } = buildStartMessage(miniAppUrl, isAdmin);
        await callApi(token, 'sendMessage', {
          chat_id: msg.chat.id,
          text,
          reply_markup,
        });
        console.log(`[bot] welcomed chat ${msg.chat.id}${isAdmin ? ' (admin)' : ''}`);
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
  const miniAppUrl = process.env.TELEGRAM_MINI_APP_URL || DEFAULT_MINI_APP_URL;
  console.log(`[bot] starting /start welcome (mini app: ${miniAppUrl})`);
  runBotLoop(token, miniAppUrl).catch((err) => {
    console.error('[bot] loop crashed (will not restart automatically):', err.message);
  });
}

module.exports = { buildStartMessage, startBot, isAdminId, adminIds, callApi, DEFAULT_MINI_APP_URL };
