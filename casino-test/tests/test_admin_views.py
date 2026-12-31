# -*- coding: utf-8 -*-
"""Admin /queue /approved /history: display only, never moves money."""
from payment_bot.service import NOT_ADMIN_TOAST, PaymentBotService
from unified.core import NANO, UnifiedLedger

NOW = 1_800_000_000
ADMIN, USER = 704758220, 222
WALLET = "TEST_WALLET_" + "A1b2C3d4" * 4 + "WXYZ"
BIG = 1000 * NANO


class TG:
    def __init__(self):
        self.sent, self.edited, self.toasts = [], [], []

    def send_message(self, chat, text, buttons=None):
        self.sent.append((chat, text, buttons))
        return len(self.sent)

    def edit_message_text(self, chat, mid, text, buttons=None):
        self.edited.append((mid, text, buttons))
        return mid

    def answer_callback_query(self, cid, text=None):
        self.toasts.append(text)


def make(price={"usd": 1.6, "stale": False}):
    led = UnifiedLedger(clock=lambda: NOW, hot_wallet_balance_nano=10 * BIG,
                        caps={"per_tx_cap": BIG, "user_daily_cap": BIG,
                              "global_daily_cap": BIG})
    led.bind_wallet(USER, WALLET, now=NOW)
    i = led.create_deposit_intent(USER, 500 * NANO, "d", now=NOW)
    view = {"tx_hash": "a" * 64, "amount_nano": 500 * NANO, "final": True,
            "from_wallet": WALLET, "to_wallet": i["destination"]}
    led.mark_submitted(USER, i["correlation_id"], now=NOW)
    led.observe_deposit(i["correlation_id"], view, dict(view), now=NOW)
    tg = TG()
    s = PaymentBotService(led, tg, admin_id=ADMIN, env={}, clock=lambda: NOW,
                          price_get=lambda: price)
    return led, tg, s


def wd(led, n, amount=NANO // 20, at=NOW):
    return led.request_withdrawal(USER, amount, WALLET, f"w{n}",
                                  now=at)["withdrawal_id"]


def run(s, text, user=ADMIN):
    s.tg_before = len(s.transport.sent)
    s.handle_command(text, user, user, now=NOW)
    return [t for c, t, _ in s.transport.sent[s.tg_before:] if c == user]


def money(led):
    return [
        [tuple(r) for r in led.conn.execute(f"SELECT * FROM {t}")]
        for t in ("balances", "withdrawals", "ledger_entries")]


def test_queue_content_order_and_large_warning():
    led, tg, s = make()
    old = wd(led, 1, 6 * NANO, NOW - 100)
    new = wd(led, 2, at=NOW - 50)
    before = money(led)
    head, first, second = run(s, "/queue")[:3]
    assert "در انتظار تأیید مدیر: 2" in head
    assert old in first and "🚨" in first and "≈ $9.60" in first
    assert new in second and "🚨" not in second and "≈ $0.08" in second
    assert "TEST_W…WXYZ" in first and WALLET not in first
    buttons = [b for c, t, b in tg.sent if b and old in t][-1]
    assert [x["callback_data"] for x in buttons[0]] == [
        f"rv:approve:{old}", f"rv:reject:{old}"]
    assert money(led) == before


def test_status_labels_and_approved_is_separate():
    led, tg, s = make()
    ids = [wd(led, n) for n in range(7)]
    pending, approved, manual, mock, done, rejected, expired = ids
    for w in ids[1:5] + [expired]:
        led.approve_withdrawal(w, ADMIN, now=NOW)
    led.begin_manual_withdrawal(manual, ADMIN, now=NOW)
    from unified.core import MockSigner
    led.sign_withdrawal(mock, MockSigner(), now=NOW)
    led.sign_withdrawal(done, MockSigner(), now=NOW)
    led.settle_withdrawal(done, "confirmed", now=NOW)
    led.reject_withdrawal(rejected, ADMIN, now=NOW)
    led.begin_manual_withdrawal(expired, ADMIN, now=NOW)
    led.expire_manual_withdrawal(expired, now=NOW + 10 ** 6)
    before = money(led)

    a = run(s, "/approved")[0]
    assert approved in a and manual in a and mock in a
    for other in (pending, done, rejected, expired):
        assert other not in a
    h = run(s, "/history")[0]
    blocks = {w: next(b for b in h.split("\n\n") if w in b) for w in ids}
    for w, label in ((pending, "در انتظار تأیید"), (approved, "هنوز ارسال نشده"),
                     (manual, "منتظر ارسال تو"), (mock, "ارسال شد"),
                     (done, "قطعی شد"), (rejected, "رد شد"),
                     (expired, "منقضی شد")):
        assert label in blocks[w].splitlines()[0], (label, blocks[w])
    assert "Tonkeeper" in blocks[manual] and "Tonkeeper" not in blocks[approved]
    assert "manual:" not in h and "mock_sig" not in h
    assert money(led) == before


def test_history_paging_buttons_admin_only():
    led, tg, s = make()
    ids = [wd(led, n, NANO // 100, NOW - 100 + n) for n in range(19)]
    first = run(s, "/history")[0]
    nav = next(b for _c, t, b in tg.sent if t == first)
    assert "صفحهٔ 1 از 3" in first and ids[-1] in first and ids[0] not in first
    assert [b["callback_data"] for b in nav[0]] == ["pg:h:2"]
    before = money(led)

    def tap(data, user=ADMIN):
        return s.handle_callback({"id": "c", "data": data, "from": {"id": user},
                                  "message": {"chat": {"id": ADMIN},
                                              "message_id": 9}}, now=NOW)

    assert tap("pg:h:3")["moved"] is False
    mid, text, buttons = tg.edited[-1]
    assert mid == 9 and ids[0] in text and "صفحهٔ 3 از 3" in text
    assert [b["callback_data"] for b in buttons[0]] == ["pg:h:2"]
    n = len(tg.edited)
    assert tap("pg:h:2", USER)["toast"] == NOT_ADMIN_TOAST
    tap("pg:x:2"); tap("pg:h:abc")
    assert len(tg.edited) == n and money(led) == before
    assert max(len(t) for _c, t, _b in tg.sent) < 4096
    assert "فقط برای مدیر" in run(s, "/history", USER)[0]


def test_missing_price_and_empty_lists():
    led, tg, s = make(price=None)
    assert "خالی" in run(s, "/queue")[0]
    assert "موردی نیست" in run(s, "/approved")[0]
    wd(led, 1)
    assert "≈ $—" in run(s, "/history")[0]


def test_admin_dates_are_jalali_tehran():
    from payment_bot.admin_views import jalali_time, to_jalali
    assert to_jalali(2026, 3, 21) == (1405, 1, 1)
    assert to_jalali(2025, 3, 20) == (1403, 12, 30)      # leap Esfand
    assert to_jalali(2026, 12, 31) == (1405, 10, 10)
    # 2026-12-30 20:45 UTC is already Thursday 00:15 in Tehran
    assert jalali_time(1798663500) == "پنجشنبه ۱۰ دی ۱۴۰۵، ساعت ۰۰:۱۵"
    assert jalali_time(None) == "-"
    led, _tg, s = make()
    wd(led, 1)
    for command in ("/queue", "/history"):
        text = "\n".join(run(s, command))
        assert "زمان ثبت: جمعه ۲۵ دی ۱۴۰۵" in text and "2027-" not in text
