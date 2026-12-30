# -*- coding: utf-8 -*-
"""ربات پرداخت جدا روی outbox دفتر واحد — جریان کامل واریز/برداشت mock،
دکمهٔ کهنه/تکراری، ۴۰۳ و سقف‌ها. transport فقط mock است؛ توکن واقعی نیست."""
import pytest

from payment_bot.flow import STALE_TOAST, PaymentBotFlow
from unified.core import NANO, LedgerError, UnifiedLedger

USER = 111
ADMIN = 999
WALLET = "MOCK_USER_WALLET"
NOW = 1_700_000_000


class ApiError(Exception):
    def __init__(self, status_code, text):
        super().__init__(text)
        self.status_code = status_code


class MockTransport:
    def __init__(self):
        self.sent = []    # (chat_id, text, message_id, buttons)
        self.edited = []  # (chat_id, message_id, text, buttons)
        self.next_id = 1
        self.blocked_chats = set()  # 403: bot not started / blocked

    def send_message(self, chat_id, text, buttons=None):
        if chat_id in self.blocked_chats:
            raise ApiError(403, "bot was blocked by the user")
        message_id = self.next_id
        self.next_id += 1
        self.sent.append((chat_id, text, message_id, buttons))
        return message_id

    def edit_message_text(self, chat_id, message_id, text, buttons=None):
        if chat_id in self.blocked_chats:
            raise ApiError(403, "bot was blocked by the user")
        self.edited.append((chat_id, message_id, text, buttons))
        return message_id

    def to(self, chat_id):
        return [s for s in self.sent if s[0] == chat_id]

    def edits_to(self, chat_id):
        return [e for e in self.edited if e[0] == chat_id]


@pytest.fixture
def env():
    ledger = UnifiedLedger(clock=lambda: NOW)
    ledger.bind_wallet(USER, WALLET, now=NOW)
    transport = MockTransport()
    flow = PaymentBotFlow(ledger, transport, admin_id=ADMIN,
                          clock=lambda: NOW)
    return ledger, transport, flow


def _fund(flow, cents_units=1):
    return flow.full_mock_deposit(USER, cents_units * NANO, "dep-fund",
                                  "tx-fund", now=NOW)


def _approve_button(transport):
    admin_msgs = transport.to(ADMIN)
    assert admin_msgs and admin_msgs[-1][3], "admin approval buttons missing"
    buttons = admin_msgs[-1][3][0]
    return buttons[0]["callback_data"], buttons[1]["callback_data"], \
        admin_msgs[-1][2]


def test_full_deposit_edits_one_message_final_is_new(env):
    ledger, transport, flow = env
    intent = flow.full_mock_deposit(USER, NANO // 2, "dep-1", "tx-1", now=NOW)
    assert intent["status"] == "confirmed"
    assert ledger.balances(USER)["available"] == NANO // 2
    user_sent = transport.to(USER)
    # created = first status message; awaiting/pending edit it;
    # confirmed (final) is the only new message.
    assert len(user_sent) == 2
    edits = transport.edits_to(USER)
    assert len(edits) == 2
    assert all(e[1] == user_sent[0][2] for e in edits)
    assert "قطعی شد" in user_sent[1][1]
    assert transport.to(ADMIN) == []
    history = ledger.outbox_history(USER)
    assert [h["status"] for h in history] == [
        "created", "awaiting_network", "pending", "confirmed"]
    assert all(h["state"] == "delivered" for h in history)
    assert ledger.verify() == []


def test_full_withdrawal_admin_approve_sign_settle(env):
    ledger, transport, flow = env
    _fund(flow)
    transport.sent.clear(); transport.edited.clear()
    wd = flow.start_withdrawal(USER, NANO // 2, WALLET, "wd-1", now=NOW)
    assert ledger.balances(USER) == {
        "available": NANO // 2, "held_for_game": 0,
        "held_for_withdrawal": NANO // 2}
    approve_cb, _reject_cb, admin_msg_id = _approve_button(transport)
    result = flow.handle_callback(approve_cb, ADMIN, ADMIN, admin_msg_id,
                                  now=NOW)
    assert result["moved"] is True
    wd = flow.advance_withdrawal(wd["withdrawal_id"], now=NOW)
    assert wd["status"] == "confirmed"
    assert ledger.balances(USER)["held_for_withdrawal"] == 0
    assert ledger.balances(USER)["available"] == NANO // 2
    # requested/approved/signing edited one status message; confirmed new.
    user_sent = transport.to(USER)
    assert len(user_sent) == 2
    assert "انجام شد" in user_sent[1][1]
    assert len(transport.edits_to(USER)) == 2
    # Admin message edited to the outcome with buttons removed.
    admin_edits = transport.edits_to(ADMIN)
    assert admin_edits and admin_edits[-1][3] == []
    assert ledger.verify() == []


def test_stale_button_after_other_path_decision_moves_nothing(env):
    ledger, transport, flow = env
    _fund(flow)
    wd = flow.start_withdrawal(USER, NANO // 2, WALLET, "wd-1", now=NOW)
    approve_cb, _reject_cb, admin_msg_id = _approve_button(transport)
    # Decided through another path (admin panel) before the tap.
    ledger.reject_withdrawal(wd["withdrawal_id"], ADMIN, now=NOW)
    before = ledger.balances(USER)
    result = flow.handle_callback(approve_cb, ADMIN, ADMIN, admin_msg_id,
                                  now=NOW)
    assert result == {"toast": STALE_TOAST, "moved": False}
    assert ledger.balances(USER) == before
    assert dict(ledger._withdrawal(wd["withdrawal_id"]))["status"] == "rejected"
    # Stale tap edits the admin message and removes its buttons.
    admin_edits = transport.edits_to(ADMIN)
    assert admin_edits and admin_edits[-1][3] == []
    assert ledger.verify() == []


def test_duplicate_and_sibling_callbacks_move_money_once(env):
    ledger, transport, flow = env
    _fund(flow)
    wd = flow.start_withdrawal(USER, NANO // 2, WALLET, "wd-1", now=NOW)
    approve_cb, reject_cb, admin_msg_id = _approve_button(transport)
    first = flow.handle_callback(approve_cb, ADMIN, ADMIN, admin_msg_id,
                                 now=NOW)
    assert first["moved"] is True
    # Same button again, then the sibling reject button: both stale.
    for cb in (approve_cb, reject_cb):
        again = flow.handle_callback(cb, ADMIN, ADMIN, admin_msg_id, now=NOW)
        assert again == {"toast": STALE_TOAST, "moved": False}
    assert dict(ledger._withdrawal(wd["withdrawal_id"]))["status"] == "approved"
    assert ledger.balances(USER)["held_for_withdrawal"] == NANO // 2
    assert ledger.verify() == []


def test_non_admin_and_forged_callbacks_move_nothing(env):
    ledger, transport, flow = env
    _fund(flow)
    wd = flow.start_withdrawal(USER, NANO // 2, WALLET, "wd-1", now=NOW)
    approve_cb, _reject_cb, admin_msg_id = _approve_button(transport)
    result = flow.handle_callback(approve_cb, USER, ADMIN, admin_msg_id,
                                  now=NOW)
    assert result["moved"] is False
    forged = flow.handle_callback("wd:approve:forged-nonce", ADMIN, ADMIN,
                                  admin_msg_id, now=NOW)
    assert forged == {"toast": STALE_TOAST, "moved": False}
    assert dict(ledger._withdrawal(wd["withdrawal_id"]))["status"] == "requested"
    assert ledger.balances(USER)["held_for_withdrawal"] == NANO // 2
    # The real button still works afterwards.
    ok = flow.handle_callback(approve_cb, ADMIN, ADMIN, admin_msg_id, now=NOW)
    assert ok["moved"] is True


def test_403_user_admin_still_notified_no_retry(env):
    ledger, transport, flow = env
    _fund(flow)
    transport.sent.clear(); transport.edited.clear()
    transport.blocked_chats.add(USER)
    wd = flow.start_withdrawal(USER, NANO // 2, WALLET, "wd-1", now=NOW)
    # User leg 403 (permanent), but the admin approval request arrived.
    assert transport.to(USER) == []
    approve_cb, _reject_cb, admin_msg_id = _approve_button(transport)
    history = ledger.outbox_history(USER)
    requested = [h for h in history if h["status"] == "requested"]
    assert requested and requested[0]["state"] == "failed_permanent"
    assert requested[0]["needs_bot_start"] is True
    attempts = requested[0]["attempts"]
    # Later dispatch never retries the permanent failure.
    flow.dispatch(now=NOW + 100_000)
    requested = [h for h in ledger.outbox_history(USER)
                 if h["status"] == "requested"]
    assert requested[0]["attempts"] == attempts
    # Admin can still decide; money state stays exact.
    result = flow.handle_callback(approve_cb, ADMIN, ADMIN, admin_msg_id,
                                  now=NOW)
    assert result["moved"] is True
    assert ledger.verify() == []


def test_alert_and_switch_go_only_to_admin(env):
    ledger, transport, flow = env
    ledger.emergency_stop(True, ADMIN, now=NOW)
    flow.dispatch(now=NOW)
    assert transport.to(USER) == []
    assert len(transport.to(ADMIN)) == 1  # one emergency-stop notice
    assert ledger.outbox_history(USER) == []


def test_caps_unchanged_through_bot_flow(env):
    ledger, transport, flow = env
    with pytest.raises(LedgerError):
        flow.start_deposit(USER, 2 * NANO, "dep-big", now=NOW)  # per-tx cap 1
    with pytest.raises(LedgerError):
        flow.start_deposit(USER, NANO // 20, "dep-small", now=NOW)  # min 0.1
    assert transport.sent == []


def test_duplicate_deposit_request_credits_once(env):
    ledger, transport, flow = env
    first = flow.full_mock_deposit(USER, NANO // 2, "dep-1", "tx-1", now=NOW)
    again = flow.full_mock_deposit(USER, NANO // 2, "dep-1", "tx-1", now=NOW)
    assert first["correlation_id"] == again["correlation_id"]
    assert ledger.balances(USER)["available"] == NANO // 2
    assert len([s for s in transport.to(USER) if "قطعی شد" in s[1]]) == 1
    assert ledger.verify() == []
