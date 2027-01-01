// Rich /start menu structure tests. Plain node, no network:
//   node casino-test/integration/rich-menu.test.js
const assert = require('assert');
const path = require('path');

const bot = require(path.join(__dirname, '..', 'casino', 'src', 'bot.js'));

const URL = 'https://example.com/casino';

// Main menu: rtl, heading first, balance table, green web_app entry,
// callback buttons for wheel/history/topup, collapsible details.
const rich = bot.buildRichStartMessage(URL, false);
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
assert.ok(allText.includes('0 GRAM'), 'starting balance is zero');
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

// Premium emoji: rich text must NOT contain raw tg-emoji tags (they
// show literally on the phone); standard emoji in text, premium IDs
// only as icon_custom_emoji_id strings on buttons.
assert.ok(!allText.includes('<tg-emoji'), 'no raw tg-emoji tags in rich payload');
for (const view of ['wheel', 'history', 'topup']) {
  assert.ok(!JSON.stringify(bot.buildRichSubmenu(view, URL)).includes('<tg-emoji'), `no raw tg-emoji in submenu ${view}`);
}
assert.ok(!JSON.stringify(plain).includes('<tg-emoji'), 'no raw tg-emoji in fallback');
for (const e of ['🎰','💰','📔','🃏','♠️','⚽️','🏎','🚀','🎲','📈']) assert.ok(allText.includes(e), `standard emoji ${e} in text`);
assert.strictEqual(enter.icon_custom_emoji_id, '5199800485883685380');
assert.strictEqual(buttons.find((b) => b.callback_data === 'menu:wheel').icon_custom_emoji_id, '5206334617199581879');
assert.strictEqual(buttons.find((b) => b.callback_data === 'menu:history').icon_custom_emoji_id, '5303265904446971491');
assert.strictEqual(buttons.find((b) => b.callback_data === 'menu:topup').icon_custom_emoji_id, '5364263511021104021');
for (const b of buttons) if (b.icon_custom_emoji_id !== undefined) assert.strictEqual(typeof b.icon_custom_emoji_id, 'string', 'icon id is string');
for (const [k, v] of Object.entries(bot.PREMIUM)) assert.ok(/^[0-9]+$/.test(v[0]) && v[1], `premium ${k} id+fallback`);

console.log('rich-menu.test.js: all assertions passed');
