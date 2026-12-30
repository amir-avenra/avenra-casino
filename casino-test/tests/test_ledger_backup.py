# -*- coding: utf-8 -*-
"""بکاپ رمزگذاری‌شدهٔ دفتر: رفت‌وبرگشت، رمز اشتباه، دستکاری، مقصد موجود.
فقط رمز تستی؛ رمز واقعی امیر هرگز در تست/کد نیست."""
import json
import os

import pytest

from ledger_backup import (ITERATIONS, BackupError, export_backup,
                           restore_backup)
from unified.core import NANO, UnifiedLedger

USER = 111
WALLET = "MOCK_USER_WALLET"
NOW = 1_700_000_000
TEST_PASSWORD = "test-only-password-not-amirs"


def _ledger_with_activity():
    ledger = UnifiedLedger(clock=lambda: NOW)
    ledger.bind_wallet(USER, WALLET, now=NOW)
    intent = ledger.create_deposit_intent(USER, NANO, "dep-1", now=NOW)
    ledger.mark_submitted(USER, intent["correlation_id"], now=NOW)
    view = {"tx_hash": "tx-1", "amount_nano": NANO, "from_wallet": WALLET,
            "to_wallet": intent["destination"], "final": True}
    ledger.observe_deposit(intent["correlation_id"], view, dict(view), now=NOW)
    wd = ledger.request_withdrawal(USER, NANO // 4, WALLET, "wd-1", now=NOW)
    return ledger, wd


def test_backup_round_trip_restores_clean_ledger(tmp_path):
    ledger, wd = _ledger_with_activity()
    backup = str(tmp_path / "ledger-backup.json")
    info = export_backup(ledger, TEST_PASSWORD, backup, now=NOW)
    assert info["bytes"] > 0
    doc = json.loads(open(backup, encoding="utf-8").read())
    assert doc["cipher"] == "AES-256-GCM"
    assert doc["kdf"] == "PBKDF2-HMAC-SHA256"
    assert doc["iterations"] == ITERATIONS == 600_000
    assert TEST_PASSWORD not in open(backup, encoding="utf-8").read()

    dest = str(tmp_path / "restored.db")
    restore_backup(backup, TEST_PASSWORD, dest)
    restored = UnifiedLedger(dest, clock=lambda: NOW)
    try:
        assert restored.verify() == []
        assert restored.balances(USER) == ledger.balances(USER)
        row = dict(restored._withdrawal(wd["withdrawal_id"]))
        assert row["status"] == "requested"  # pending withdrawal survives
        assert restored.balances(USER)["held_for_withdrawal"] == NANO // 4
    finally:
        restored.conn.close()


def test_wrong_password_fails_and_leaves_no_file(tmp_path):
    ledger, _wd = _ledger_with_activity()
    backup = str(tmp_path / "ledger-backup.json")
    export_backup(ledger, TEST_PASSWORD, backup, now=NOW)
    dest = str(tmp_path / "restored.db")
    with pytest.raises(BackupError):
        restore_backup(backup, "wrong-test-password", dest)
    assert not os.path.exists(dest)
    assert not os.path.exists(dest + ".restore-tmp")


def test_tampered_backup_fails(tmp_path):
    ledger, _wd = _ledger_with_activity()
    backup = str(tmp_path / "ledger-backup.json")
    export_backup(ledger, TEST_PASSWORD, backup, now=NOW)
    doc = json.loads(open(backup, encoding="utf-8").read())
    raw = bytearray(__import__("base64").b64decode(doc["ciphertext"]))
    raw[0] ^= 1
    doc["ciphertext"] = __import__("base64").b64encode(bytes(raw)).decode()
    open(backup, "w", encoding="utf-8").write(json.dumps(doc))
    dest = str(tmp_path / "restored.db")
    with pytest.raises(BackupError):
        restore_backup(backup, TEST_PASSWORD, dest)
    assert not os.path.exists(dest)


def test_restore_refuses_to_overwrite_existing_db(tmp_path):
    ledger, _wd = _ledger_with_activity()
    backup = str(tmp_path / "ledger-backup.json")
    export_backup(ledger, TEST_PASSWORD, backup, now=NOW)
    dest = str(tmp_path / "existing.db")
    open(dest, "wb").write(b"existing-data")
    with pytest.raises(BackupError):
        restore_backup(backup, TEST_PASSWORD, dest)
    assert open(dest, "rb").read() == b"existing-data"


def test_export_refuses_unverified_ledger(tmp_path):
    ledger, _wd = _ledger_with_activity()
    # Corrupt the balances cache directly: verify() must catch it and
    # export must refuse instead of backing up a broken ledger.
    ledger.conn.execute(
        "UPDATE balances SET available=available+1 WHERE user_id=?", (USER,))
    ledger.conn.commit()
    assert ledger.verify() != []
    with pytest.raises(BackupError):
        export_backup(ledger, TEST_PASSWORD,
                      str(tmp_path / "ledger-backup.json"), now=NOW)


def test_empty_password_refused(tmp_path):
    ledger, _wd = _ledger_with_activity()
    with pytest.raises(BackupError):
        export_backup(ledger, "", str(tmp_path / "b.json"), now=NOW)
