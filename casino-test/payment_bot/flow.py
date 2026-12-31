# -*- coding: utf-8 -*-
"""جریان درخواست واریز/برداشت از ربات پرداخت جدا روی دفتر واحد (تست/mock).

- شروع واریز/برداشت درخواست را در دفتر ثبت و outbox را با فرستندهٔ دنیل
  dispatch می‌کند: وضعیت‌های میانی همان یک پیام وضعیت را ویرایش می‌کنند،
  پیام تازه فقط برای نتیجهٔ نهایی و درخواست تأیید مدیر است و
  alert/switch فقط به مدیر می‌رود.
- تأیید برداشت دستی مدیر است. دکمه‌های تأیید/رد هرکدام nonce یک‌بارمصرف
  و نسخهٔ وضعیت (state version) لحظهٔ صدور را حمل می‌کنند؛ سرور قبل از
  هر حرکت دفتر وضعیت فعلی را دوباره چک می‌کند (دنیل، پیام ۸۳۷). دکمهٔ
  کهنه/تکراری/دستکاری‌شده هیچ پولی جابه‌جا نمی‌کند، toast «این درخواست
  دیگر فعال نیست» می‌دهد و پیام مدیر ویرایش و دکمه‌هایش حذف می‌شوند.
- سقف‌های قفل‌شدهٔ تست ۱/۳/۱۰ داخل خود دفتر اعمال می‌شوند و اینجا
  دست نمی‌خورند. هیچ توکن، ربات واقعی یا شبکه‌ای نیست؛ transport در
  تست‌ها mock است و مشاهدهٔ شبکهٔ واریز هم mock (دو منبع موافق).
"""
import secrets

from unified.core import LedgerError, MockSigner

from .sender import PaymentBotSender
from .texts import ADMIN_APPROVAL_REQUEST, money_text

STALE_TOAST = "این درخواست دیگر فعال نیست"
NOT_ADMIN_TOAST = "فقط مدیر می‌تواند این درخواست را تعیین تکلیف کند"
DONE_TOAST = "انجام شد"

_CALLBACKS_SCHEMA = """
CREATE TABLE IF NOT EXISTS approval_buttons(
  nonce TEXT PRIMARY KEY, withdrawal_id TEXT NOT NULL,
  state_version TEXT NOT NULL, chat_id INTEGER NOT NULL,
  admin_text TEXT NOT NULL, created_at INTEGER NOT NULL,
  used_at INTEGER);
"""


def _state_version(wd):
    return f"{wd['status']}:{wd['updated_at']}:{wd['amount_nano']}"


class PaymentBotFlow:
    """ledger + sender + transport. admin_id = Telegram id of Amir (admin
    chat = same id in this test wiring; a real deployment sets both)."""

    def __init__(self, ledger, transport, admin_id, bot_db_path=":memory:",
                 signer=None, clock=None):
        self.ledger = ledger
        self.transport = transport
        self.admin_id = admin_id
        self.signer = signer or MockSigner()
        self.sender = PaymentBotSender(transport, db_path=bot_db_path,
                                       admin_chat_id=admin_id, clock=clock)
        self.sender.approval_hook = self._approval_message
        import sqlite3
        self.sender.conn.row_factory = sqlite3.Row
        self.sender.conn.executescript(_CALLBACKS_SCHEMA)

    # ---------- outbox ----------
    def dispatch(self, now=None):
        return self.ledger.dispatch_outbox(self.sender, now=now)

    # ---------- deposit flow (mock network observation) ----------
    def start_deposit(self, user_id, amount_nano, client_request_id, now=None):
        intent = self.ledger.create_deposit_intent(
            user_id, amount_nano, client_request_id, now=now)
        self.dispatch(now=now)
        return intent

    def submit_deposit(self, user_id, correlation_id, now=None):
        intent = self.ledger.mark_submitted(user_id, correlation_id, now=now)
        self.dispatch(now=now)
        return intent

    def observe_mock_deposit(self, correlation_id, tx_hash, final, now=None):
        intent = dict(self.ledger._intent(correlation_id))
        view = {"tx_hash": tx_hash, "amount_nano": intent["amount_nano"],
                "from_wallet": intent["wallet_address"],
                "to_wallet": intent["destination"], "final": final}
        result = self.ledger.observe_deposit(
            correlation_id, view, dict(view), now=now)
        self.dispatch(now=now)
        return result

    def full_mock_deposit(self, user_id, amount_nano, client_request_id,
                          tx_hash, now=None):
        """created -> awaiting_network -> pending -> confirmed, dispatching
        after every step so intermediate states edit one status message
        and only the final result is a new message."""
        intent = self.start_deposit(user_id, amount_nano, client_request_id,
                                    now=now)
        if intent["status"] == "confirmed":
            return intent  # replay: already credited once, never twice
        cid = intent["correlation_id"]
        self.submit_deposit(user_id, cid, now=now)
        self.observe_mock_deposit(cid, tx_hash, final=False, now=now)
        return self.observe_mock_deposit(cid, tx_hash, final=True, now=now)

    # ---------- withdrawal flow (manual admin approval) ----------
    def start_withdrawal(self, user_id, amount_nano, destination,
                         client_request_id, now=None):
        wd = self.ledger.request_withdrawal(
            user_id, amount_nano, destination, client_request_id, now=now)
        self.dispatch(now=now)
        return wd

    def advance_withdrawal(self, withdrawal_id, now=None, outcome="confirmed"):
        """Approved -> signing (mock signer) -> settled, dispatching after
        every step. Signing edits the status message; the final result is
        a new message."""
        wd = self.ledger.sign_withdrawal(withdrawal_id, self.signer, now=now)
        self.dispatch(now=now)
        wd = self.ledger.settle_withdrawal(withdrawal_id, outcome, now=now)
        self.dispatch(now=now)
        return wd

    # ---------- admin approval buttons ----------
    def _approval_message(self, payload):
        """Sender hook: admin text + approve/reject buttons, each carrying
        its own one-time nonce bound to the withdrawal's state version."""
        row = self.ledger.conn.execute(
            "SELECT * FROM withdrawals WHERE correlation_id=?",
            (payload["correlation_id"],)).fetchone()
        if row is None:
            return ADMIN_APPROVAL_REQUEST.format(
                amount=money_text(payload["amount_nano"], self.sender.price()),
                user_id=payload.get("user_id"), destination="?",
                withdrawal_id=payload.get("correlation_id")), None
        wd = dict(row)
        # Admin must see WHO and WHERE before approving, not amount only.
        text = ADMIN_APPROVAL_REQUEST.format(
            amount=money_text(payload["amount_nano"], self.sender.price()),
            user_id=wd["user_id"], destination=wd["destination"],
            withdrawal_id=wd["withdrawal_id"])
        buttons = []
        for action, label in (("approve", "✅ تأیید"), ("reject", "❌ رد")):
            nonce = secrets.token_urlsafe(12)
            self.sender.conn.execute(
                "INSERT INTO approval_buttons VALUES (?,?,?,?,?,?,NULL)",
                (nonce, wd["withdrawal_id"], _state_version(wd),
                 self.admin_id, text, self.sender.clock()))
            buttons.append({"text": label,
                            "callback_data": f"wd:{action}:{nonce}"})
        return text, [buttons]

    def handle_callback(self, callback_data, from_user_id, chat_id,
                        message_id, now=None):
        """One button tap. Returns {"toast": ..., "moved": bool}.
        Rechecks current ledger state before any money move; a stale,
        duplicate or forged button moves nothing."""
        now = self.ledger._now(now)
        parts = str(callback_data).split(":")
        if len(parts) != 3 or parts[0] != "wd" or \
                parts[1] not in ("approve", "reject"):
            return {"toast": STALE_TOAST, "moved": False}
        action, nonce = parts[1], parts[2]
        if from_user_id != self.admin_id:
            return {"toast": NOT_ADMIN_TOAST, "moved": False}
        row = self.sender.conn.execute(
            "SELECT * FROM approval_buttons WHERE nonce=?", (nonce,)).fetchone()
        if row is None or row["used_at"] is not None:
            self._strip_buttons(chat_id, message_id,
                                row["admin_text"] if row else None)
            return {"toast": STALE_TOAST, "moved": False}
        wd_row = self.ledger._withdrawal(row["withdrawal_id"])
        if wd_row is None or _state_version(dict(wd_row)) != row["state_version"] \
                or wd_row["status"] != "requested":
            # State moved on through another path: stale button, no move.
            self.sender.conn.execute(
                "UPDATE approval_buttons SET used_at=? WHERE nonce=?",
                (now, nonce))
            self._strip_buttons(chat_id, message_id, row["admin_text"])
            return {"toast": STALE_TOAST, "moved": False}
        # Claim the nonce atomically: a double tap cannot move money twice.
        claimed = self.sender.conn.execute(
            "UPDATE approval_buttons SET used_at=? WHERE nonce=? "
            "AND used_at IS NULL", (now, nonce)).rowcount
        if claimed != 1:
            self._strip_buttons(chat_id, message_id, row["admin_text"])
            return {"toast": STALE_TOAST, "moved": False}
        # The sibling button (approve vs reject) dies with this decision.
        self.sender.conn.execute(
            "UPDATE approval_buttons SET used_at=? WHERE withdrawal_id=? "
            "AND used_at IS NULL", (now, row["withdrawal_id"]))
        try:
            if action == "approve":
                self.ledger.approve_withdrawal(
                    row["withdrawal_id"], self.admin_id, now=now)
                outcome_text = "📤 تأیید شد — در حال ارسال"
            else:
                self.ledger.reject_withdrawal(
                    row["withdrawal_id"], self.admin_id, now=now)
                outcome_text = "❌ رد شد — مبلغ برگشت"
        except LedgerError:
            self._strip_buttons(chat_id, message_id, row["admin_text"])
            return {"toast": STALE_TOAST, "moved": False}
        self.dispatch(now=now)
        self._strip_buttons(chat_id, message_id, outcome_text)
        return {"toast": DONE_TOAST, "moved": True,
                "withdrawal_id": row["withdrawal_id"], "action": action}

    def _strip_buttons(self, chat_id, message_id, text):
        if text is None or chat_id is None or message_id is None:
            return
        try:
            self.transport.edit_message_text(chat_id, message_id, text,
                                             buttons=[])
        except Exception:
            pass  # message may be gone; the ledger state already decided
