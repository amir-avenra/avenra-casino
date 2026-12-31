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
from datetime import datetime, timedelta, timezone

from casino_test.price import cache as price_cache
from unified.core import NANO, LedgerError, MockSigner, UnifiedLedger, caps_from_env

from payment_completion.tonconnect import (build_manifest, connect_payload,
                                           deposit_tx_payload, manifest_url,
                                           public_base_url)
from payment_completion.deeplinks import tonkeeper_buttons
from payment_completion.withdrawal_watcher import AdminApprovalQueue

from . import admin_views
from .flow import PaymentBotFlow
from .sender import BotApiTransport, BotTransientError
from .texts import ADMIN_APPROVAL_REQUEST, format_amount

DEFAULT_ADMIN_ID = 704758220  # Amir; override with PAYMENT_ADMIN_ID
STALE_TOAST = "این درخواست دیگر فعال نیست"
NOT_ADMIN_TOAST = "فقط مدیر می‌تواند این درخواست را تعیین تکلیف کند"
REVIEW_TOAST = "بازبینی شد؛ برای اجرا دکمهٔ تأیید نهایی را بزن"
DONE_TOAST = "انجام شد"

HELP_TEXT = (
    "💳 ربات پرداخت کازینو\n"
    "هر کاربر ولت خودش را ثبت می‌کند؛ واریز و برداشت فقط با همان ولت است.\n"
    "/wallet — دیدن ولت ثبت‌شدهٔ خودت\n"
    "/setwallet <آدرس-ولت> — ثبت ولت خودت\n"
    "/deposit 0.05 — ساخت درخواست واریز از ولت ثبت‌شده\n"
    "/withdraw 0.05 — درخواست برداشت به ولت ثبت‌شده\n"
    "سید یا کلید خصوصی را هرگز نفرست؛ فقط آدرس عمومی ولت."
)
ADMIN_HELP_TEXT = (
    "🧪 ربات پرداخت — فرمان‌های تو:\n"
    "/wallet — ولت ثبت‌شدهٔ خودت\n"
    "/setwallet <آدرس-ولت> — ثبت/درخواست تغییر ولت\n"
    "/deposit 0.05 — واریز از ولت ثبت‌شدهٔ خودت\n"
    "/withdraw 0.05 — برداشت به ولت ثبت‌شدهٔ خودت\n"
    "/queue — ⏳ برداشت‌های در انتظار تأیید (با دکمه)\n"
    "/approved — ✅ برداشت‌های تأییدشده و در حال ارسال\n"
    "/history — 🧾 تاریخچهٔ همهٔ برداشت‌ها\n"
    "/status — وضعیت دفتر و توقف‌ها\n"
    "/backup — 🔐 گرفتن فایل بکاپ رمزنگاری‌شدهٔ دفتر همین حالا\n"
    "/manifest — لینک مانیفست TON Connect\n"
    "بکاپ رمزنگاری‌شده به‌صورت خودکار هم دوره‌ای برایت ارسال می‌شود "
    "(پیش‌فرض روزانه؛ BACKUP_SEND_HOURS).\n"
    "تأیید برداشت دومرحله‌ای است: اول بازبینی، بعد تأیید نهایی."
)


def mask_wallet(address):
    if not address:
        return "ثبت نشده"
    return address if len(address) <= 14 else f"{address[:6]}…{address[-4:]}"


def format_time_tehran(epoch):
    if not epoch:
        return "-"
    return datetime.fromtimestamp(
        int(epoch), tz=timezone(timedelta(hours=3, minutes=30))
    ).strftime("%Y-%m-%d %H:%M")


ERROR_TEXTS_FA = {
    "user_daily_cap": "سقف روزانهٔ تو پر شده است. موجودی اولیهٔ تستی جزو "
                      "این سقف حساب نمی‌شود؛ بعد از ۲۴ ساعت دوباره تلاش کن.",
    "global_daily_cap": "سقف روزانهٔ کل سیستم پر شده است؛ بعد از ۲۴ ساعت "
                        "دوباره تلاش کن.",
    "per_tx_cap": "مبلغ از سقف مجاز بیشتر است؛ سقف واریز 100 GRAM و "
                  "سقف هر برداشت 10 GRAM است.",
    "below_minimum": "حداقل مبلغ واریز واقعی 0.01 GRAM است؛ مثلاً /deposit 0.05",
    "below_minimum_withdrawal": "حداقل مبلغ برداشت واقعی 0.01 GRAM است؛ مثلاً /withdraw 0.05",
    "insufficient_available": "موجودی GRAM کافی نیست.",
    "bad_amount": "مبلغ را درست بنویس، مثلاً /deposit 0.1",
    "wallet_not_connected": "ولت خودت ثبت نشده است؛ اول بزن:\n/setwallet <آدرس-ولت-خودت>",
    "wallet_already_bound": "این ولت قبلاً برای کاربر دیگری ثبت شده است و نمی‌شود دوباره ثبتش کرد.",
    "wallet_mismatch": "این ولت با ولت ثبت‌شدهٔ خودت یکی نیست. برای تغییر ولت بزن:\n/setwallet <آدرس-ولت-جدید>",
    "wallet_invalid": "آدرس ولت معتبر نیست؛ آدرس عمومی ولت را دوباره چک کن.",
    "wallet_change_not_pending": "درخواست تغییر ولتی در انتظار نیست.",
    "deposits_stopped": "واریز فعلاً متوقف است (کلید توقف روشن است).",
    "withdrawals_stopped": "برداشت فعلاً متوقف است (کلید توقف روشن است).",
    "insufficient_balance": "موجودی تست کافی نیست.",
}


def error_text_fa(exc):
    code = str(exc)
    return ERROR_TEXTS_FA.get(code, f"خطا: {code}")


def _page_arg(parts):
    """'/history 3' -> 3؛ هر چیز دیگر -> 1."""
    arg = parts[1] if len(parts) > 1 else ""
    return int(arg) if arg.isdigit() and len(arg) <= 6 else 1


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
                 queue_state_path=None, mock_settle=True,
                 backup_periodic=False, backup_create=None,
                 backup_dir=None, backup_db_path=None,
                 backup_password_file=None, backup_state_path=None,
                 price_get=None):
        self.ledger = ledger
        self.transport = transport
        self.admin_id = int(admin_id)
        self.env = dict(os.environ if env is None else env)
        self.clock = clock or (lambda: int(time.time()))
        self.mock_settle = mock_settle
        # Display-only USD price; None (tests) = no network, shown as "—".
        self.price_get = price_get
        self.flow = PaymentBotFlow(ledger, transport, admin_id=self.admin_id,
                                   bot_db_path=bot_db_path, clock=clock)
        # Approval buttons go through the two-step queue, not one-tap flow.
        self.flow.sender.approval_hook = self._review_message
        self.queue = AdminApprovalQueue(ledger, self.admin_id, clock=clock,
                                        state_path=queue_state_path)
        self._offset = None
        # --- encrypted backup delivery to the admin (Amir 2026-12-30) ---
        # Periodic send is opt-in from build_service_from_env so unit
        # tests / mock runs never touch real files. /backup works anyway.
        self.backup_periodic = backup_periodic
        self._backup_create = backup_create  # injectable for tests
        db_path = backup_db_path or self.env.get(
            "CASINO_LEDGER_TEST_DB", "runtime/ledger.db")
        runtime_dir = os.path.dirname(os.path.abspath(db_path))
        self.backup_db_path = db_path
        self.backup_dir = backup_dir or os.path.join(runtime_dir, "backups")
        self.backup_password_file = backup_password_file or os.path.join(
            runtime_dir, ".backup-password")
        state_dir = (os.path.dirname(os.path.abspath(bot_db_path))
                     if bot_db_path and bot_db_path != ":memory:"
                     else os.path.join(runtime_dir, "payment-bot-state"))
        self.backup_state_path = backup_state_path or os.path.join(
            state_dir, "backup-send.json")
        self._backup_next_try = 0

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
            self.ledger.bind_wallet_from_confirmed_deposit(user_id, now=now)
            reply = ADMIN_HELP_TEXT if is_admin else HELP_TEXT
            self._send(chat_id, reply)
            return {"command": command, "admin": is_admin}
        admin_only = {"/status", "/queue", "/approved", "/history",
                      "/manifest", "/approvewallet", "/backup"}
        if command in admin_only and not is_admin:
            self._send(chat_id, "⛔ این بخش فقط برای مدیر است.")
            return {"command": command, "admin": False, "moved": False}
        try:
            if command == "/help":
                reply = ADMIN_HELP_TEXT if is_admin else HELP_TEXT
            elif command == "/status":
                reply = self._status_text()
            elif command == "/queue":
                return self._send_queue(chat_id, now, _page_arg(parts))
            elif command in ("/approved", "/history"):
                reply = self._list_view("a" if command == "/approved" else "h",
                                        _page_arg(parts), now)
            elif command == "/manifest":
                reply = self._manifest_text()
            elif command == "/backup":
                return self._send_backup(chat_id, now, manual=True)
            elif command == "/wallet":
                reply = self._wallet_text(user_id, now)
            elif command == "/setwallet":
                reply = self._setwallet_text(user_id, parts, now)
            elif command == "/confirmwallet":
                reply = self._confirmwallet_text(user_id, now)
            elif command == "/cancelwallet":
                self.ledger.cancel_wallet_change(user_id, now=now)
                reply = "↩️ درخواست تغییر ولت لغو شد؛ ولت فعلی سر جایش ماند."
            elif command == "/approvewallet":
                reply = self._approvewallet_text(parts, now)
            elif command == "/deposit":
                reply = self._deposit_text(user_id, parts, now)
            elif command == "/withdraw":
                reply = self._withdraw_text(user_id, parts, now)
            else:
                reply = ADMIN_HELP_TEXT if is_admin else HELP_TEXT
        except LedgerError as exc:
            reply = f"انجام نشد: {error_text_fa(exc)}"
            self._send(chat_id, reply)
            self.dispatch(now=now)
            return {"command": command, "admin": is_admin, "moved": False}
        if isinstance(reply, tuple):
            self._send(chat_id, reply[0], buttons=reply[1])
        else:
            self._send(chat_id, reply)
        self.dispatch(now=now)
        return {"command": command, "admin": is_admin}

    # ---------- per-user wallet ----------
    def _wallet_text(self, user_id, now):
        self.ledger.bind_wallet_from_confirmed_deposit(user_id, now=now)
        st = self.ledger.wallet_status(user_id, now=now)
        if not st["wallet_address"]:
            return ("💳 ولت خودت هنوز ثبت نشده است.\n"
                    "آدرس عمومی ولتت را این‌طور ثبت کن:\n"
                    "/setwallet <آدرس-ولت-خودت>\n"
                    "سید یا کلید خصوصی را هرگز نفرست.")
        lines = ["💳 ولت ثبت‌شدهٔ خودت:",
                 st["wallet_address"],
                 "وضعیت: " + ("✅ با واریز قطعی ثابت شده"
                               if st["verified"] else
                               "ثبت شده — با اولین واریز قطعی ثابت می‌شود"),
                 "واریز فقط از همین ولت و برداشت فقط به همین ولت انجام می‌شود."]
        if st["pending_wallet_address"]:
            lines += ["", "⏳ درخواست تغییر ولت:",
                      st["pending_wallet_address"]]
            if st["pending_confirmed"]:
                lines.append(
                    "تأیید شده و در دورهٔ انتظار است؛ از این زمان فعال می‌شود: "
                    + format_time_tehran(st["change_available_at"])
                    + " (مدیر می‌تواند زودتر تأیید کند)")
            else:
                lines.append("برای ادامه بزن: /confirmwallet")
                lines.append("برای لغو بزن: /cancelwallet")
        else:
            lines.append("برای تغییر ولت: /setwallet <آدرس-ولت-جدید>")
        return "\n".join(lines)

    def _validate_wallet_arg(self, address):
        from payment_completion.providers import validate_ton_address
        if validate_ton_address(address) is None:
            raise LedgerError("wallet_invalid")
        hot = (self.env.get("PAYMENT_HOT_WALLET") or "").strip()
        if hot:
            from payment_completion.providers import canonical_address
            if canonical_address(address) == canonical_address(hot):
                raise LedgerError("wallet_mismatch")
        return address

    def _setwallet_text(self, user_id, parts, now):
        if len(parts) != 2:
            return ("قالب درست:\n/setwallet <آدرس-ولت-خودت>\n"
                    "فقط آدرس عمومی؛ سید یا کلید خصوصی را هرگز نفرست.")
        address = self._validate_wallet_arg(parts[1].strip())
        out = self.ledger.request_wallet_change(user_id, address, now=now)
        if out["result"] == "already_bound":
            return f"✅ همین ولت از قبل برای خودت ثبت شده است:\n{address}"
        if out["result"] == "bound":
            return ("✅ ولت خودت ثبت شد:\n" + address +
                    "\nاز این به بعد واریز فقط از همین ولت و برداشت فقط "
                    "به همین ولت است.\nحالا می‌توانی بزنی: /deposit 0.05")
        return ("⏳ درخواست تغییر ولت ثبت شد؛ ولت فعلی هنوز فعال است.\n"
                f"ولت فعلی: {mask_wallet(out['wallet_address'])}\n"
                f"ولت جدید:\n{address}\n"
                "اگر مطمئنی بزن: /confirmwallet\n"
                "بعد از تأیید، دورهٔ انتظار ۲۴ ساعته شروع می‌شود و مدیر "
                "هم می‌تواند زودتر تأیید کند. برای لغو: /cancelwallet")

    def _confirmwallet_text(self, user_id, now):
        out = self.ledger.confirm_wallet_change(user_id, now=now)
        if out["wallet_address"] == out.get("pending_wallet_address"):
            pass
        if not out["pending_wallet_address"]:
            return "✅ ولت جدید فعال شد:\n" + str(out["wallet_address"])
        return ("✅ تغییر ولت تأیید شد و در دورهٔ انتظار است.\n"
                f"ولت جدید:\n{out['pending_wallet_address']}\n"
                "فعال‌شدن: " + format_time_tehran(out["change_available_at"])
                + " (۲۴ ساعت بعد؛ مدیر می‌تواند زودتر تأیید کند)\n"
                "تا آن زمان واریز و برداشت با ولت فعلی انجام می‌شود.")

    def _approvewallet_text(self, parts, now):
        if len(parts) != 2 or not parts[1].isdigit():
            return "قالب درست: /approvewallet <آیدی-تلگرام-کاربر>"
        out = self.ledger.approve_wallet_change(
            int(parts[1]), self.admin_id, now=now)
        return ("✅ تغییر ولت کاربر " + parts[1] + " تأیید و فعال شد:\n"
                + str(out["wallet_address"]))

    def _status_text(self):
        stops = self.ledger.stops()
        on = [name for name, value in stops.items() if value]
        pending = len(self.ledger.withdrawal_history("pending", limit=100))
        approved = len(self.ledger.withdrawal_history("approved", limit=100))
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
                f"⏳ در انتظار تأیید: {pending} | ✅ تأییدشده/در حال ارسال: {approved}\n"
                f"توقف‌های روشن: {', '.join(on) if on else 'هیچ‌کدام'}\n"
                f"آدرس عمومی (تونل موقت): {base or 'تنظیم نشده'}\n" +
                ("تسویهٔ برداشت فقط بعد از مشاهدهٔ تراکنش واقعی در هر "
                 "دو منبع شبکه انجام می‌شود."
                 if self.real_withdrawal else
                 "پول واقعی وصل نیست؛ تسویه فقط mock است."))

    def _price(self):
        try:
            return self.price_get() if self.price_get else None
        except Exception:
            return None  # قیمت هرگز نباید صف مدیر را از کار بیندازد

    def _send_queue(self, chat_id, now, page=1):
        rows, page, pages, total = admin_views.page_rows(
            self.ledger, "q", page, admin_views.QUEUE_PAGE)
        if not total:
            self._send(chat_id, "⏳ صف تأیید برداشت خالی است؛ "
                                "برداشت تأییدنشده‌ای نیست.")
            return {"command": "/queue", "admin": True, "pending": 0}
        head = f"⏳ برداشت‌های در انتظار تأیید مدیر: {total}"
        if pages > 1:
            head += (f"\nصفحهٔ {page} از {pages} (قدیمی‌ترین اول)"
                     + (f" — بعدی: /queue {page + 1}" if page < pages else ""))
        self._send(chat_id, head)
        price = self._price()
        for row in rows:
            text = admin_views.item_text(
                self.ledger, row, price, now, mask_wallet,
                admin_views.jalali_time, status="⏳ هنوز تأیید نشده")
            buttons = [[
                {"text": "👁 بازبینی تأیید",
                 "callback_data": f"rv:approve:{row['withdrawal_id']}"},
                {"text": "👁 بازبینی رد",
                 "callback_data": f"rv:reject:{row['withdrawal_id']}"},
            ]]
            self._send(chat_id, text, buttons=buttons)
        return {"command": "/queue", "admin": True, "pending": total}

    def _list_view(self, kind, page, now):
        return admin_views.list_view(
            self.ledger, kind, page, self._price(), now, mask_wallet,
            admin_views.jalali_time)

    def _page_step(self, kind, page, chat_id, message_id, callback_id, now):
        """دکمهٔ صفحه‌بندی: فقط همان پیام را ویرایش می‌کند."""
        if kind not in ("a", "h") or not page.isdigit() or len(page) > 6:
            self._toast(callback_id, STALE_TOAST)
            return {"toast": STALE_TOAST, "moved": False}
        text, buttons = self._list_view(kind, int(page), now)
        try:
            self.transport.edit_message_text(chat_id, message_id, text,
                                             buttons=buttons)
        except Exception:
            pass  # مثلا «message is not modified»
        self._toast(callback_id, None)
        return {"toast": None, "moved": False}

    # ---------- encrypted backup delivery (admin only) ----------
    def _backup_send_hours(self):
        raw = (self.env.get("BACKUP_SEND_HOURS") or "24").strip()
        try:
            return float(raw)
        except ValueError:
            return 24.0

    def _fresh_backup(self, now):
        if self._backup_create is not None:
            return self._backup_create(now)
        import backup_ledger
        return backup_ledger.create(
            now=now, db_path=self.backup_db_path,
            backup_dir=self.backup_dir,
            password_file=self.backup_password_file)

    def _latest_backup(self):
        import backup_ledger
        return backup_ledger.latest_backup(self.backup_dir)

    def _deliver_backup_file(self, chat_id, path, now, note=""):
        import backup_ledger
        if not path or not backup_ledger.is_encrypted_backup(path):
            raise LedgerError("backup_not_encrypted")
        size = os.path.getsize(path)
        caption = ("🔐 بکاپ رمزنگاری‌شدهٔ دفتر کازینو\n"
                   f"تاریخ: {format_time_tehran(now)} (تهران)\n"
                   f"حجم: {size / 1024:.1f} KB\n"
                   + (note + "\n" if note else "")
                   + "این فایل بدون رمز بکاپ باز نمی‌شود؛ رمز را جدا و "
                     "امن نگه دار و فایل را روی گوشی‌ات ذخیره کن.")
        send_document = getattr(self.transport, "send_document", None)
        if send_document is None:
            raise LedgerError("backup_send_unsupported")
        message_id = send_document(chat_id, path, caption=caption)
        return {"sent": True, "file": os.path.basename(path),
                "bytes": size, "message_id": message_id}

    def _send_backup(self, chat_id, now, manual=False):
        """تازه‌ترین بکاپ رمزنگاری‌شده را برای مدیر بفرست؛ اول تازه بساز."""
        note = ""
        try:
            path = self._fresh_backup(now)
        except Exception as exc:
            path = self._latest_backup()
            if not path:
                self._send(chat_id,
                           "⚠️ بکاپ ساخته نشد و بکاپ قبلی هم نیست.\n"
                           "اول روی سرور رمز بکاپ را تنظیم کن:\n"
                           "bash setup-backup.sh\n"
                           f"(خطا: {exc})")
                return {"command": "/backup", "admin": True, "sent": False}
            note = "⚠️ بکاپ تازه ساخته نشد؛ آخرین بکاپ قبلی ارسال شد."
        try:
            out = self._deliver_backup_file(chat_id, path, now, note=note)
        except Exception as exc:
            self._send(chat_id, f"⚠️ ارسال بکاپ انجام نشد: {exc}")
            return {"command": "/backup", "admin": True, "sent": False}
        self._record_backup_sent(now, out["file"])
        return {"command": "/backup", "admin": True, **out}

    def _record_backup_sent(self, now, filename):
        try:
            os.makedirs(os.path.dirname(self.backup_state_path),
                        exist_ok=True)
            tmp = self.backup_state_path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump({"last_sent_at": int(now), "last_file": filename},
                          fh)
            os.replace(tmp, self.backup_state_path)
        except Exception as exc:  # state failure must not break the bot
            print(f"WARN: backup send state not saved ({exc})", flush=True)

    def _last_backup_sent_at(self):
        try:
            with open(self.backup_state_path, encoding="utf-8") as fh:
                return int(json.load(fh).get("last_sent_at") or 0)
        except Exception:
            return 0

    def maybe_send_periodic_backup(self, now=None):
        """ارسال دوره‌ای بکاپ رمزنگاری‌شده به مدیر (پیش‌فرض روزانه).

        BACKUP_SEND_HOURS=0 یعنی خاموش. اولین اجرا بعد از روشن‌شدن
        سرویس یک بکاپ می‌فرستد تا امیر همان لحظه مطمئن شود کار می‌کند؛
        بعد فقط وقتی فاصلهٔ تنظیم‌شده از آخرین ارسال گذشته باشد.
        خطا ربات را نمی‌خواباند و تلاش بعدی با فاصله انجام می‌شود.
        """
        if not self.backup_periodic:
            return None
        now = self.clock() if now is None else now
        hours = self._backup_send_hours()
        if hours <= 0 or now < self._backup_next_try:
            return None
        last = self._last_backup_sent_at()
        if last and now - last < hours * 3600:
            return None
        try:
            path = self._fresh_backup(now)
            out = self._deliver_backup_file(self.admin_id, path, now)
        except Exception as exc:
            self._backup_next_try = now + 3600
            print(f"WARN: periodic backup send failed ({exc}); "
                  "retry in 1h. Check setup-backup.sh on the server.",
                  flush=True)
            return {"sent": False, "error": str(exc)}
        self._record_backup_sent(now, out["file"])
        print(f"periodic encrypted backup sent to admin: {out['file']} "
              f"({out['bytes']} bytes)", flush=True)
        return out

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

    def _deposit_text(self, user_id, parts, now):
        if self.real_deposit:
            if len(parts) not in (2, 3):
                return ("⚠️ واریز GRAM — قالب درست:\n/deposit 0.05\n"
                        "واریز از ولت ثبت‌شدهٔ خودت انجام می‌شود. اگر ولت "
                        "ثبت نکرده‌ای اول بزن:\n/setwallet <آدرس-ولت-خودت>")
            amount = parse_amount_nano(parts[1])
            if not (NANO // 100 <= amount <= 100 * NANO):
                return ("⚠️ در این تست مبلغ واریز باید از 0.01 تا 100 GRAM "
                        "باشد؛ مبلغ دیگری نفرست.")
            self.ledger.bind_wallet_from_confirmed_deposit(user_id, now=now)
            bound = self.ledger.wallet_status(user_id, now=now)["wallet_address"]
            sender = parts[2].strip() if len(parts) == 3 else bound
            if not sender:
                return ("💳 اول ولت خودت را ثبت کن:\n"
                        "/setwallet <آدرس-ولت-خودت>\n"
                        "بعد بزن: /deposit " + parts[1])
            self._validate_wallet_arg(sender)
            if not bound:
                # First-bind shortcut kept for Amir's existing flow.
                self.ledger.request_wallet_change(user_id, sender, now=now)
                bound = sender
            elif sender != bound:
                from payment_completion.providers import canonical_address
                if canonical_address(sender) != canonical_address(bound):
                    return ("⛔ این ولت با ولت ثبت‌شدهٔ خودت یکی نیست.\n"
                            f"ولت ثبت‌شده: {mask_wallet(bound)}\n"
                            "فقط از همان ولت واریز کن، یا برای تغییر ولت بزن:\n"
                            "/setwallet <آدرس-ولت-جدید>")
                sender = bound
            if self.ledger.stops().get("stop_deposits"):
                return "⛔ واریز متوقف است (کلید توقف روشن است)؛ هیچ پولی نفرست."
            intent = self.ledger.create_deposit_intent(
                user_id, amount, "bot-real-dep-" + uuid.uuid4().hex,
                now=now, sender_wallet=sender)
            intent = self.ledger.mark_submitted(
                user_id, intent["correlation_id"], now=now)
            return (f"💎 واریز {format_amount(amount)}\n"
                    "دکمه را بزن؛ مبلغ، آدرس و کامنت آماده است. فقط تأیید کن.\n"
                    f"از ولت خودت: {mask_wallet(sender)}\n"
                    "مهلت: ۶۰ دقیقه",
                    tonkeeper_buttons(intent["destination"], amount,
                                      intent["correlation_id"],
                                      label="واریز با Tonkeeper"))
        if len(parts) != 2:
            return "🧪 قالب درست: /deposit 0.1"
        amount = parse_amount_nano(parts[1])
        intent = self.ledger.create_deposit_intent(
            user_id, amount, "bot-dep-" + uuid.uuid4().hex, now=now)
        payload = deposit_tx_payload(intent, valid_until=now + 600)
        connect = connect_payload("nonce-preview-only")
        return ("🧪 intent واریز تستی ساخته شد؛ هیچ تراکنش واقعی ارسال نشد.\n"
                f"مبلغ: {format_amount(amount)}\n"
                f"شناسهٔ واریز (comment): {intent['correlation_id']}\n"
                f"از ولت ثبت‌شدهٔ خودت: {intent['wallet_address']}\n"
                f"مقصد (ولت کازینو): {intent['destination']}\n"
                f"مانیفست: {manifest_url(self.env) if public_base_url(self.env) else 'تنظیم نشده'}\n"
                "payload اتصال و تراکنش آماده است "
                f"({len(connect['items'])} آیتم اتصال، "
                f"{len(payload['messages'])} پیام تراکنش)؛ "
                "شارژ موجودی فقط بعد از مشاهدهٔ واچر انجام می‌شود.")

    def _withdraw_text(self, user_id, parts, now):
        if self.real_withdrawal:
            if len(parts) != 2:
                return ("⚠️ برداشت واقعی GRAM — قالب درست:\n"
                        "/withdraw 0.05\n"
                        "مقصد فقط ولت ثبت‌شدهٔ خودت است؛ آدرس دیگری نمی‌شود داد.")
            amount = parse_amount_nano(parts[1])
            cap = getattr(self.ledger, "withdrawal_per_tx_cap", 10 * NANO)
            if not (NANO // 100 <= amount <= cap):
                return ("⚠️ مبلغ برداشت واقعی باید از 0.01 تا "
                        f"{format_amount(cap)} باشد.")
            destination = self.ledger.bind_wallet_from_confirmed_deposit(
                user_id, now=now)
            from payment_completion.providers import (canonical_address,
                                                      validate_ton_address)
            if not destination or validate_ton_address(destination) is None:
                return ("💳 ولت ثبت‌شدهٔ معتبر نداری. اول بزن:\n"
                        "/setwallet <آدرس-ولت-خودت>")
            hot = (self.env.get("PAYMENT_HOT_WALLET") or "").strip()
            if hot and canonical_address(destination) == canonical_address(hot):
                return "⚠️ مقصد برداشت با ولت کازینو یکی است؛ برداشت انجام نمی‌شود."
            if self.ledger.stops().get("stop_withdrawals"):
                return "⛔ برداشت متوقف است (کلید توقف روشن است)."
            wd = self.ledger.request_withdrawal(
                user_id, amount, destination,
                "bot-real-wd-" + uuid.uuid4().hex, now=now)
            if wd.get("large_alert"):
                self._send(self.admin_id,
                           "🚨 هشدار برداشت بزرگ\n"
                           f"مبلغ: {format_amount(amount)} | کاربر: {user_id}\n"
                           f"موجودی کل کاربر: {format_amount(wd.get('user_total_balance_nano', 0))}\n"
                           f"مقصد: {destination}\nشناسه: {wd['withdrawal_id']}\n"
                           "قبل از تأیید دستی با دقت بررسی کن.")
            return ("⏳ درخواست برداشت واقعی ثبت شد و مبلغ از موجودی‌ات "
                    "قفل شد؛ هنوز تأیید مدیر نشده است.\n"
                    f"مبلغ: {format_amount(amount)}\n"
                    f"مقصد (ولت ثبت‌شدهٔ خودت):\n{destination}\n"
                    f"شناسه: {wd['withdrawal_id']}\n"
                    "هنوز هیچ پولی ارسال نکن. بعد از تأیید مدیر، دستور ارسال دقیق می‌آید.")
        if self.real_deposit:
            return ("⛔ برداشت واقعی در این مرحله خاموش است؛ فقط واریز "
                    "از 0.01 تا 100 GRAM تست می‌شود. هیچ امضای واقعی انجام نمی‌شود.")
        if len(parts) != 2:
            return "🧪 قالب درست: /withdraw 0.1"
        amount = parse_amount_nano(parts[1])
        destination = self.ledger.bound_wallet(user_id, now=now)
        if not destination:
            raise LedgerError("wallet_not_connected")
        wd = self.ledger.request_withdrawal(
            user_id, amount, destination,
            "bot-wd-" + uuid.uuid4().hex, now=now)
        return ("⏳ درخواست برداشت تستی ثبت شد و مبلغ قفل ماند؛ "
                "در انتظار تأیید مدیر است.\n"
                f"مبلغ: {format_amount(amount)}\n"
                f"مقصد (ولت ثبت‌شدهٔ خودت): {destination}\n"
                f"شناسه: {wd['withdrawal_id']}\n"
                "پیام بازبینی مدیر با دکمه‌های دومرحله‌ای ارسال می‌شود.")

    def _manual_send_instructions(self, wd):
        return (f"✅ برداشت تأیید شد: {format_amount(wd['amount_nano'])}\n"
                f"به ولت کاربر: {mask_wallet(wd['destination'])}\n"
                "دکمه را بزن؛ مبلغ، آدرس و کامنت آماده است. فقط در Tonkeeper تأیید کن.\n"
                "مهلت: ۶۰ دقیقه — دوبار نفرست.",
                tonkeeper_buttons(wd["destination"], wd["amount_nano"],
                                  wd["withdrawal_id"],
                                  label="ارسال برداشت با Tonkeeper"))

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
        if len(parts) != 3 or parts[0] not in ("rv", "cf", "cx", "pg"):
            self._toast(callback_id, STALE_TOAST)
            return {"toast": STALE_TOAST, "moved": False}
        if from_id != self.admin_id:
            self._toast(callback_id, NOT_ADMIN_TOAST)
            return {"toast": NOT_ADMIN_TOAST, "moved": False}
        kind, action, ref = parts
        if kind == "pg":
            return self._page_step(action, ref, chat_id, message_id,
                                   callback_id, now)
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
            _txt, _btns = self._manual_send_instructions(result)
            self._send(chat_id, _txt, buttons=_btns)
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
        self.maybe_send_periodic_backup(now=now)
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
        mock_settle=env.get("PAYMENT_MOCK_SETTLE", "1") != "0",
        backup_periodic=True,
        price_get=price_cache.get)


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
