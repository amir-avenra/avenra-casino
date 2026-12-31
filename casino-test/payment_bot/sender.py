# -*- coding: utf-8 -*-
"""ربات پرداخت جدا روی outbox دفتر واحد — سهم دنیل (فقط تست/mock)،
با ادغام کیان: دکمه‌های تأیید مدیر با nonce نسخهٔ وضعیت (پیام ۸۳۷ دنیل)
و رسیدن خبر درخواست برداشت به مدیر حتی وقتی پای کاربر ۴۰۳ می‌شود.

این ماژول «فرستنده»ای است که به dispatch_outbox دفتر واحد وصل می‌شود:
    ledger.dispatch_outbox(PaymentBotSender(transport, admin_chat_id=...), now)

قراردادها (قفل‌شدهٔ تیم، 2026-12-30):
- audience=admin (alert/switch) فقط به چت مدیر می‌رود، هرگز به کاربر و
  هرگز در تاریخچهٔ مینی‌اپ. اگر admin_chat_id تنظیم نشده باشد، تحویل‌شده
  ثبت نمی‌شود (خطای موقتِ پیکربندی) تا هشدار بی‌صدا گم نشود.
- وضعیت‌های میانی همان یک پیام وضعیتِ correlation_id را ویرایش می‌کنند؛
  پیام تازه فقط برای نتیجهٔ نهایی است. telegram_message_id در دیتابیس
  خودِ ربات نگه داشته می‌شود؛ پیام حذف‌شده حداکثر یک جایگزین می‌گیرد و
  «message is not modified» تحویل‌شده حساب می‌شود، نه پیام تکراری.
- درخواست برداشت (requested) علاوه بر پیام کاربر، یک پیام «در انتظار
  تأیید مدیر» به مدیر می‌فرستد. تأیید پول داخل ربات انجام نمی‌شود؛
  دکمه/کالبک تأیید عمداً نیست تا ربات مسیر پول نباشد.
- خطای دائمی ۴۰۳ (ربات شروع‌نشده/بلاک) بدون retry و بدون ثبت
  «اطلاع‌رسانی شد» برمی‌گردد (status_code=403 تا dispatch فعلی دفتر
  آن را دائمی بشناسد)؛ وضعیت در تاریخچهٔ مینی‌اپ با دعوت به شروع
  ربات دیده می‌شود. خطای موقت (شبکه/۴۲۹/۵xx) برای retry با backoff
  دفتر برمی‌گردد و retry_after تلگرام روی خطا می‌نشیند.
- هر پای ارسال (کاربر/مدیر) با dedup_key دفتر در دیتابیس ربات ثبت
  می‌شود؛ اگر dispatch بعد از ارسال و قبل از علامت‌زدن دفتر کرش کند،
  تلاش بعدی همان پا را دوباره نمی‌فرستد.
- چت خصوصی کاربر همان user_id تلگرام است (فرض صریح).
هیچ توکن، ثبت‌نام ربات یا ارسال واقعی در این فایل نیست؛ transport
تزریق می‌شود و در تست‌ها mock است. BotApiTransport فقط کد آماده است
و بدون توکنی که امیر بعداً خودش می‌دهد ساخته نمی‌شود.
"""
import json
import os
import sqlite3
import time
import urllib.request
import uuid

from .texts import ADMIN_APPROVAL_REQUEST, money_text, render

# متن سادهٔ هشدارهای مدیر؛ کد خام انگلیسی در چت نمی‌آید.
ALERT_TEXTS = {
    "rpc_disagreement": "دو منبع شبکه با هم نمی‌خوانند. واریز شارژ نشد.",
    "tx_replay": "تراکنش تکراری دیده شد. دوباره شارژ نشد.",
    "wallet_mismatch": "واریز از ولت دیگری بود. شارژ نشد.",
    "amount_invalid_review": "مبلغ واریز نامعتبر است. دستی بررسی کن.",
    "amount_below_minimum_review": "واریز کمتر از حداقل بود. دستی بررسی کن.",
    "deposit_cap_review": "واریز بالای سقف بود. دستی بررسی کن.",
    "deposit_excess_review": "بخشی از واریز بالای سقف بود. دستی بررسی کن.",
    "large_withdrawal": "درخواست برداشت بزرگ ثبت شد.",
    "halt": "موجودی ولت کازینو کم است. برداشت‌ها متوقف شد.",
}
SWITCH_NAMES = {"stop_deposits": "توقف واریز", "stop_withdrawals": "توقف برداشت",
                "stop_games": "توقف بازی‌ها", "halt_solvency": "توقف کم‌بودن موجودی",
                "emergency": "توقف اضطراری", "rpc_dispute": "اختلاف منابع شبکه"}

START_TEXT = (
    "🧪 ربات پرداخت تستی\n"
    "اینجا وضعیت واریز و برداشت تستی‌ات را می‌بینی.\n"
    "شروع واریز/برداشت از داخل مینی‌اپ است؛ این ربات فقط اطلاع‌رسانی می‌کند."
)


class BotPermanentError(Exception):
    """تحویل ناممکن است و retry فایده ندارد (مثلاً ۴۰۳)."""

    permanent = True

    def __init__(self, message, status_code=None):
        super().__init__(message)
        self.status_code = status_code


class BotTransientError(Exception):
    """خطای موقت؛ دفتر با backoff دوباره تلاش می‌کند."""

    permanent = False

    def __init__(self, message, status_code=None, retry_after=None):
        super().__init__(message)
        self.status_code = status_code
        self.retry_after = retry_after


def _classify(exc):
    """خطای transport -> دائمی/موقت. ۴۰۳ دائمی، بقیه موقت (سقف تلاش با دفتر)."""
    if isinstance(exc, (BotPermanentError, BotTransientError)):
        return exc
    code = getattr(exc, "status_code", None)
    if code == 403:
        return BotPermanentError(str(exc), status_code=403)
    return BotTransientError(str(exc), status_code=code,
                             retry_after=getattr(exc, "retry_after", None))


def _is_not_modified(exc):
    return "not modified" in str(exc).lower()


def _is_message_gone(exc):
    text = str(exc).lower()
    return "message to edit not found" in text or "message_id_invalid" in text \
        or "message can't be edited" in text


class PaymentBotSender:
    """send(payload) برای dispatch_outbox دفتر واحد.

    transport باید این دو متد را داشته باشد و message_id برگرداند:
        send_message(chat_id, text) -> int
        edit_message_text(chat_id, message_id, text) -> int
    خطاها با status_code (و retry_after برای ۴۲۹) بالا می‌آیند.
    """

    def __init__(self, transport, db_path=":memory:", admin_chat_id=None,
                 clock=None):
        self.transport = transport
        self.admin_chat_id = admin_chat_id
        # Optional hook(payload) -> (text, buttons) for the admin approval
        # message; set by payment_bot.flow to attach approve/reject buttons
        # carrying a state-version nonce (Daniel, msg 837). None = plain text.
        self.approval_hook = None
        # فقط نمایش؛ سرویس این‌ها را تنظیم می‌کند.
        self.price_get = None
        self.real_deposit = False
        self.real_withdrawal = False
        self.suppress_status_ids = set()
        self.clock = clock or (lambda: int(time.time()))
        self.conn = sqlite3.connect(db_path, isolation_level=None)
        self.conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS status_messages(
              correlation_id TEXT PRIMARY KEY, chat_id INTEGER NOT NULL,
              message_id INTEGER NOT NULL, last_status TEXT,
              updated_at INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS sent_legs(
              dedup_key TEXT NOT NULL, leg TEXT NOT NULL,
              chat_id INTEGER NOT NULL, message_id INTEGER,
              sent_at INTEGER NOT NULL, PRIMARY KEY(dedup_key, leg));
            CREATE TABLE IF NOT EXISTS bot_started_users(
              user_id INTEGER PRIMARY KEY, started_at INTEGER NOT NULL);
            """
        )

    def price(self):
        try:
            return self.price_get() if self.price_get else None
        except Exception:
            return None  # قیمت هرگز نباید ارسال پیام را خراب کند

    # ---------- /start ----------
    def handle_start(self, user_id):
        """ثبت شروع ربات و متن خوش‌آمد؛ هیچ فرمان پولی در ربات نیست."""
        self.conn.execute(
            "INSERT OR IGNORE INTO bot_started_users VALUES (?,?)",
            (user_id, self.clock()))
        return START_TEXT

    def has_started(self, user_id):
        return self.conn.execute(
            "SELECT 1 FROM bot_started_users WHERE user_id=?",
            (user_id,)).fetchone() is not None

    # ---------- ارسال ----------
    def __call__(self, payload):
        dedup_key = payload.get("dedup_key") or \
            f"{payload.get('correlation_id')}:{payload.get('status')}"
        if payload.get("audience") == "admin" or \
                payload.get("topic") in ("alert", "switch"):
            self._send_admin_alert(payload, dedup_key)
            return
        try:
            topic = payload.get("topic")
            rendered = render(
                payload, price=self.price(),
                real=(self.real_withdrawal if topic == "withdrawal"
                      else self.real_deposit))
        except (ValueError, KeyError) as exc:
            # دادهٔ خراب/ناشناخته با retry درست نمی‌شود.
            raise BotPermanentError(f"bad_payload: {exc}") from None
        if rendered is None:  # مخاطب مدیر؛ بالاتر گرفته شده، احتیاطی
            self._send_admin_alert(payload, dedup_key)
            return
        user_id = payload.get("user_id")
        if not isinstance(user_id, int):
            raise BotPermanentError("bad_payload: user_id missing")
        user_error = None
        suppress_user = (
            payload.get("correlation_id") in self.suppress_status_ids
            and payload.get("status") in ("created", "awaiting_network",
                                          "requested"))
        if suppress_user:
            self._record_leg(dedup_key, "user", user_id, None)
        try:
            if not suppress_user:
                self._send_user(payload, rendered, dedup_key, user_id)
        except (BotPermanentError, BotTransientError) as exc:
            user_error = exc
        if payload.get("topic") == "withdrawal" and \
                payload.get("status") == "requested":
            # The admin must learn about the request even if the user leg
            # failed (e.g. user blocked the bot, 403): send the admin leg,
            # then re-raise the user error so dispatch records the truth
            # (failed_permanent / retry) instead of "delivered".
            try:
                self._send_admin_approval(payload, dedup_key)
            except (BotPermanentError, BotTransientError):
                if user_error is None or isinstance(user_error, BotPermanentError):
                    raise  # retry: user leg re-runs, admin leg is deduped
        if user_error is not None:
            raise user_error

    def _leg_done(self, dedup_key, leg):
        return self.conn.execute(
            "SELECT 1 FROM sent_legs WHERE dedup_key=? AND leg=?",
            (dedup_key, leg)).fetchone() is not None

    def _record_leg(self, dedup_key, leg, chat_id, message_id):
        self.conn.execute(
            "INSERT OR IGNORE INTO sent_legs VALUES (?,?,?,?,?)",
            (dedup_key, leg, chat_id, message_id, self.clock()))

    def _send_user(self, payload, rendered, dedup_key, user_id):
        if self._leg_done(dedup_key, "user"):
            return  # کرش بعد از ارسال: دوباره نمی‌فرستیم
        correlation_id = payload.get("correlation_id")
        text = rendered["text"]
        message_id = None
        if rendered["delivery"] == "edit" and correlation_id:
            row = self.conn.execute(
                "SELECT message_id FROM status_messages"
                " WHERE correlation_id=?", (correlation_id,)).fetchone()
            if row:
                try:
                    message_id = self.transport.edit_message_text(
                        user_id, row[0], text)
                except Exception as exc:
                    if _is_not_modified(exc):
                        message_id = row[0]  # همان متن است؛ تحویل‌شده
                    elif _is_message_gone(exc):
                        message_id = None  # یک جایگزین تازه پایین می‌رود
                    else:
                        raise _classify(exc) from None
        if message_id is None:
            try:
                message_id = self.transport.send_message(user_id, text)
            except Exception as exc:
                raise _classify(exc) from None
        if correlation_id:
            self.conn.execute(
                "INSERT INTO status_messages VALUES (?,?,?,?,?)"
                " ON CONFLICT(correlation_id) DO UPDATE SET"
                " chat_id=excluded.chat_id, message_id=excluded.message_id,"
                " last_status=excluded.last_status,"
                " updated_at=excluded.updated_at",
                (correlation_id, user_id, message_id,
                 payload.get("status"), self.clock()))
        self._record_leg(dedup_key, "user", user_id, message_id)

    def _admin_chat(self):
        if self.admin_chat_id is None:
            # هشدار مدیر نباید بی‌صدا «تحویل‌شده» شود.
            raise BotTransientError("admin_chat_id_not_configured")
        return self.admin_chat_id

    def _send_admin_alert(self, payload, dedup_key):
        if self._leg_done(dedup_key, "admin"):
            return
        chat_id = self._admin_chat()
        status = str(payload.get("status"))
        if payload.get("topic") == "switch":
            name = SWITCH_NAMES.get(payload.get("correlation_id"), "کلید توقف")
            state = {"on": "روشن شد", "off": "خاموش شد"}.get(status, "تغییر کرد")
            text = f"⚠️ {name} {state}."
        else:
            text = "⚠️ هشدار: " + ALERT_TEXTS.get(status, "یک مورد را دستی بررسی کن.")
            amount = payload.get("amount_nano") or 0
            if amount:
                text += f"\nمبلغ: {money_text(amount, self.price())}"
            if status == "large_withdrawal":
                if payload.get("user_id") is not None:
                    text += f"\nکاربر: {payload['user_id']}"
                total = payload.get("user_total_balance_nano") or 0
                if total:
                    text += f"\nموجودی کل: {money_text(total, self.price())}"
                text += "\nقبل از تأیید با دقت بررسی کن؛ جزئیات در /queue است."
        try:
            message_id = self.transport.send_message(chat_id, text)
        except Exception as exc:
            raise _classify(exc) from None
        self._record_leg(dedup_key, "admin", chat_id, message_id)

    def _send_admin_approval(self, payload, dedup_key):
        if self._leg_done(dedup_key, "admin"):
            return
        chat_id = self._admin_chat()
        text = ADMIN_APPROVAL_REQUEST.format(
            amount=money_text(payload["amount_nano"], self.price()),
            user_id=payload.get("user_id"), destination="?",
            withdrawal_id=payload.get("correlation_id"))
        buttons = None
        if self.approval_hook is not None:
            text, buttons = self.approval_hook(payload)
        try:
            if buttons:
                message_id = self.transport.send_message(chat_id, text,
                                                         buttons=buttons)
            else:
                message_id = self.transport.send_message(chat_id, text)
        except Exception as exc:
            raise _classify(exc) from None
        self._record_leg(dedup_key, "admin", chat_id, message_id)


class BotApiTransport:
    """Transport واقعی Bot API — فقط کد آماده؛ بدون توکن امیر ساخته نمی‌شود
    و توکن هرگز لاگ یا داخل متن خطا نمی‌آید."""

    def __init__(self, token, timeout_s=15):
        if not token:
            raise ValueError("token required")
        self._base = f"https://api.telegram.org/bot{token}"
        self.timeout_s = timeout_s

    def _call(self, method, params):
        request = urllib.request.Request(
            f"{self._base}/{method}",
            data=json.dumps(params).encode("utf-8"),
            headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(request, timeout=self.timeout_s) as resp:
                body = json.loads(resp.read().decode("utf-8"))
        except Exception as exc:  # شبکه/HTTP: موقت، بدون نشت توکن در متن
            code = getattr(exc, "code", None)
            raise BotTransientError(f"bot_api_{method}_failed",
                                    status_code=code) from None
        if not body.get("ok"):
            code = body.get("error_code")
            retry_after = (body.get("parameters") or {}).get("retry_after")
            if code == 403:
                raise BotPermanentError(body.get("description", "forbidden"),
                                        status_code=403)
            raise BotTransientError(body.get("description", "bot_api_error"),
                                    status_code=code,
                                    retry_after=retry_after)
        return body["result"]["message_id"]

    def send_message(self, chat_id, text, buttons=None):
        params = {"chat_id": chat_id, "text": text}
        if buttons:
            params["reply_markup"] = {"inline_keyboard": buttons}
        return self._call("sendMessage", params)

    def edit_message_text(self, chat_id, message_id, text, buttons=None):
        params = {"chat_id": chat_id, "message_id": message_id, "text": text}
        if buttons is not None:  # [] removes the keyboard (stale button)
            params["reply_markup"] = {"inline_keyboard": buttons}
        return self._call("editMessageText", params)

    def send_document(self, chat_id, file_path, caption=None, filename=None):
        """ارسال فایل (بکاپ رمزنگاری‌شده) با sendDocument به صورت multipart.

        فقط بایت‌های همان فایل فرستاده می‌شود؛ توکن در بدنه/لاگ نیست.
        """
        filename = filename or os.path.basename(file_path)
        with open(file_path, "rb") as fh:
            data = fh.read()
        boundary = "----avenra" + uuid.uuid4().hex
        parts = []
        def field(name, value):
            parts.append(
                f"--{boundary}\r\nContent-Disposition: form-data; "
                f'name="{name}"\r\n\r\n{value}\r\n'.encode("utf-8"))
        field("chat_id", str(chat_id))
        if caption:
            field("caption", caption)
        parts.append(
            f"--{boundary}\r\nContent-Disposition: form-data; "
            f'name="document"; filename="{filename}"\r\n'
            "Content-Type: application/json\r\n\r\n".encode("utf-8")
            + data + b"\r\n")
        parts.append(f"--{boundary}--\r\n".encode("utf-8"))
        request = urllib.request.Request(
            f"{self._base}/sendDocument", data=b"".join(parts),
            headers={"Content-Type":
                     f"multipart/form-data; boundary={boundary}"})
        try:
            with urllib.request.urlopen(request,
                                        timeout=max(self.timeout_s, 60)) as resp:
                body = json.loads(resp.read().decode("utf-8"))
        except Exception as exc:  # بدون نشت توکن در متن خطا
            code = getattr(exc, "code", None)
            if code == 403:
                raise BotPermanentError("bot_api_sendDocument_forbidden",
                                        status_code=403) from None
            raise BotTransientError("bot_api_sendDocument_failed",
                                    status_code=code) from None
        if not body.get("ok"):
            code = body.get("error_code")
            retry_after = (body.get("parameters") or {}).get("retry_after")
            if code == 403:
                raise BotPermanentError(body.get("description", "forbidden"),
                                        status_code=403)
            raise BotTransientError(body.get("description", "bot_api_error"),
                                    status_code=code,
                                    retry_after=retry_after)
        return body["result"]["message_id"]
