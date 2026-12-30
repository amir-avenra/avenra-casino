# -*- coding: utf-8 -*-
"""سرویس ربات پرداخت جدا (@Botsaz_yeah_bot) — فقط تست، بدون پول واقعی.

سیم‌کشی ۲۰۲۶-۱۲-۳۰ شب بعد از اینکه امیر روی سرور .env.test را کامل کرد
(ولت تست، نام ربات پرداخت، توکن روی سرور، آدرس موقت تونل) و دستور
آپدیت را زد. این سرویس:

- فقط پشت فلگ تست روشن می‌شود: PAYMENT_BOT_TEST=1 و توکن فقط از
  PAYMENT_BOT_TOKEN محیط خوانده می‌شود؛ بدون فلگ یا توکن fail-closed
  است و هیچ تماسی با تلگرام نمی‌گیرد. توکن هرگز لاگ/چاپ نمی‌شود.
- polling است (getUpdates)، نه webhook؛ پس به آدرس عمومی/تونل برای
  دریافت آپدیت نیاز ندارد و ری‌استارتش لینک تونل را عوض نمی‌کند.
- فرمان‌های مدیر (فقط PAYMENT_ADMIN_ID، پیش‌فرض شناسهٔ امیر):
  /start /status /queue /manifest /deposit <مبلغ> /withdraw <مبلغ>
  کاربر غیرمدیر فقط متن راهنمای تستی می‌گیرد؛ هیچ فرمان پولی ندارد.
- تأیید برداشت دومرحله‌ای با همان AdminApprovalQueue موجود: دکمهٔ
  اول فقط بازبینی است (کاربر/مبلغ/مقصد/شناسه دیده می‌شود) و دکمهٔ
  دوم با nonce یک‌بارمصرف وابسته به نسخهٔ وضعیت اجرا می‌کند. دکمهٔ
  کهنه/تکراری/جعلی یا غیرمدیر هیچ پولی جابه‌جا نمی‌کند.
- /deposit فقط intent واریز تستی می‌سازد و لینک مانیفست TON Connect
  روی آدرس موقت تونل + payload تراکنش را نشان می‌دهد؛ هیچ تراکنش
  واقعی GRAM ساخته/امضا/ارسال نمی‌شود و موجودی شارژ نمی‌شود مگر با
  مشاهدهٔ واچرها (که در تست mock است).
- بعد از تأیید برداشت، تسویه فقط mock است (MockSigner) و فقط وقتی
  PAYMENT_MOCK_SETTLE خاموش نشده باشد؛ برچسب «تستی» روی همهٔ متن‌هاست.

اجرا روی سرور (توکن از .env.test؛ تونل دست نمی‌خورد):
    bash start-payment-bot.sh
تست‌ها transport تلگرام را mock می‌کنند؛ توکن واقعی اینجا استفاده نمی‌شود.
"""
import json
import os
import time
import urllib.request
import uuid

from unified.core import NANO, LedgerError, MockSigner, UnifiedLedger, caps_from_env

from payment_completion.tonconnect import (build_manifest, connect_payload,
                                           deposit_tx_payload, manifest_url,
                                           public_base_url)
from payment_completion.withdrawal_watcher import AdminApprovalQueue

from .flow import PaymentBotFlow
from .sender import BotApiTransport, BotTransientError
from .texts import ADMIN_APPROVAL_REQUEST, format_amount

DEFAULT_ADMIN_ID = 704758220  # Amir; override with PAYMENT_ADMIN_ID
STALE_TOAST = "این درخواست دیگر فعال نیست"
NOT_ADMIN_TOAST = "فقط مدیر می‌تواند این درخواست را تعیین تکلیف کند"
REVIEW_TOAST = "بازبینی شد؛ برای اجرا دکمهٔ تأیید نهایی را بزن"
DONE_TOAST = "انجام شد"

HELP_TEXT = (
    "🧪 ربات پرداخت تستی @Botsaz_yeah_bot\n"
    "اینجا وضعیت واریز و برداشت تستی را می‌بینی؛ پول واقعی در کار نیست.\n"
    "شروع بازی از ربات بازی و مینی‌اپ است."
)
ADMIN_HELP_TEXT = (
    "🧪 ربات پرداخت تستی — فرمان‌های مدیر:\n"
    "/status — وضعیت دفتر و توقف‌ها\n"
    "/queue — صف برداشت‌های در انتظار تأیید\n"
    "/manifest — بررسی لینک مانیفست TON Connect روی تونل موقت\n"
    "/deposit 0.1 — ساخت intent واریز تستی (بدون تراکنش واقعی)\n"
    "/withdraw 0.1 — درخواست برداشت تستی به ولت متصل خودت\n"
    "تأیید برداشت دومرحله‌ای است: اول بازبینی، بعد تأیید نهایی."
)


ERROR_TEXTS_FA = {
    "user_daily_cap": "سقف روزانهٔ تو پر شده است. موجودی اولیهٔ تستی جزو "
                      "این سقف حساب نمی‌شود؛ بعد از ۲۴ ساعت دوباره تلاش کن.",
    "global_daily_cap": "سقف روزانهٔ کل سیستم پر شده است؛ بعد از ۲۴ ساعت "
                        "دوباره تلاش کن.",
    "per_tx_cap": "مبلغ از سقف هر تراکنش بیشتر است؛ در تست شبکهٔ واقعی "
                  "حداکثر 100 GRAM مجاز است.",
    "below_minimum": "حداقل مبلغ واریز واقعی 0.01 GRAM است؛ مثلاً /deposit 0.05",
    "below_minimum_withdrawal": "حداقل مبلغ برداشت واقعی 0.01 GRAM است؛ مثلاً /withdraw 0.05",
    "insufficient_available": "موجودی GRAM کافی نیست.",
    "bad_amount": "مبلغ را درست بنویس، مثلاً /deposit 0.1",
    "wallet_not_connected": "ولت متصل برای حسابت ثبت نشده است؛ اول اتصال "
                            "ولت را در مینی‌اپ تست انجام بده.",
    "deposits_stopped": "واریز فعلاً متوقف است (کلید توقف روشن است).",
    "withdrawals_stopped": "برداشت فعلاً متوقف است (کلید توقف روشن است).",
    "insufficient_balance": "موجودی تست کافی نیست.",
}


def error_text_fa(exc):
    code = str(exc)
    return ERROR_TEXTS_FA.get(code, f"خطا: {code}")


def parse_amount_nano(text):
    """'0.1' / '1' / '0,5' -> nano صحیح. float هرگز وارد پول نمی‌شود."""
    raw = str(text).strip().replace(",", ".")
    if not raw or raw.count(".") > 1:
        raise LedgerError("bad_amount")
    whole, dot, frac = raw.partition(".")
    if not whole.isdigit() or (dot and not frac.isdigit()) or len(frac) > 9:
        raise LedgerError("bad_amount")
    amount = int(whole) * NANO + int((frac + "000000000")[:9] or 0)
    if amount <= 0:
        raise LedgerError("bad_amount")
    return amount


class TelegramApiClient(BotApiTransport):
    """BotApiTransport + getUpdates/answerCallbackQuery/getMe (polling)."""

    def call_result(self, method, params, timeout_s=None):
        request = urllib.request.Request(
            f"{self._base}/{method}",
            data=json.dumps(params).encode("utf-8"),
            headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(
                    request, timeout=timeout_s or self.timeout_s) as resp:
                body = json.loads(resp.read().decode("utf-8"))
        except Exception as exc:  # بدون نشت توکن در متن خطا
            raise BotTransientError(f"bot_api_{method}_failed",
                                    status_code=getattr(exc, "code", None)) from None
        if not body.get("ok"):
            raise BotTransientError(body.get("description", "bot_api_error"),
                                    status_code=body.get("error_code"),
                                    retry_after=(body.get("parameters") or {})
                                    .get("retry_after"))
        return body["result"]

    def get_me(self):
        return self.call_result("getMe", {})

    def get_webhook_info(self):
        return self.call_result("getWebhookInfo", {})

    def get_updates(self, offset=None, timeout=25):
        params = {"timeout": timeout,
                  "allowed_updates": ["message", "callback_query"]}
        if offset is not None:
            params["offset"] = offset
        # Long-poll: HTTP timeout must outlive the Telegram timeout,
        # otherwise every quiet poll dies at 15s as a fake failure.
        return self.call_result("getUpdates", params,
                                timeout_s=timeout + 10)

    def answer_callback_query(self, callback_id, text=None):
        params = {"callback_query_id": callback_id}
        if text:
            params["text"] = text
        return self.call_result("answerCallbackQuery", params)


class PaymentBotService:
    """ledger + transport + AdminApprovalQueue. transport در تست mock است
    و باید send_message/edit_message_text و (برای polling)
    get_updates/answer_callback_query داشته باشد."""

    def __init__(self, ledger, transport, admin_id=DEFAULT_ADMIN_ID,
                 env=None, clock=None, bot_db_path=":memory:",
                 queue_state_path=None, mock_settle=True):
        self.ledger = ledger
        self.transport = transport
        self.admin_id = int(admin_id)
        self.env = dict(os.environ if env is None else env)
        self.clock = clock or (lambda: int(time.time()))
        self.mock_settle = mock_settle
        self.flow = PaymentBotFlow(ledger, transport, admin_id=self.admin_id,
                                   bot_db_path=bot_db_path, clock=clock)
        # Approval buttons go through the two-step queue, not one-tap flow.
        self.flow.sender.approval_hook = self._review_message
        self.queue = AdminApprovalQueue(ledger, self.admin_id, clock=clock,
                                        state_path=queue_state_path)
        self._offset = None

    @property
    def real_deposit(self):
        return self.env.get("PAYMENT_REAL_DEPOSIT_TEST") == "1"

    @property
    def real_withdrawal(self):
        return self.env.get("PAYMENT_REAL_WITHDRAWAL_TEST") == "1"

    # ---------- helpers ----------
    def _send(self, chat_id, text, buttons=None):
        if buttons:
            return self.transport.send_message(chat_id, text, buttons=buttons)
        return self.transport.send_message(chat_id, text)

    def _toast(self, callback_id, text):
        answer = getattr(self.transport, "answer_callback_query", None)
        if answer is not None and callback_id:
            try:
                answer(callback_id, text)
            except Exception:
                pass  # toast failure must not undo a ledger decision

    def dispatch(self, now=None):
        return self.flow.dispatch(now=now)

    # ---------- step 1: review buttons on the admin approval message ----------
    def _review_message(self, payload):
        row = self.ledger.conn.execute(
            "SELECT * FROM withdrawals WHERE correlation_id=?",
            (payload["correlation_id"],)).fetchone()
        if row is None:
            return ADMIN_APPROVAL_REQUEST.format(
                amount=format_amount(payload["amount_nano"]),
                user_id=payload.get("user_id"), destination="?",
                withdrawal_id=payload.get("correlation_id")), None
        wd = dict(row)
        text = ADMIN_APPROVAL_REQUEST.format(
            amount=format_amount(payload["amount_nano"]),
            user_id=wd["user_id"], destination=wd["destination"],
            withdrawal_id=wd["withdrawal_id"]) + \
            "\nمرحلهٔ ۱ از ۲: بازبینی؛ هنوز پولی جابه‌جا نشده."
        buttons = [[
            {"text": "👁 بازبینی تأیید",
             "callback_data": f"rv:approve:{wd['withdrawal_id']}"},
            {"text": "👁 بازبینی رد",
             "callback_data": f"rv:reject:{wd['withdrawal_id']}"},
        ]]
        return text, buttons

    # ---------- updates ----------
    def handle_update(self, update, now=None):
        now = self.clock() if now is None else now
        if "callback_query" in update:
            return self.handle_callback(update["callback_query"], now=now)
        message = update.get("message") or {}
        text = (message.get("text") or "").strip()
        chat_id = (message.get("chat") or {}).get("id")
        user_id = (message.get("from") or {}).get("id")
        if chat_id is None or user_id is None or not text.startswith("/"):
            return None
        return self.handle_command(text, user_id, chat_id, now=now)

    def handle_command(self, text, user_id, chat_id, now=None):
        now = self.clock() if now is None else now
        parts = text.split()
        command = parts[0].split("@")[0].lower()
        is_admin = user_id == self.admin_id
        if command == "/start":
            self.flow.sender.handle_start(user_id)
            reply = ADMIN_HELP_TEXT if is_admin else HELP_TEXT
            self._send(chat_id, reply)
            return {"command": command, "admin": is_admin}
        if not is_admin:
            self._send(chat_id, HELP_TEXT)
            return {"command": command, "admin": False, "moved": False}
        try:
            if command in ("/help", "/status"):
                reply = self._status_text() if command == "/status" \
                    else ADMIN_HELP_TEXT
            elif command == "/queue":
                reply = self._queue_text()
            elif command == "/manifest":
                reply = self._manifest_text()
            elif command == "/deposit":
                reply = self._deposit_text(parts, now)
            elif command == "/withdraw":
                reply = self._withdraw_text(parts, now)
            else:
                reply = ADMIN_HELP_TEXT
        except LedgerError as exc:
            reply = f"🧪 انجام نشد: {error_text_fa(exc)}"
        self._send(chat_id, reply)
        self.dispatch(now=now)
        return {"command": command, "admin": True}

    def _status_text(self):
        stops = self.ledger.stops()
        on = [name for name, value in stops.items() if value]
        pending = len(self.queue.pending_queue())
        base = public_base_url(self.env)
        mode = ""
        if self.real_deposit:
            mode += "⚠️ تست شبکهٔ واقعی: واریز از 0.01 تا 100 GRAM.\n"
        if self.real_withdrawal:
            mode += ("⚠️ برداشت واقعی با امضای دستی خودت فعال است؛ "
                     "سید/کلید روی سرور نیست.\n")
        elif self.real_deposit:
            mode += "برداشت واقعی خاموش است.\n"
        return ("🧪 وضعیت ربات پرداخت تستی\n" + mode +
                f"ربات: {self.env.get('PAYMENT_BOT_USERNAME', '@Botsaz_yeah_bot')}\n"
                f"صف تأیید برداشت: {pending}\n"
                f"توقف‌های روشن: {', '.join(on) if on else 'هیچ‌کدام'}\n"
                f"آدرس عمومی (تونل موقت): {base or 'تنظیم نشده'}\n" +
                ("تسویهٔ برداشت فقط بعد از مشاهدهٔ تراکنش واقعی در هر "
                 "دو منبع شبکه انجام می‌شود."
                 if self.real_withdrawal else
                 "پول واقعی وصل نیست؛ تسویه فقط mock است."))

    def _queue_text(self):
        rows = self.queue.pending_queue()
        if not rows:
            return "🧪 صف تأیید برداشت خالی است."
        lines = ["🧪 برداشت‌های در انتظار تأیید مدیر:"]
        for row in rows:
            lines.append(
                f"- {format_amount(row['amount_nano'])} | کاربر {row['user_id']}"
                f" | مقصد {row['destination']} | شناسه {row['withdrawal_id']}")
        lines.append("تأیید از دکمه‌های پیام درخواست انجام می‌شود (دومرحله‌ای).")
        return "\n".join(lines)

    def _manifest_text(self):
        base = public_base_url(self.env)
        if not base:
            return ("🧪 آدرس عمومی تنظیم نشده است.\n"
                    "CASINO_PUBLIC_BASE_URL را در .env.test با آدرس فعلی "
                    "تونل پر کن و استک تست را ری‌استارت کن.")
        manifest = build_manifest(self.env)
        return ("🧪 مانیفست TON Connect روی تونل موقت آماده است:\n"
                f"{manifest_url(self.env)}\n"
                f"نام: {manifest['name']}\n"
                f"آدرس برنامه: {manifest['url']}\n"
                "اگر تونل عوض شد، CASINO_PUBLIC_BASE_URL و دکمهٔ منوی "
                "BotFather را با آدرس تازه یکی کن.")

    def _deposit_text(self, parts, now):
        if self.real_deposit:
            if len(parts) != 3:
                return ("⚠️ تست شبکهٔ واقعی — واریز از 0.01 تا 100 GRAM\n"
                        "قالب درست:\n/deposit 0.05 <آدرس-ولت-فرستنده>\n"
                        "آدرس فرستنده همان ولتی است که از آن پول را "
                        "می‌فرستی؛ سید/کلید خصوصی را هرگز نفرست.")
            amount = parse_amount_nano(parts[1])
            if not (NANO // 100 <= amount <= 100 * NANO):
                return ("⚠️ در این تست مبلغ واریز باید از 0.01 تا 100 GRAM "
                        "باشد؛ مبلغ دیگری نفرست.")
            from payment_completion.providers import (canonical_address,
                                                      validate_ton_address)
            sender = parts[2].strip()
            hot = (self.env.get("PAYMENT_HOT_WALLET") or "").strip()
            if validate_ton_address(sender) is None:
                return "⚠️ آدرس ولت فرستنده معتبر نیست؛ آدرس عمومی ولتت را دوباره چک کن."
            if hot and canonical_address(sender) == canonical_address(hot):
                return ("⚠️ ولت فرستنده با ولت دریافت یکی است. از یک ولت "
                        "دیگر مبلغ واریز را به ولت تست بفرست.")
            if self.ledger.stops().get("stop_deposits"):
                return "⛔ واریز متوقف است (کلید توقف روشن است)؛ هیچ پولی نفرست."
            intent = self.ledger.create_deposit_intent(
                self.admin_id, amount, "bot-real-dep-" + uuid.uuid4().hex,
                now=now, sender_wallet=sender)
            intent = self.ledger.mark_submitted(
                self.admin_id, intent["correlation_id"], now=now)
            amount_text = format_amount(amount).removesuffix(" GRAM")
            return ("⚠️ واریز واقعی شبکهٔ GRAM — دقیقاً همین‌ها را بفرست:\n"
                    f"مبلغ: {amount_text} GRAM بفرست؛ اگر کارمزد از مبلغ کم شد، همان مبلغ واقعی رسیده شارژ می‌شود.\n"
                    f"به آدرس:\n{intent['destination']}\n"
                    f"از ولت فرستنده:\n{sender}\n"
                    f"کامنت دقیق (کپی کن):\n{intent['correlation_id']}\n"
                    "مهلت: ۶۰ دقیقه. بدون کامنت یا از ولت اشتباه موجودی "
                    "شارژ نمی‌شود.\n"
                    "بعد از ارسال، واچرها دو منبع شبکه را چک می‌کنند؛ "
                    "فقط بعد از قطعی‌شدن و تطابق ولت/کامنت، پیام «واریز "
                    "قطعی شد» می‌آید و مبلغ واقعی رسیده "
                    "به موجودی تست اضافه می‌شود."
                    + ("" if self.real_withdrawal else
                       " برداشت واقعی در این مرحله خاموش است."))
        if len(parts) != 2:
            return "🧪 قالب درست: /deposit 0.1"
        amount = parse_amount_nano(parts[1])
        intent = self.ledger.create_deposit_intent(
            self.admin_id, amount, "bot-dep-" + uuid.uuid4().hex, now=now)
        payload = deposit_tx_payload(intent, valid_until=now + 600)
        connect = connect_payload("nonce-preview-only")
        return ("🧪 intent واریز تستی ساخته شد؛ هیچ تراکنش واقعی ارسال نشد.\n"
                f"مبلغ: {format_amount(amount)}\n"
                f"شناسهٔ واریز (comment): {intent['correlation_id']}\n"
                f"مقصد (ولت تست): {intent['destination']}\n"
                f"مانیفست: {manifest_url(self.env) if public_base_url(self.env) else 'تنظیم نشده'}\n"
                "payload اتصال و تراکنش آماده است "
                f"({len(connect['items'])} آیتم اتصال، "
                f"{len(payload['messages'])} پیام تراکنش)؛ "
                "شارژ موجودی فقط بعد از مشاهدهٔ واچر انجام می‌شود.")

    def _withdraw_text(self, parts, now):
        if self.real_withdrawal:
            if len(parts) != 2:
                return ("⚠️ برداشت واقعی GRAM — قالب درست:\n"
                        "/withdraw 0.05\n"
                        "مقصد فقط همان ولت متصل خودت است که با آن واریز "
                        "کرده‌ای؛ آدرس دیگری نمی‌شود داد.")
            amount = parse_amount_nano(parts[1])
            if not (NANO // 100 <= amount <= 100 * NANO):
                return ("⚠️ مبلغ برداشت واقعی باید از 0.01 تا 100 GRAM "
                        "باشد.")
            from payment_completion.providers import (canonical_address,
                                                      validate_ton_address)
            destination = self.ledger.bind_wallet_from_confirmed_deposit(
                self.admin_id, now=now)
            if not destination or validate_ton_address(destination) is None:
                return ("⚠️ ولت متصل واقعی برای حسابت ثبت نشده است. اول "
                        "یک واریز واقعی از ولت خودت انجام بده تا همان "
                        "ولت به‌عنوان مقصد برداشت ثبت شود.")
            hot = (self.env.get("PAYMENT_HOT_WALLET") or "").strip()
            if hot and canonical_address(destination) == \
                    canonical_address(hot):
                return "⚠️ مقصد برداشت با ولت کازینو یکی است؛ برداشت انجام نمی‌شود."
            if self.ledger.stops().get("stop_withdrawals"):
                return "⛔ برداشت متوقف است (کلید توقف روشن است)."
            wd = self.ledger.request_withdrawal(
                self.admin_id, amount, destination,
                "bot-real-wd-" + uuid.uuid4().hex, now=now)
            return ("⚠️ درخواست برداشت واقعی ثبت شد و مبلغ از موجودی‌ات "
                    "قفل شد.\n"
                    f"مبلغ: {format_amount(amount)}\n"
                    f"مقصد (ولت متصل خودت):\n{destination}\n"
                    f"شناسه: {wd['withdrawal_id']}\n"
                    "هنوز هیچ پولی ارسال نکن. اول پیام بازبینی را "
                    "دومرحله‌ای تأیید کن؛ بعد دستور ارسال دستی دقیق "
                    "می‌آید و فقط خودت از اپ ولت کازینو ارسال می‌کنی.")
        if self.real_deposit:
            return ("⛔ برداشت واقعی در این مرحله خاموش است؛ فقط واریز "
                    "از 0.01 تا 100 GRAM تست می‌شود. هیچ امضای واقعی انجام نمی‌شود.")
        if len(parts) != 2:
            return "🧪 قالب درست: /withdraw 0.1"
        amount = parse_amount_nano(parts[1])
        wallet = self.ledger.conn.execute(
            "SELECT wallet_address FROM users WHERE user_id=?",
            (self.admin_id,)).fetchone()
        destination = wallet[0] if wallet else None
        if not destination:
            return ("🧪 ولت متصل برای حساب مدیر ثبت نشده است؛ "
                    "اول اتصال ولت را در مینی‌اپ تست انجام بده.")
        wd = self.ledger.request_withdrawal(
            self.admin_id, amount, destination,
            "bot-wd-" + uuid.uuid4().hex, now=now)
        return ("🧪 درخواست برداشت تستی ثبت شد و مبلغ قفل ماند.\n"
                f"مبلغ: {format_amount(amount)}\n"
                f"شناسه: {wd['withdrawal_id']}\n"
                "پیام بازبینی مدیر با دکمه‌های دومرحله‌ای ارسال می‌شود.")

    def _manual_send_instructions(self, wd):
        amount_text = format_amount(wd["amount_nano"]).removesuffix(" GRAM")
        hot = (self.env.get("PAYMENT_HOT_WALLET") or "").strip() \
            or self.ledger.treasury
        return ("⚠️ تأیید نهایی شد — حالا فقط خودت ارسال کن:\n"
                f"از اپ ولت کازینو (ولت دریافت) دقیقاً {amount_text} GRAM "
                "بفرست.\n"
                f"از آدرس:\n{hot}\n"
                f"به آدرس (ولت متصل خودت):\n{wd['destination']}\n"
                f"کامنت دقیق (کپی کن):\n{wd['withdrawal_id']}\n"
                "مهلت ارسال: ۶۰ دقیقه. کارمزد شبکه جدا از مبلغ است؛ "
                "مبلغ ارسالی دقیقاً همین باشد، نه کمتر نه بیشتر.\n"
                "دوبار نفرست و بعد از مهلت هم نفرست؛ اگر نفرستی، مبلغ "
                "قفل‌شده خودکار به موجودی‌ات برمی‌گردد.\n"
                "سید/کلید را هیچ‌جا وارد نکن، فقط داخل اپ ولت خودت "
                "امضا کن. بعد از قطعی‌شدن، واچر هر دو منبع شبکه را "
                "چک می‌کند و پیام «برداشت انجام شد» می‌آید.")

    # ---------- callbacks: two-step approval ----------
    def handle_callback(self, callback, now=None):
        now = self.clock() if now is None else now
        callback_id = callback.get("id")
        data = str(callback.get("data") or "")
        from_id = (callback.get("from") or {}).get("id")
        message = callback.get("message") or {}
        chat_id = (message.get("chat") or {}).get("id")
        message_id = message.get("message_id")
        parts = data.split(":", 2)
        if len(parts) != 3 or parts[0] not in ("rv", "cf", "cx"):
            self._toast(callback_id, STALE_TOAST)
            return {"toast": STALE_TOAST, "moved": False}
        if from_id != self.admin_id:
            self._toast(callback_id, NOT_ADMIN_TOAST)
            return {"toast": NOT_ADMIN_TOAST, "moved": False}
        kind, action, ref = parts
        try:
            if kind == "rv":
                return self._review_step(action, ref, chat_id, callback_id, now)
            if kind == "cx":
                # Cancel step 2: burn the nonce so the confirm button dies.
                try:
                    self.queue._pending.pop(ref, None)
                    self.queue._save()
                except Exception:
                    pass
                self._strip(chat_id, message_id, "🧪 بازبینی لغو شد؛ پولی جابه‌جا نشد.")
                self._toast(callback_id, DONE_TOAST)
                return {"toast": DONE_TOAST, "moved": False}
            return self._confirm_step(ref, chat_id, message_id, callback_id, now)
        except LedgerError:
            self._strip(chat_id, message_id,
                        "🧪 این درخواست دیگر فعال نیست؛ پولی جابه‌جا نشد.")
            self._toast(callback_id, STALE_TOAST)
            return {"toast": STALE_TOAST, "moved": False}

    def _review_step(self, action, withdrawal_id, chat_id, callback_id, now):
        review = self.queue.review(withdrawal_id, action, self.admin_id, now=now)
        verb = "تأیید" if action == "approve" else "رد"
        text = ("🧪 مرحلهٔ ۲ از ۲: تأیید نهایی\n"
                f"عمل: {verb} برداشت تستی\n"
                f"مبلغ: {format_amount(review['amount_nano'])}\n"
                f"کاربر: {review['user_id']}\n"
                f"مقصد: {review['destination']}\n"
                f"شناسه: {review['withdrawal_id']}\n"
                "هنوز پولی جابه‌جا نشده؛ فقط با دکمهٔ زیر اجرا می‌شود.")
        buttons = [[
            {"text": f"✅ {verb} نهایی",
             "callback_data": f"cf:{action}:{review['nonce']}"},
            {"text": "↩️ لغو",
             "callback_data": f"cx:{action}:{review['nonce']}"},
        ]]
        self._send(chat_id, text, buttons=buttons)
        self._toast(callback_id, REVIEW_TOAST)
        return {"toast": REVIEW_TOAST, "moved": False,
                "withdrawal_id": withdrawal_id, "action": action}

    def _confirm_step(self, nonce, chat_id, message_id, callback_id, now):
        result = self.queue.confirm(nonce, self.admin_id, now=now)
        self.dispatch(now=now)
        outcome = result["status"]
        if outcome == "approved" and self.real_withdrawal:
            # No key on server, no mock settle: Amir signs himself in
            # his wallet app; the withdrawal watcher settles on-chain.
            result = self.ledger.begin_manual_withdrawal(
                result["withdrawal_id"], self.admin_id, now=now)
            self.dispatch(now=now)
            self._send(chat_id, self._manual_send_instructions(result))
            self._strip(chat_id, message_id,
                        "⚠️ برداشت واقعی تأیید شد؛ منتظر ارسال دستی خودت است")
            self._toast(callback_id, DONE_TOAST)
            return {"toast": DONE_TOAST, "moved": True,
                    "withdrawal_id": result["withdrawal_id"],
                    "status": "signing"}
        if outcome == "approved" and self.mock_settle:
            # TEST ONLY: mock signer + mock settle, no real GRAM transfer.
            self.ledger.sign_withdrawal(result["withdrawal_id"],
                                        MockSigner(), now=now)
            self.dispatch(now=now)
            result = self.ledger.settle_withdrawal(
                result["withdrawal_id"], "confirmed", now=now)
            self.dispatch(now=now)
            outcome = result["status"]
        text = ("✅ برداشت تستی تأیید و تسویهٔ mock انجام شد"
                if outcome == "confirmed" else
                "❌ برداشت تستی رد شد؛ مبلغ برگشت"
                if outcome == "rejected" else
                f"🧪 برداشت تستی: {outcome}")
        self._strip(chat_id, message_id, text)
        self._toast(callback_id, DONE_TOAST)
        return {"toast": DONE_TOAST, "moved": True,
                "withdrawal_id": result["withdrawal_id"], "status": outcome}

    def _strip(self, chat_id, message_id, text):
        if chat_id is None or message_id is None:
            return
        try:
            self.transport.edit_message_text(chat_id, message_id, text,
                                             buttons=[])
        except Exception:
            pass

    # ---------- polling ----------
    def poll_once(self, timeout=0, now=None):
        updates = self.transport.get_updates(offset=self._offset,
                                             timeout=timeout)
        handled = []
        for update in updates:
            self._offset = update["update_id"] + 1
            handled.append(self.handle_update(update, now=now))
        self.dispatch(now=now)
        return handled

    def run_forever(self, poll_timeout=25, sleep=time.sleep,
                    iterations=None):
        failures = 0
        done = 0
        while iterations is None or done < iterations:
            done += 1
            try:
                self.poll_once(timeout=poll_timeout)
                failures = 0
            except BotTransientError as exc:
                failures += 1
                # NEVER silent: a webhook left by an old bot-builder makes
                # getUpdates fail 409 forever while the process looks
                # "up" and the bot never answers (2026-12-30 screenshot).
                if getattr(exc, "status_code", None) == 409:
                    print("ERROR: Telegram 409 on getUpdates — a webhook "
                          "is active on this bot (old bot-builder?) or "
                          "another poller is running. Polling cannot "
                          "receive updates until the webhook is deleted "
                          "(deleteWebhook, Amir approval) or the other "
                          "poller stops.", flush=True)
                else:
                    print(f"ERROR: payment bot poll failed "
                          f"({exc}, status={getattr(exc, 'status_code', None)}"
                          f"); retrying with backoff.", flush=True)
                sleep(min(30, 3 * failures))


def build_service_from_env(env=None):
    """Fail-closed factory: test flag + token from env only."""
    env = dict(os.environ if env is None else env)
    if env.get("PAYMENT_BOT_TEST") != "1":
        raise LedgerError("payment_bot_test_disabled")
    token = (env.get("PAYMENT_BOT_TOKEN") or "").strip()
    if not token:
        raise LedgerError("payment_bot_token_not_configured")
    from payment_completion.providers import hot_wallet_from_env
    from payment_completion.rpc import RpcUnavailable
    try:
        treasury = hot_wallet_from_env(env) or "MOCK_TREASURY"
    except RpcUnavailable as exc:
        raise LedgerError(str(exc)) from exc
    db = env.get("CASINO_LEDGER_TEST_DB", "runtime/ledger.db")
    state_dir = env.get("PAYMENT_BOT_STATE_DIR", "runtime/payment-bot-state")
    os.makedirs(state_dir, exist_ok=True)
    ledger = UnifiedLedger(db, treasury=treasury,
                           hot_wallet_balance_nano=100 * NANO,
                           caps=caps_from_env(env))
    # Shared DB with the ledger service: WAL + busy timeout, one writer
    # at a time per process; money moves stay inside ledger transactions.
    ledger.conn.execute("PRAGMA journal_mode=WAL")
    ledger.conn.execute("PRAGMA busy_timeout=5000")
    if not (env.get("PAYMENT_BOT_USERNAME") or "").strip():
        env["PAYMENT_BOT_USERNAME"] = "@Botsaz_yeah_bot"
    raw_admin = (env.get("PAYMENT_ADMIN_ID") or "").strip()
    try:
        admin_id = int(raw_admin) if raw_admin else DEFAULT_ADMIN_ID
    except ValueError:
        raise LedgerError("payment_admin_id_invalid") from None
    return PaymentBotService(
        ledger, TelegramApiClient(token),
        admin_id=admin_id,
        env=env, bot_db_path=os.path.join(state_dir, "payment-bot.db"),
        queue_state_path=os.path.join(state_dir, "admin-queue.json"),
        mock_settle=env.get("PAYMENT_MOCK_SETTLE", "1") != "0")


def preflight(transport, expected_username=None):
    """Fail closed BEFORE polling, with a readable reason in the log.

    - Token belongs to a different bot than PAYMENT_BOT_USERNAME ->
      the bot Amir messages will never answer.
    - A webhook is active (typical for an old bot-builder bot such as
      @Botsaz_yeah_bot) -> getUpdates is 409 forever; polling receives
      nothing. We do NOT delete the webhook ourselves: that changes
      the bot's existing setup and needs Amir's explicit approval.
    The webhook URL is never printed (it may carry a secret path).
    """
    me = transport.get_me()
    actual = (me.get("username") or "").lstrip("@")
    expected = (expected_username or "").strip().lstrip("@")
    if expected and actual.lower() != expected.lower():
        raise LedgerError(
            f"payment_bot_username_mismatch: token is for @{actual}, "
            f"expected @{expected}")
    info = transport.get_webhook_info()
    if (info.get("url") or "").strip():
        raise LedgerError(
            "payment_bot_webhook_active: a webhook is set on this bot "
            "(old bot-builder?), so polling getUpdates gets 409 and "
            "/start is never received. Delete the webhook "
            "(deleteWebhook) with Amir approval, then start again. "
            f"pending_update_count={info.get('pending_update_count')}")
    return me


def main():
    try:
        service = build_service_from_env()
        me = preflight(service.transport,
                       service.env.get("PAYMENT_BOT_USERNAME"))
    except LedgerError as exc:
        print(f"ERROR: payment bot test service not started: {exc}",
              flush=True)
        return 2
    except BotTransientError as exc:
        print("ERROR: payment bot test service not started: Telegram "
              f"check failed ({exc}, "
              f"status={getattr(exc, 'status_code', None)}). "
              "Check PAYMENT_BOT_TOKEN in .env.test on this server.",
              flush=True)
        return 2
    print("payment bot TEST service polling as "
          f"@{me.get('username')} (mock settle, no real money)",
          flush=True)
    service.run_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
