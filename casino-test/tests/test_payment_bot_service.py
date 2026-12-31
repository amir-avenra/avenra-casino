# -*- coding: utf-8 -*-
"""سرویس ربات پرداخت @Botsaz_yeah_bot — polling و تأیید دومرحله‌ای مدیر،
intent واریز + مانیفست تونل موقت. تلگرام فقط mock است؛ توکن واقعی نیست
و هیچ تراکنش/پول واقعی جابه‌جا نمی‌شود."""
import pytest

from payment_bot.service import (NOT_ADMIN_TOAST, STALE_TOAST,
                                 PaymentBotService, build_service_from_env,
                                 parse_amount_nano)
from unified.core import NANO, LedgerError, UnifiedLedger

ADMIN = 704758220
USER = 111
WALLET = "MOCK_ADMIN_WALLET"
NOW = 1_700_000_000
ENV = {"PAYMENT_BOT_USERNAME": "@Botsaz_yeah_bot",
       "CASINO_PUBLIC_BASE_URL": "https://temp-tunnel.trycloudflare.com"}


class MockTelegram:
    """Bot API mock: send/edit + getUpdates/answerCallbackQuery."""

    def __init__(self):
        self.sent = []    # (chat_id, text, message_id, buttons)
        self.edited = []  # (chat_id, message_id, text, buttons)
        self.toasts = []  # (callback_id, text)
        self.updates = []
        self.next_id = 1

    def send_message(self, chat_id, text, buttons=None):
        message_id = self.next_id
        self.next_id += 1
        self.sent.append((chat_id, text, message_id, buttons))
        return message_id

    def edit_message_text(self, chat_id, message_id, text, buttons=None):
        self.edited.append((chat_id, message_id, text, buttons))
        return message_id

    def get_updates(self, offset=None, timeout=0):
        out = [u for u in self.updates
               if offset is None or u["update_id"] >= offset]
        return out

    def answer_callback_query(self, callback_id, text=None):
        self.toasts.append((callback_id, text))
        return True

    def to(self, chat_id):
        return [s for s in self.sent if s[0] == chat_id]

    def last_buttons(self, chat_id):
        msgs = [s for s in self.to(chat_id) if s[3]]
        assert msgs, "button message missing"
        return msgs[-1][3][0], msgs[-1][2]


@pytest.fixture
def env():
    ledger = UnifiedLedger(clock=lambda: NOW)
    ledger.bind_wallet(ADMIN, WALLET, now=NOW)
    telegram = MockTelegram()
    service = PaymentBotService(ledger, telegram, admin_id=ADMIN, env=ENV,
                                clock=lambda: NOW)
    return ledger, telegram, service


def _msg(text, user_id=ADMIN, chat_id=None, update_id=1):
    return {"update_id": update_id,
            "message": {"text": text, "chat": {"id": chat_id or user_id},
                        "from": {"id": user_id}}}


def _callback(data, user_id=ADMIN, chat_id=ADMIN, message_id=1,
              callback_id="cb1", update_id=2):
    return {"update_id": update_id,
            "callback_query": {"id": callback_id, "data": data,
                               "from": {"id": user_id},
                               "message": {"chat": {"id": chat_id},
                                           "message_id": message_id}}}


def _fund(ledger, service):
    intent = service.flow.full_mock_deposit(ADMIN, NANO, "dep-fund",
                                            "tx-fund", now=NOW)
    assert intent["status"] == "confirmed"


def test_start_status_manifest_admin_persian(env):
    _ledger, telegram, service = env
    service.handle_update(_msg("/start"), now=NOW)
    service.handle_update(_msg("/status", update_id=2), now=NOW)
    service.handle_update(_msg("/manifest", update_id=3), now=NOW)
    texts = [s[1] for s in telegram.to(ADMIN)]
    assert any("فرمان‌های تو" in t for t in texts)
    assert any("در انتظار تأیید: 0" in t for t in texts)
    assert any("https://temp-tunnel.trycloudflare.com"
               "/tonconnect-manifest.json" in t for t in texts)


def test_non_admin_cannot_touch_admin_or_queue(env):
    ledger, telegram, service = env
    _fund(ledger, service)
    before = ledger.balances(ADMIN)
    result = service.handle_update(
        _msg("/withdraw 0.5", user_id=USER), now=NOW)
    assert result["moved"] is False  # no wallet/balance of his own yet
    assert ledger.balances(ADMIN) == before
    assert service.queue.pending_queue() == []
    service.handle_update(_msg("/queue", user_id=USER), now=NOW)
    assert any("فقط برای مدیر" in s[1] for s in telegram.to(USER))


def test_deposit_command_creates_intent_no_credit(env):
    ledger, telegram, service = env
    service.handle_update(_msg("/deposit 0.1"), now=NOW)
    intents = [dict(r) for r in ledger.conn.execute(
        "SELECT * FROM deposit_intents")]
    assert len(intents) == 1
    assert intents[0]["amount_nano"] == NANO // 10
    assert intents[0]["status"] == "created"
    # No watcher observation = no credit, ever.
    assert ledger.balances(ADMIN)["available"] == 0
    assert any("هیچ تراکنش واقعی ارسال نشد" in s[1]
               for s in telegram.to(ADMIN))
    assert ledger.verify() == []


def test_two_step_approval_mock_settle(env):
    ledger, telegram, service = env
    _fund(ledger, service)
    telegram.sent.clear(); telegram.edited.clear()
    service.handle_update(_msg("/withdraw 0.5"), now=NOW)
    assert ledger.balances(ADMIN)["held_for_withdrawal"] == NANO // 2
    # Step 1 buttons are review-only.
    (review_btn, _reject_btn), admin_msg = telegram.last_buttons(ADMIN)
    assert review_btn["callback_data"].startswith("rv:approve:")
    result = service.handle_update(
        _callback(review_btn["callback_data"], message_id=admin_msg), now=NOW)
    assert result["moved"] is False
    assert ledger.balances(ADMIN)["held_for_withdrawal"] == NANO // 2
    # Step 2 confirm executes + mock settle.
    (confirm_btn, _cancel_btn), confirm_msg = telegram.last_buttons(ADMIN)
    assert confirm_btn["callback_data"].startswith("cf:approve:")
    result = service.handle_update(
        _callback(confirm_btn["callback_data"], message_id=confirm_msg,
                  callback_id="cb2", update_id=3), now=NOW)
    assert result["moved"] is True and result["status"] == "confirmed"
    assert ledger.balances(ADMIN) == {
        "available": NANO // 2, "held_for_game": 0,
        "held_for_withdrawal": 0}
    assert any("انجام شد" in s[1] for s in telegram.to(ADMIN))
    # Replay of the same confirm button moves nothing again.
    again = service.handle_update(
        _callback(confirm_btn["callback_data"], message_id=confirm_msg,
                  callback_id="cb3", update_id=4), now=NOW)
    assert again == {"toast": STALE_TOAST, "moved": False}
    assert ledger.balances(ADMIN)["available"] == NANO // 2
    assert ledger.verify() == []


def test_reject_two_step_returns_held(env):
    ledger, telegram, service = env
    _fund(ledger, service)
    telegram.sent.clear(); telegram.edited.clear()
    service.handle_update(_msg("/withdraw 0.5"), now=NOW)
    (_approve_btn, reject_btn), admin_msg = telegram.last_buttons(ADMIN)
    service.handle_update(
        _callback(reject_btn["callback_data"], message_id=admin_msg), now=NOW)
    (confirm_btn, _cancel_btn), confirm_msg = telegram.last_buttons(ADMIN)
    result = service.handle_update(
        _callback(confirm_btn["callback_data"], message_id=confirm_msg,
                  callback_id="cb2", update_id=3), now=NOW)
    assert result["status"] == "rejected"
    assert ledger.balances(ADMIN)["available"] == NANO
    assert ledger.balances(ADMIN)["held_for_withdrawal"] == 0
    assert ledger.verify() == []


def test_non_admin_and_forged_callbacks_move_nothing(env):
    ledger, telegram, service = env
    _fund(ledger, service)
    telegram.sent.clear(); telegram.edited.clear()
    service.handle_update(_msg("/withdraw 0.5"), now=NOW)
    (review_btn, _r), admin_msg = telegram.last_buttons(ADMIN)
    result = service.handle_update(
        _callback(review_btn["callback_data"], user_id=USER,
                  message_id=admin_msg), now=NOW)
    assert result == {"toast": NOT_ADMIN_TOAST, "moved": False}
    forged = service.handle_update(
        _callback("cf:approve:forged-nonce", message_id=admin_msg,
                  callback_id="cb9", update_id=9), now=NOW)
    assert forged == {"toast": STALE_TOAST, "moved": False}
    assert ledger.balances(ADMIN)["held_for_withdrawal"] == NANO // 2
    assert len(service.queue.pending_queue()) == 1


def test_cancel_burns_confirm_nonce(env):
    ledger, telegram, service = env
    _fund(ledger, service)
    telegram.sent.clear(); telegram.edited.clear()
    service.handle_update(_msg("/withdraw 0.5"), now=NOW)
    (review_btn, _r), admin_msg = telegram.last_buttons(ADMIN)
    service.handle_update(
        _callback(review_btn["callback_data"], message_id=admin_msg), now=NOW)
    (confirm_btn, cancel_btn), confirm_msg = telegram.last_buttons(ADMIN)
    service.handle_update(
        _callback(cancel_btn["callback_data"], message_id=confirm_msg,
                  callback_id="cb2", update_id=3), now=NOW)
    result = service.handle_update(
        _callback(confirm_btn["callback_data"], message_id=confirm_msg,
                  callback_id="cb3", update_id=4), now=NOW)
    assert result == {"toast": STALE_TOAST, "moved": False}
    assert ledger.balances(ADMIN)["held_for_withdrawal"] == NANO // 2


def test_poll_once_advances_offset_and_dispatches(env):
    _ledger, telegram, service = env
    telegram.updates = [_msg("/start", update_id=10),
                        _msg("/queue", update_id=11)]
    handled = service.poll_once(now=NOW)
    assert len(handled) == 2
    assert service._offset == 12
    # Second poll with the new offset replays nothing.
    assert service.poll_once(now=NOW) == []


def test_amount_parser_integer_nano_only():
    assert parse_amount_nano("0.1") == NANO // 10
    assert parse_amount_nano("1") == NANO
    assert parse_amount_nano("0,5") == NANO // 2
    for bad in ("", "abc", "1.2.3", "-1", "0", "0.0000000001"):
        with pytest.raises(LedgerError):
            parse_amount_nano(bad)


def test_factory_fail_closed_without_flag_or_token():
    with pytest.raises(LedgerError):
        build_service_from_env({})
    with pytest.raises(LedgerError):
        build_service_from_env({"PAYMENT_BOT_TEST": "1"})
    with pytest.raises(LedgerError):
        build_service_from_env({"PAYMENT_BOT_TOKEN": "mock-token"})


# --- 2026-12-30: bot not answering (old bot-builder webhook / silent 409) ---
from payment_bot.sender import BotTransientError
from payment_bot.service import TelegramApiClient, preflight


class _PreflightTransport:
    def __init__(self, username="Botsaz_yeah_bot", webhook_url=""):
        self.username = username
        self.webhook_url = webhook_url

    def get_me(self):
        return {"username": self.username}

    def get_webhook_info(self):
        return {"url": self.webhook_url, "pending_update_count": 3}


def test_preflight_ok_without_webhook():
    me = preflight(_PreflightTransport(), "@Botsaz_yeah_bot")
    assert me["username"] == "Botsaz_yeah_bot"


def test_preflight_webhook_active_fails_closed_without_url_leak():
    transport = _PreflightTransport(
        webhook_url="https://builder.example/secret-path")
    try:
        preflight(transport, "@Botsaz_yeah_bot")
        raise AssertionError("expected LedgerError")
    except LedgerError as exc:
        assert "payment_bot_webhook_active" in str(exc)
        assert "secret-path" not in str(exc)


def test_preflight_username_mismatch_fails_closed():
    try:
        preflight(_PreflightTransport(username="black_membergir_bot"),
                  "@Botsaz_yeah_bot")
        raise AssertionError("expected LedgerError")
    except LedgerError as exc:
        assert "payment_bot_username_mismatch" in str(exc)


def test_poll_409_is_logged_not_silent(env):
    _ledger, telegram, service = env

    def conflict(offset=None, timeout=0):
        raise BotTransientError("bot_api_getUpdates_failed", status_code=409)

    telegram.get_updates = conflict
    sleeps = []
    import contextlib, io
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        service.run_forever(sleep=sleeps.append, iterations=2)
    out = buf.getvalue()
    assert "409" in out and "webhook" in out
    assert sleeps == [3, 6]  # backoff, not a tight silent loop


def test_get_updates_http_timeout_outlives_long_poll():
    client = TelegramApiClient("mock-token")
    seen = {}

    def fake_call(method, params, timeout_s=None):
        seen.update(method=method, timeout_s=timeout_s)
        return []

    client.call_result = fake_call
    client.get_updates(timeout=25)
    assert seen == {"method": "getUpdates", "timeout_s": 35}


def test_factory_empty_admin_id_defaults_to_amir(tmp_path):
    service = build_service_from_env({
        "PAYMENT_BOT_TEST": "1", "PAYMENT_BOT_TOKEN": "mock-token",
        "PAYMENT_ADMIN_ID": "", "PAYMENT_BOT_USERNAME": "",
        "CASINO_LEDGER_TEST_DB": str(tmp_path / "ledger.db"),
        "PAYMENT_BOT_STATE_DIR": str(tmp_path / "state")})
    assert service.admin_id == ADMIN
    assert service.env["PAYMENT_BOT_USERNAME"] == "@Botsaz_yeah_bot"


def test_seed_funding_does_not_consume_daily_deposit_cap(env):
    """رگرسیون ۲۰۲۶-۱۲-۳۰: شارژ اولیهٔ $3 تستی (سه واریز mock یک‌واحدی
    phone-test-fund-*) سقف روزانهٔ کاربر را پر می‌کرد و اولین /deposit 0.1
    با user_daily_cap رد می‌شد."""
    ledger, telegram, service = env
    for i in (1, 2, 3):
        intent = ledger.create_deposit_intent(
            ADMIN, NANO, f"phone-test-fund-{ADMIN}-{i}", now=NOW)
        ledger.mark_submitted(ADMIN, intent["correlation_id"], now=NOW)
        view = {"tx_hash": f"mocktx-phone-test-fund-{ADMIN}-{i}",
                "amount_nano": NANO, "from_wallet": WALLET,
                "to_wallet": intent["destination"], "final": True}
        assert ledger.observe_deposit(
            intent["correlation_id"], view, dict(view),
            now=NOW)["status"] == "confirmed"
    service.handle_command("/deposit 0.1", ADMIN, ADMIN, now=NOW)
    assert any("واریز تستی ساخته شد" in m[1] for m in telegram.sent)


def test_daily_cap_error_is_persian_not_raw_code(env):
    ledger, telegram, service = env
    for i in (1, 2, 3):  # واریزهای واقعی کاربر: سقف ۳ پر می‌شود
        ledger.create_deposit_intent(ADMIN, NANO, f"real-{i}", now=NOW)
    service.handle_command("/deposit 0.1", ADMIN, ADMIN, now=NOW)
    texts = [m[1] for m in telegram.sent]
    assert any("سقف روزانه" in t for t in texts)
    assert not any("user_daily_cap" in t for t in texts)


def test_deposit_withdraw_no_duplicate_user_message(env):
    ledger, telegram, service = env
    _fund(ledger, service)
    telegram.sent.clear()
    service.handle_update(_msg("/deposit 0.1"), now=NOW)
    dep = [s for s in telegram.to(ADMIN) if "واریز" in s[1]]
    assert len(dep) == 1, dep
    telegram.sent.clear()
    service.handle_update(_msg("/withdraw 0.1", update_id=2), now=NOW)
    user_msgs = [s for s in telegram.to(ADMIN)
                 if "برداشت در انتظار تأیید" in s[1]
                 and "مرحلهٔ ۱" not in s[1]]
    assert len(user_msgs) == 1, user_msgs
    # پیام بازبینی مدیر همچنان می‌آید.
    assert any("مرحلهٔ ۱ از ۲" in s[1] for s in telegram.to(ADMIN))
