# -*- coding: utf-8 -*-
"""Real withdrawal stage: manual signing by Amir only. Mock RPC/Telegram:
no network, no key, no transaction sent by us. Destination = bound wallet
(proven by a confirmed deposit), 0.01-100 GRAM, two-step admin approval,
then exact manual-send instructions; watcher settles on both-source final
tx, timeout refunds only when both sources see no tx."""
import base64
import os
import sqlite3
import stat

import pytest

from unified.core import NANO, LedgerError, UnifiedLedger, caps_from_env
from payment_completion import MockRpcSource, WithdrawalWatcher
from payment_completion.providers import (tonapi_withdrawal_view,
                                         toncenter_withdrawal_view)
from payment_completion.signer import (EncryptedFileSigner, MockAutoSigner,
                                       SignerError, load_secret, store_secret)
from payment_bot.service import PaymentBotService

NOW = 1_800_000_000
ADMIN = 704758220
HOT = "0:" + "cd" * 32
SENDER_RAW = "0:" + "ab" * 32


def friendly(raw):
    body = bytes([0x51, 0]) + bytes.fromhex(raw.split(":")[1])
    crc = 0
    for b in body:
        crc ^= b << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if crc & 0x8000 \
                else (crc << 1) & 0xFFFF
    return base64.urlsafe_b64encode(body + crc.to_bytes(2, "big")).decode()


HOT_F = friendly(HOT)
SENDER_F = friendly(SENDER_RAW)
ENV = {"PAYMENT_REAL_DEPOSIT_TEST": "1", "PAYMENT_REAL_WITHDRAWAL_TEST": "1",
       "PAYMENT_HOT_WALLET": HOT_F, "PAYMENT_BOT_USERNAME": "@Botsaz_yeah_bot"}


class TG:
    def __init__(self):
        self.sent = []
        self.n = 1

    def send_message(self, c, t, buttons=None):
        self.sent.append((c, t, buttons))
        self.n += 1
        return self.n

    def edit_message_text(self, c, m, t, buttons=None):
        return m

    def answer_callback_query(self, c, t=None):
        return True

    def get_updates(self, offset=None, timeout=0):
        return []

    def buttons(self):
        for _c, _t, b in reversed(self.sent):
            if b:
                return b[0]
        raise AssertionError("no buttons sent")


def msg(text):
    return {"update_id": 1, "message": {"text": text, "chat": {"id": ADMIN},
                                        "from": {"id": ADMIN}}}


def cb(data):
    return {"update_id": 2, "callback_query": {
        "id": "cb", "data": data, "from": {"id": ADMIN},
        "message": {"chat": {"id": ADMIN}, "message_id": 5}}}


def funded():
    led = UnifiedLedger(treasury=HOT_F, caps=caps_from_env(ENV))
    led.bind_wallet(ADMIN, f"TESTWALLET{ADMIN}", now=NOW)
    intent = led.create_deposit_intent(ADMIN, 15 * NANO // 100, "dep1",
                                       now=NOW, sender_wallet=SENDER_F)
    led.mark_submitted(ADMIN, intent["correlation_id"], now=NOW)
    view = {"tx_hash": "aa" * 32, "amount_nano": 15 * NANO // 100,
            "from_wallet": SENDER_F, "to_wallet": HOT_F, "final": True}
    led.observe_deposit(intent["correlation_id"], view, dict(view), now=NOW)
    assert led.balances(ADMIN)["available"] == 15 * NANO // 100
    return led


def approve_two_step(svc, tg):
    rv = [b for b in tg.buttons()
          if b["callback_data"].startswith("rv:approve:")][0]
    svc.handle_update(cb(rv["callback_data"]), now=NOW)
    cf = [b for b in tg.buttons()
          if b["callback_data"].startswith("cf:approve:")][0]
    return svc.handle_update(cb(cf["callback_data"]), now=NOW)


def wd_view(wd, amount=None, dest=None, frm=None, status="confirmed",
            final=True):
    return {"tx_hash": "cc" * 32,
            "amount_nano": wd["amount_nano"] if amount is None else amount,
            "from_wallet": HOT_F if frm is None else frm,
            "destination": wd["destination"] if dest is None else dest,
            "status": status, "final": final}


def test_real_withdrawal_caps_and_range():
    caps = caps_from_env({"PAYMENT_REAL_WITHDRAWAL_TEST": "1"})
    assert caps["per_tx_cap"] == 100 * NANO  # deposit cap
    assert caps["withdrawal_per_tx_cap"] == 10 * NANO
    assert caps["withdrawal_user_daily_cap"] == 20 * NANO
    assert caps["withdrawal_global_daily_cap"] == 50 * NANO
    assert caps["withdrawal_alert_amount"] == 5 * NANO
    assert caps["min_withdrawal"] == NANO // 100
    assert caps["withdrawal_ttl"] == 3600
    led = funded()
    tg = TG()
    svc = PaymentBotService(led, tg, admin_id=ADMIN, env=ENV,
                            clock=lambda: NOW)
    svc.handle_update(msg("/withdraw 0.009"), now=NOW)
    assert any("از 0.01 تا 10 GRAM" in t for _c, t, _b in tg.sent)
    svc.handle_update(msg("/withdraw 10.000000001"), now=NOW)
    assert sum("از 0.01 تا 10 GRAM" in t for _c, t, _b in tg.sent) == 2
    svc.handle_update(msg(f"/withdraw 0.05 {SENDER_F}"), now=NOW)
    assert any("قالب درست" in t for _c, t, _b in tg.sent)  # no dest arg
    assert led.conn.execute(
        "SELECT COUNT(*) FROM withdrawals").fetchone()[0] == 0


def test_manual_withdrawal_full_cycle_settles_once():
    led = funded()
    tg = TG()
    svc = PaymentBotService(led, tg, admin_id=ADMIN, env=ENV,
                            clock=lambda: NOW)
    svc.handle_update(msg("/withdraw 0.05"), now=NOW)
    # Bound wallet proven by the confirmed deposit replaces the mock seed.
    assert led.bound_wallet(ADMIN) == SENDER_F
    wd = dict(led.conn.execute("SELECT * FROM withdrawals").fetchone())
    assert wd["destination"] == SENDER_F and wd["status"] == "requested"
    assert led.balances(ADMIN)["held_for_withdrawal"] == NANO // 20
    assert "هنوز هیچ پولی ارسال نکن" in tg.sent[0][1] or \
        any("هنوز هیچ پولی ارسال نکن" in t for _c, t, _b in tg.sent)
    result = approve_two_step(svc, tg)
    assert result["status"] == "signing"
    wd = dict(led._withdrawal(wd["withdrawal_id"]))
    assert wd["signature"] == led.MANUAL_SIGNATURE
    assert wd["expires_at"] - NOW == 3600
    text = "\n".join(t for _c, t, _b in tg.sent)
    urls=[b["url"] for _c,_t,btns in tg.sent for row in (btns or []) for b in row if "url" in b]
    assert any(SENDER_F in u and "amount=50000000" in u and wd["withdrawal_id"] in u for u in urls)
    btn_texts = [b["text"] for _c, _t, btns in tg.sent
                 for row in (btns or []) for b in row]
    assert any("Tonkeeper" in b for b in btn_texts)
    # پیام ارسال مدیر فقط یک دکمهٔ پرداخت دارد (خطر دوبار فرستادن).
    assert not any("باز کردن در ولت TON" in b for b in btn_texts)
    assert "0.05 GRAM" in text and "دوبار نفرست" in text
    # No mock settle: still held until the chain tx is observed.
    assert led.balances(ADMIN)["held_for_withdrawal"] == NANO // 20
    views = {wd["withdrawal_id"]: wd_view(wd)}
    watcher = WithdrawalWatcher(
        led, MockRpcSource("a", withdrawals=views),
        MockRpcSource("b", withdrawals=dict(views)))
    events = watcher.poll_once(now=NOW + 60)
    assert events[-1]["kind"] == "settled"
    assert led._withdrawal(wd["withdrawal_id"])["status"] == "confirmed"
    assert led._withdrawal(wd["withdrawal_id"])["tx_hash"] == "cc" * 32
    assert led.balances(ADMIN) == {"available": NANO // 10,
                                   "held_for_game": 0,
                                   "held_for_withdrawal": 0}
    watcher.poll_once(now=NOW + 120)  # duplicate: settles exactly once
    assert led.balances(ADMIN)["available"] == NANO // 10
    assert led.verify() == []


def test_manual_timeout_refund_and_late_send_alerts():
    led = funded()
    led.bind_wallet_from_confirmed_deposit(ADMIN, now=NOW)
    wd = led.request_withdrawal(ADMIN, NANO // 20, SENDER_F, "w-to", now=NOW)
    led.approve_withdrawal(wd["withdrawal_id"], ADMIN, now=NOW)
    wd = led.begin_manual_withdrawal(wd["withdrawal_id"], ADMIN, now=NOW)
    watcher = WithdrawalWatcher(led, MockRpcSource("a"),
                                MockRpcSource("b"))
    watcher.poll_once(now=NOW + 3599)  # before deadline: no refund
    assert led._withdrawal(wd["withdrawal_id"])["status"] == "signing"
    events = watcher.poll_once(now=NOW + 3601)
    assert events[-1]["kind"] == "timeout_refunded"
    assert led._withdrawal(wd["withdrawal_id"])["status"] == "failed"
    assert led.balances(ADMIN)["available"] == 15 * NANO // 100
    # Late manual send after refund: alert once, never auto-debit.
    views = {wd["withdrawal_id"]: wd_view(wd)}
    watcher.source_a.withdrawals = views
    watcher.source_b.withdrawals = dict(views)
    events = watcher.poll_once(now=NOW + 3700)
    assert any(e["kind"] == "late_withdrawal_after_refund" for e in events)
    events = watcher.poll_once(now=NOW + 3800)
    assert not any(e["kind"] == "late_withdrawal_after_refund"
                   for e in events)
    assert led.balances(ADMIN)["available"] == 15 * NANO // 100
    assert led.verify() == []


def test_watcher_mismatch_and_one_sided_never_settle():
    led = funded()
    led.bind_wallet_from_confirmed_deposit(ADMIN, now=NOW)
    wd = led.request_withdrawal(ADMIN, NANO // 20, SENDER_F, "w-mm", now=NOW)
    led.approve_withdrawal(wd["withdrawal_id"], ADMIN, now=NOW)
    wd = led.begin_manual_withdrawal(wd["withdrawal_id"], ADMIN, now=NOW)
    wid = wd["withdrawal_id"]
    for bad in (wd_view(wd, amount=NANO // 25),
                wd_view(wd, dest=HOT_F),
                wd_view(wd, frm=SENDER_F)):
        watcher = WithdrawalWatcher(
            led, MockRpcSource("a", withdrawals={wid: bad}),
            MockRpcSource("b", withdrawals={wid: dict(bad)}))
        events = watcher.poll_once(now=NOW + 60)
        assert any(e["kind"] == "withdrawal_mismatch" for e in events)
        assert led._withdrawal(wid)["status"] == "signing"
    watcher = WithdrawalWatcher(
        led, MockRpcSource("a", withdrawals={wid: wd_view(wd)}),
        MockRpcSource("b"))
    events = watcher.poll_once(now=NOW + 60)
    assert events[-1]["kind"] == "waiting_second_source"
    assert led._withdrawal(wid)["status"] == "signing"
    assert led.balances(ADMIN)["held_for_withdrawal"] == NANO // 20


def test_provider_withdrawal_view_source_is_hot_wallet():
    amount = NANO // 20
    tc = {"transactions": [{"hash": "bb" * 32, "lt": 9, "aborted": False,
                            "out_msgs": [{"source": HOT_F,
                                          "destination": SENDER_F,
                                          "value": str(amount),
                                          "message_content": {"decoded":
                                                              {"comment": "wd_x"}}}]}]}
    ta = {"transactions": [{"hash": "bb" * 32, "lt": 9, "success": True,
                            "out_msgs": [{"source": {"address": HOT},
                                          "destination": {"address": SENDER_RAW},
                                          "value": amount,
                                          "decoded_body": {"text": "wd_x"}}]}]}
    a = toncenter_withdrawal_view(tc, "wd_x", HOT_F)
    b = tonapi_withdrawal_view(ta, "wd_x", HOT_F)
    assert a == b and a["from_wallet"] == HOT
    tc["transactions"][0]["out_msgs"][0]["source"] = SENDER_F
    assert toncenter_withdrawal_view(tc, "wd_x", HOT_F) is None


def test_schema_v1_migrates_additively(tmp_path):
    path = str(tmp_path / "ledger.db")
    led = UnifiedLedger(path)
    led.conn.execute("DROP INDEX withdrawals_tx_hash_uq")
    led.conn.execute("ALTER TABLE withdrawals DROP COLUMN tx_hash")
    led.conn.execute("ALTER TABLE withdrawals DROP COLUMN expires_at")
    led.conn.execute("PRAGMA user_version=1")
    led.conn.commit()
    led.conn.close()
    reopened = UnifiedLedger(path)
    cols = {r[1] for r in reopened.conn.execute(
        "PRAGMA table_info(withdrawals)")}
    assert {"tx_hash", "expires_at"} <= cols
    assert reopened.conn.execute(
        "PRAGMA user_version").fetchone()[0] == 3
    assert reopened.verify() == []


def test_signer_secret_encrypted_at_rest(tmp_path):
    path = str(tmp_path / "signer-secret.enc")
    store_secret(path, "test-secret-value", "amir-test-password", now=NOW)
    raw = open(path, encoding="utf-8").read()
    assert "test-secret-value" not in raw
    assert stat.S_IMODE(os.stat(path).st_mode) == 0o600
    assert load_secret(path, "amir-test-password") == b"test-secret-value"
    with pytest.raises(SignerError):
        load_secret(path, "wrong-password")
    with pytest.raises(SignerError):  # never silently overwrite the key
        store_secret(path, "other", "amir-test-password", now=NOW)
    signer = EncryptedFileSigner(path, "amir-test-password")
    with pytest.raises(SignerError):  # scaffolding cannot send yet
        signer.sign("wd_x", NANO // 20, SENDER_F)
    mock = MockAutoSigner()
    assert mock.sign("wd_x", NANO // 20, SENDER_F).startswith("mock_auto_sig")
    assert mock.calls == [("wd_x", NANO // 20, SENDER_F)]
