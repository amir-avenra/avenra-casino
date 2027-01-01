// Rich /start menu structure tests. Plain node, no network:
//   node casino-test/integration/rich-menu.test.js
const assert = require('assert');
const path = require('path');

const bot = require(path.join(__dirname, '..', 'casino', 'src', 'bot.js'));

const URL = 'https://example.com/casino';

// Main menu: rtl, heading first, balance table, green web_app entry,
// callback buttons for wheel/history/topup, collapsible details.
const rich = bot.buildRichStartMessage(URL, false, { state: 'ok', gram: 0, usd: 0 });
assert.strictEqual(rich.is_rtl, true);
const types = rich.blocks.map((b) => b.type);
assert.deepStrictEqual(types.slice(0, 3), ['heading', 'divider', 'paragraph']);
assert.ok(types.includes('table'), 'balance table present');
assert.strictEqual(types.filter((t) => t === 'details').length, 1, 'only rules details');

const table = rich.blocks.find((b) => b.type === 'table');
for (const row of table.cells) {
  for (const c of row) {
    assert.ok(c.align && c.valign, 'every table cell has align+valign');
  }
}

const buttons = rich.blocks.filter((b) => b.type === 'buttons').flatMap((b) => b.buttons);
const enter = buttons.find((b) => b.web_app);
assert.ok(enter, 'web_app entry button present');
assert.strictEqual(enter.web_app.url, URL);
assert.strictEqual(enter.style, 'success', 'entry button is green');
for (const view of ['wheel', 'history', 'topup']) {
  const b = buttons.find((x) => x.callback_data === `menu:${view}`);
  assert.ok(b, `callback button menu:${view} present`);
  assert.ok(Buffer.byteLength(b.callback_data) <= 64, 'callback_data within 64 bytes');
}
for (const b of buttons) {
  const actions = ['url', 'callback_data', 'web_app', 'login_url', 'copy_text', 'disabled']
    .filter((k) => b[k] !== undefined);
  assert.strictEqual(actions.length, 1, `button "${b.text}" has exactly one action`);
  if (b.style === 'link') assert.ok(b.callback_data, 'link style only on callback buttons');
}

// No invented personal balance or winners.
const allText = JSON.stringify(rich);
assert.ok(allText.includes('0.00 GRAM'), 'new user balance is zero');
assert.ok(allText.includes('پول واقعی'), 'real money stated');
assert.ok(!allText.includes('برندگان'), 'no winners section');
assert.ok(!allText.includes('$2.00'), 'no invented starting dollars');
for (const g of ['پوکر','حکم','تخته‌نرد','کرش','پنالتی','مسابقهٔ ماشین','گردونه','ترید']) assert.ok(allText.includes(g), `rules cover ${g}`);

// Admin note only for admins.
assert.ok(!JSON.stringify(bot.buildRichStartMessage(URL, true)).includes('ادمین هستید'), 'no admin filler');

// Submenus: each view renders, has green entry + back-home callback;
// unknown view returns null.
for (const view of ['wheel', 'history', 'topup']) {
  const sub = bot.buildRichSubmenu(view, URL);
  assert.ok(sub && sub.is_rtl, `submenu ${view} renders rtl`);
  const bs = sub.blocks.filter((b) => b.type === 'buttons').flatMap((b) => b.buttons);
  assert.ok(bs.some((b) => b.web_app && b.style === 'success'), `submenu ${view} entry button`);
  assert.ok(bs.some((b) => b.callback_data === 'menu:home'), `submenu ${view} back button`);
}
assert.strictEqual(bot.buildRichSubmenu('nope', URL), null);

// Plain fallback unchanged.
const plain = bot.buildStartMessage(URL, false);
assert.ok(plain.text.includes('خوش اومدی'));
assert.strictEqual(plain.reply_markup.inline_keyboard[0][0].web_app.url, URL);

// Premium emoji (Daniel's IDs, Team Core 1633): blocks form is a
// RichTextCustomEmoji object in the text array. No raw tg-emoji tags
// (literal on the phone) and no icon_custom_emoji_id on rich buttons
// (that field is inline-keyboard only; rich buttons carry the custom
// emoji inside their text).
assert.ok(!allText.includes('<tg-emoji'), 'no raw tg-emoji tags in rich payload');
assert.ok(!allText.includes('icon_custom_emoji_id'), 'no icon field on rich buttons');
for (const view of ['wheel', 'history', 'topup']) {
  const sub = JSON.stringify(bot.buildRichSubmenu(view, URL));
  assert.ok(!sub.includes('<tg-emoji') && !sub.includes('icon_custom_emoji_id'), `submenu ${view} clean`);
  assert.ok(sub.includes('"type":"custom_emoji"'), `submenu ${view} premium title`);
}
assert.ok(!JSON.stringify(plain).includes('<tg-emoji'), 'no raw tg-emoji in fallback');
// Every premium id used in the menu is a string custom_emoji object
// with its exact standard-emoji alternative_text.
const used = [...allText.matchAll(/"type":"custom_emoji","custom_emoji_id":"([0-9]+)","alternative_text":"([^"]+)"/g)];
assert.ok(used.length >= 14, `premium objects in menu: ${used.length}`);
const byId = Object.fromEntries(Object.values(bot.PREMIUM).map(([id, fb]) => [id, fb]));
for (const [, id, alt] of used) assert.strictEqual(byId[id], alt, `alternative_text exact for ${id}`);
for (const id of ['5438480588845652367','5199594121295047860','5199800485883685380','5206334617199581879','5303265904446971491','5364263511021104021','5321270428826606374','5199516987977378988','5375099241062506431','5199634219109723816','5368603575473708147','5303391304607115756','5375543125932550466','5305732671668790148']) {
  assert.ok(allText.includes(id), `premium id ${id} in menu`);
}
// Gift id is recorded for a future bonus section, not invented here.
assert.deepStrictEqual(bot.PREMIUM.gift, ['5215440433198413312', '🎁']);
assert.strictEqual(Object.keys(bot.PREMIUM).length, 15, 'all 15 Daniel ids recorded');
for (const [k, v] of Object.entries(bot.PREMIUM)) assert.ok(/^[0-9]+$/.test(v[0]) && v[1], `premium ${k} id+fallback`);

console.log('rich-menu.test.js: all assertions passed');

// Ledger balance wiring: existing user, new user, ledger down.
(async () => {
  const env = { CASINO_LEDGER_TEST: '1', CASINO_LEDGER_TEST_URL: 'http://127.0.0.1:8791' };
  const mock = (bal, price) => async (url) => ({
    ok: true,
    json: async () => (url.includes('/price') ? price : bal),
  });
  // Existing user: 2.42 GRAM total (available + held), USD equivalent.
  let info = await bot.fetchMenuBalance(704758220,
    mock({ balances_nano: { available: 2420000000, held_for_game: 0, held_for_withdrawal: 0 } }, { usd: 0.69 }), env);
  assert.strictEqual(info.state, 'ok');
  assert.strictEqual(bot.formatBalance(info), '2.42 GRAM ≈ $1.67');
  assert.ok(JSON.stringify(bot.buildRichStartMessage(URL, false, info)).includes('2.42 GRAM'));
  // New user: ledger creates zero balance.
  info = await bot.fetchMenuBalance(999,
    mock({ balances_nano: { available: 0, held_for_game: 0, held_for_withdrawal: 0 } }, { usd: 0.69 }), env);
  assert.strictEqual(bot.formatBalance(info), '0.00 GRAM ≈ $0.00');
  // Ledger unreachable: honest unavailable, never fake zero.
  info = await bot.fetchMenuBalance(704758220, async () => { throw new Error('down'); }, env);
  assert.strictEqual(info.state, 'unavailable');
  assert.strictEqual(bot.formatBalance(info), 'موجودی در دسترس نیست');
  assert.ok(JSON.stringify(bot.buildRichStartMessage(URL, false, info)).includes('موجودی در دسترس نیست'));
  // Price down: GRAM still shows without USD.
  info = await bot.fetchMenuBalance(1, async (url) => {
    if (url.includes('/price')) throw new Error('no price');
    return { ok: true, json: async () => ({ balances_nano: { available: 1000000000 } }) };
  }, env);
  assert.strictEqual(bot.formatBalance(info), '1.00 GRAM');
  console.log('rich-menu balance tests: passed');
})().catch((e) => { console.error(e); process.exit(1); });
