# -*- coding: utf-8 -*-
"""Per-user wallet + admin queue/history + Mini App wiring."""
import base64, os
from unified.core import NANO, LedgerError, UnifiedLedger, caps_from_env
from payment_bot.service import PaymentBotService

NOW = 1_800_000_000
ADMIN = 704758220
USER = 222
USER2 = 333

def friendly(seed):
    body = bytes([0x51, 0]) + bytes([seed]) * 32
    crc = 0
    for b in body:
        crc ^= b << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if crc & 0x8000 else (crc << 1) & 0xFFFF
    return base64.urlsafe_b64encode(body + crc.to_bytes(2, "big")).decode()

HOT = friendly(0xCD); W1 = friendly(0xAB); W2 = friendly(0xEF); W3 = friendly(0x12)
ENV = {"PAYMENT_REAL_DEPOSIT_TEST": "1", "PAYMENT_REAL_WITHDRAWAL_TEST": "1",
       "PAYMENT_HOT_WALLET": HOT, "PAYMENT_BOT_USERNAME": "@Botsaz_yeah_bot"}

class TG:
    def __init__(self): self.sent = []; self.n = 1
    def send_message(self, c, t, buttons=None):
        self.sent.append((c, t, buttons)); self.n += 1; return self.n
    def edit_message_text(self, c, m, t, buttons=None): return m
    def answer_callback_query(self, c, t=None): return True
    def get_updates(self, offset=None, timeout=0): return []
    def texts(self, chat=None):
        return [t for c, t, _b in self.sent if chat is None or c == chat]

def msg(text, uid=ADMIN):
    return {"update_id": 1, "message": {"text": text, "chat": {"id": uid},
                                        "from": {"id": uid}}}

def svc(led=None):
    led = led or UnifiedLedger(treasury=HOT, caps=caps_from_env(ENV))
    tg = TG()
    return led, tg, PaymentBotService(led, tg, admin_id=ADMIN, env=ENV,
                                      clock=lambda: NOW)

def fund(led, uid, wallet, amount=NANO // 10):
    led.request_wallet_change(uid, wallet, now=NOW)
    intent = led.create_deposit_intent(uid, amount, f"fund-{uid}", now=NOW)
    led.mark_submitted(uid, intent["correlation_id"], now=NOW)
    view = {"tx_hash": f"{uid:064x}"[-64:], "amount_nano": amount,
            "from_wallet": wallet, "to_wallet": HOT, "final": True}
    led.observe_deposit(intent["correlation_id"], view, dict(view), now=NOW)
    return intent

def test_each_user_own_wallet_deposit_withdraw():
    led, tg, s = svc()
    s.handle_update(msg(f"/setwallet {W1}", USER), now=NOW)
    s.handle_update(msg(f"/setwallet {W2}", USER2), now=NOW)
    assert led.bound_wallet(USER) == W1 and led.bound_wallet(USER2) == W2
    s.handle_update(msg("/wallet", USER), now=NOW)
    assert W1 in tg.texts(USER)[-1]
    s.handle_update(msg("/deposit 0.05", USER), now=NOW)
    intent = dict(led.conn.execute(
        "SELECT * FROM deposit_intents WHERE user_id=?", (USER,)).fetchone())
    assert intent["wallet_address"] == W1
    fund(led, USER2, W2)
    s.handle_update(msg("/withdraw 0.05", USER2), now=NOW)
    wd = dict(led.conn.execute("SELECT * FROM withdrawals").fetchone())
    assert wd["user_id"] == USER2 and wd["destination"] == W2
    assert wd["status"] == "requested"

def test_wallet_cannot_be_claimed_by_another_user():
    led, tg, s = svc()
    s.handle_update(msg(f"/setwallet {W1}", USER), now=NOW)
    s.handle_update(msg(f"/setwallet {W1}", USER2), now=NOW)
    assert "کاربر دیگری" in tg.texts(USER2)[-1]
    assert led.wallet_status(USER2, now=NOW)["wallet_address"] is None
    # Raw form of same wallet also blocked (canonical uniqueness).
    raw = "0:" + "ab" * 32
    s.handle_update(msg(f"/setwallet {raw}", USER2), now=NOW)
    assert "کاربر دیگری" in tg.texts(USER2)[-1]

def test_wallet_change_confirm_cooldown_and_admin_approve():
    led, tg, s = svc()
    fund(led, USER, W1)
    s.handle_update(msg(f"/setwallet {W3}", USER), now=NOW)
    assert led.bound_wallet(USER) == W1  # pending only
    assert any("confirmwallet" in t for t in tg.texts(USER))
    s.handle_update(msg("/confirmwallet", USER), now=NOW)
    assert led.bound_wallet(USER) == W1  # cooldown
    assert led.bound_wallet(USER, now=NOW + 86400) == W3
    # Admin early approval path on a fresh change.
    led2, tg2, s2 = svc()
    fund(led2, USER, W1)
    s2.handle_update(msg(f"/setwallet {W3}", USER), now=NOW)
    s2.handle_update(msg("/confirmwallet", USER), now=NOW)
    s2.handle_update(msg(f"/approvewallet {USER}", ADMIN), now=NOW)
    assert led2.bound_wallet(USER) == W3

def test_amir_existing_wallet_migrates_from_confirmed_deposit():
    led = UnifiedLedger(treasury=HOT, caps=caps_from_env(ENV))
    led.bind_wallet(ADMIN, f"TESTWALLET{ADMIN}", now=NOW)
    intent = led.create_deposit_intent(ADMIN, NANO // 10, "old1", now=NOW,
                                       sender_wallet=W1)
    view = {"tx_hash": "aa" * 32, "amount_nano": NANO // 10,
            "from_wallet": W1, "to_wallet": HOT, "final": True}
    led.observe_deposit(intent["correlation_id"], view, dict(view), now=NOW)
    st = led.wallet_status(ADMIN, now=NOW)
    assert st["wallet_address"] == W1 and st["verified"]

def test_admin_queue_approved_history_clear_labels():
    led, tg, s = svc()
    fund(led, USER, W1); fund(led, USER2, W2)
    s.handle_update(msg("/withdraw 0.05", USER), now=NOW)
    s.handle_update(msg("/withdraw 0.04", USER2), now=NOW)
    wds = led.withdrawal_history("pending")
    assert len(wds) == 2
    led.approve_withdrawal(wds[0]["withdrawal_id"], ADMIN, now=NOW)
    tg.sent.clear()
    s.handle_update(msg("/queue", ADMIN), now=NOW)
    q = "\n".join(tg.texts(ADMIN))
    assert "در انتظار تأیید" in q and "هنوز تأیید نشده" in q
    assert any(b and b[0][0]["callback_data"].startswith("rv:approve:")
               for _c, _t, b in tg.sent)
    s.handle_update(msg("/approved", ADMIN), now=NOW)
    assert "تأیید شده" in tg.texts(ADMIN)[-1]
    s.handle_update(msg("/history", ADMIN), now=NOW)
    hist = tg.texts(ADMIN)[-1]
    assert "در انتظار تأیید مدیر" in hist and "تأیید شده" in hist
    assert "GRAM" in hist and str(USER) in hist
    # Non-admin cannot see queue/history.
    s.handle_update(msg("/queue", USER), now=NOW)
    assert "فقط برای مدیر" in tg.texts(USER)[-1]

def test_miniapp_wallet_deposit_withdraw_wiring_present():
    root = os.path.join(os.path.dirname(__file__), "..")
    html = open(os.path.join(root, "casino/public/casino-mini-app.html"),
                encoding="utf-8").read()
    server = open(os.path.join(root, "casino/server.js"), encoding="utf-8").read()
    for needle in ("ownWalletInput", "payDeposit", "payWithdraw",
                   "wallet_status", "deposit_created", "withdrawal_created"):
        assert needle in html
    for needle in ("wallet_set", "deposit_create", "withdrawal_request",
                   "ledger.createDeposit", "ledger.requestWithdrawal"):
        assert needle in server
