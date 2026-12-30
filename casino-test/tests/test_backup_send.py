# -*- coding: utf-8 -*-
"""ارسال بکاپ رمزنگاری‌شده به مدیر در ربات پرداخت (امیر ۲۰۲۶-۱۲-۳۰):
/backup فقط مدیر + ارسال دوره‌ای خودکار (BACKUP_SEND_HOURS، پیش‌فرض
روزانه). فقط فایل رمزنگاری‌شده؛ رمز هرگز ارسال نمی‌شود. تلگرام mock."""
import json
import os
from unittest import mock

import backup_ledger
from payment_bot.sender import BotApiTransport
from payment_bot.service import PaymentBotService
from unified.core import UnifiedLedger

ADMIN = 704758220
USER = 111
NOW = 1_700_000_000


class MockTelegram:
    def __init__(self):
        self.sent = []
        self.documents = []  # (chat_id, path, caption)
        self.next_id = 1

    def send_message(self, chat_id, text, buttons=None):
        self.sent.append((chat_id, text))
        self.next_id += 1
        return self.next_id

    def edit_message_text(self, chat_id, message_id, text, buttons=None):
        return message_id

    def send_document(self, chat_id, file_path, caption=None, filename=None):
        assert os.path.exists(file_path)
        self.documents.append((chat_id, file_path, caption))
        self.next_id += 1
        return self.next_id

    def get_updates(self, offset=None, timeout=0):
        return []

    def answer_callback_query(self, callback_id, text=None):
        return True


def _encrypted_file(tmp_path, name="ledger-backup-20231214-221320.json"):
    path = tmp_path / name
    path.write_text(json.dumps({
        "format": "avenra-ledger-backup", "version": 1,
        "created_at": NOW, "salt": "c2FsdA==", "nonce": "bm9uY2U=",
        "ciphertext": "Y2lwaGVy", "tag": "dGFn"}), encoding="utf-8")
    return str(path)


def _service(tmp_path, telegram, create, env=None, periodic=False):
    return PaymentBotService(
        UnifiedLedger(clock=lambda: NOW), telegram, admin_id=ADMIN,
        env=env or {}, clock=lambda: NOW, backup_periodic=periodic,
        backup_create=create, backup_dir=str(tmp_path),
        backup_state_path=str(tmp_path / "backup-send.json"))


def test_backup_command_admin_only_sends_encrypted_document(tmp_path):
    telegram = MockTelegram()
    path = _encrypted_file(tmp_path)
    service = _service(tmp_path, telegram, lambda now: path)
    out = service.handle_command("/backup", ADMIN, ADMIN, now=NOW)
    assert out["sent"] is True and out["file"] == os.path.basename(path)
    assert len(telegram.documents) == 1
    chat_id, sent_path, caption = telegram.documents[0]
    assert chat_id == ADMIN and sent_path == path
    assert "بکاپ رمزنگاری‌شده" in caption and "KB" in caption
    assert "password" not in caption.lower()
    # non-admin: refused, nothing sent
    out = service.handle_command("/backup", USER, USER, now=NOW)
    assert out["admin"] is False
    assert len(telegram.documents) == 1


def test_backup_command_refuses_plaintext_file(tmp_path):
    telegram = MockTelegram()
    plain = tmp_path / "ledger-backup-plain.json"
    plain.write_text(json.dumps({"balances": {"7": 100}}), encoding="utf-8")
    service = _service(tmp_path, telegram, lambda now: str(plain))
    out = service.handle_command("/backup", ADMIN, ADMIN, now=NOW)
    assert out["sent"] is False
    assert telegram.documents == []


def test_backup_command_falls_back_to_latest(tmp_path):
    telegram = MockTelegram()
    path = _encrypted_file(tmp_path)

    def boom(now):
        raise RuntimeError("backup_password_not_set")

    service = _service(tmp_path, telegram, boom)
    out = service.handle_command("/backup", ADMIN, ADMIN, now=NOW)
    assert out["sent"] is True
    assert "آخرین بکاپ قبلی" in telegram.documents[0][2]


def test_periodic_backup_daily_and_state_persists(tmp_path):
    telegram = MockTelegram()
    path = _encrypted_file(tmp_path)
    service = _service(tmp_path, telegram, lambda now: path,
                       env={"BACKUP_SEND_HOURS": "24"}, periodic=True)
    assert service.maybe_send_periodic_backup(now=NOW)["sent"] is True
    assert service.maybe_send_periodic_backup(now=NOW + 3600) is None
    assert len(telegram.documents) == 1
    # a restarted service reads the same state: no duplicate send
    telegram2 = MockTelegram()
    service2 = _service(tmp_path, telegram2, lambda now: path,
                        env={"BACKUP_SEND_HOURS": "24"}, periodic=True)
    assert service2.maybe_send_periodic_backup(now=NOW + 3600) is None
    assert service2.maybe_send_periodic_backup(
        now=NOW + 24 * 3600)["sent"] is True
    assert telegram2.documents[0][0] == ADMIN


def test_periodic_backup_disabled_and_configurable(tmp_path):
    telegram = MockTelegram()
    path = _encrypted_file(tmp_path)
    off = _service(tmp_path, telegram, lambda now: path,
                   env={"BACKUP_SEND_HOURS": "0"}, periodic=True)
    assert off.maybe_send_periodic_backup(now=NOW) is None
    hourly = _service(tmp_path, telegram, lambda now: path,
                      env={"BACKUP_SEND_HOURS": "1"}, periodic=True)
    assert hourly.maybe_send_periodic_backup(now=NOW)["sent"] is True
    assert hourly.maybe_send_periodic_backup(now=NOW + 1800) is None
    assert hourly.maybe_send_periodic_backup(now=NOW + 3600)["sent"] is True


def test_periodic_backup_failure_backs_off(tmp_path):
    telegram = MockTelegram()

    def boom(now):
        raise RuntimeError("ledger_db_missing")

    service = _service(tmp_path, telegram, boom, periodic=True)
    out = service.maybe_send_periodic_backup(now=NOW)
    assert out["sent"] is False
    assert service.maybe_send_periodic_backup(now=NOW + 60) is None
    assert telegram.documents == []


def test_send_document_multipart(tmp_path):
    path = _encrypted_file(tmp_path)
    captured = {}

    class Resp:
        def read(self):
            return json.dumps(
                {"ok": True, "result": {"message_id": 42}}).encode()

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def fake_urlopen(request, timeout=None):
        captured["url"] = request.full_url
        captured["body"] = request.data
        captured["ctype"] = request.headers.get("Content-type")
        return Resp()

    transport = BotApiTransport("TESTTOKEN")
    with mock.patch("payment_bot.sender.urllib.request.urlopen",
                    fake_urlopen):
        mid = transport.send_document(ADMIN, path, caption="🔐 بکاپ")
    assert mid == 42
    assert captured["url"].endswith("/sendDocument")
    assert "multipart/form-data; boundary=" in captured["ctype"]
    body = captured["body"]
    assert b'name="document"' in body
    assert os.path.basename(path).encode() in body
    assert str(ADMIN).encode() in body
    assert b"TESTTOKEN" not in body


def test_backup_ledger_create_with_paths_and_drill(tmp_path):
    db = str(tmp_path / "ledger.db")
    ledger = UnifiedLedger(db)
    ledger.conn.close()
    pw_file = tmp_path / ".backup-password"
    pw_file.write_text("test-password-123\n", encoding="utf-8")
    out = backup_ledger.create(now=NOW, db_path=db,
                               backup_dir=str(tmp_path / "backups"),
                               password_file=str(pw_file))
    assert backup_ledger.is_encrypted_backup(out)
    assert backup_ledger.latest_backup(str(tmp_path / "backups")) == out
    info = backup_ledger.drill(out, password="test-password-123")
    assert info["drill"] == "ok"
