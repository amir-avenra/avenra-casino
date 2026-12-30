# -*- coding: utf-8 -*-
"""بکاپ رمزنگاری‌شدهٔ دفتر + تمرین بازیابی (تصمیم امیر ۲۰۲۶-۱۲-۳۰).

- رمز را فقط امیر روی سرور با ورودی مخفی تعیین می‌کند؛ هرگز در چت/گیت نیست.
- برای بکاپ زمان‌بندی‌شده، رمز در فایل runtime/.backup-password با دسترسی
  600 روی همان سرور نگه داشته می‌شود (ریسک: صاحب سرور با دسترسی کامل
  می‌تواند آن را ببیند؛ برای همین فایل بکاپ را روی گوشی خودت هم نگه دار).
- هر بکاپ بلافاصله با بازیابی در دیتابیس موقت تمرین می‌شود؛ اگر تمرین
  رد شود، بکاپ معتبر حساب نمی‌شود.
"""
import getpass
import glob
import os
import sys
import tempfile
import time

from ledger_backup import BackupError, export_backup, restore_backup
from unified.core import UnifiedLedger

ROOT = os.path.dirname(os.path.abspath(__file__))
DB = os.path.join(ROOT, "runtime", "ledger.db")
BACKUP_DIR = os.path.join(ROOT, "runtime", "backups")
PASSWORD_FILE = os.path.join(ROOT, "runtime", ".backup-password")
KEEP = 14


def _password(password_file=PASSWORD_FILE):
    if not os.path.exists(password_file):
        raise BackupError("backup_password_not_set")
    with open(password_file, encoding="utf-8") as fh:
        pw = fh.read().strip()
    if not pw:
        raise BackupError("backup_password_not_set")
    return pw


def setup():
    os.makedirs(os.path.dirname(PASSWORD_FILE), exist_ok=True)
    pw = getpass.getpass("رمز بکاپ را تعیین کن (دیده نمی‌شود): ")
    if len(pw) < 8:
        print("رمز حداقل ۸ نویسه باشد؛ تنظیم نشد.", file=sys.stderr); return 1
    if pw != getpass.getpass("تکرار رمز بکاپ: "):
        print("رمزها یکی نیستند؛ تنظیم نشد.", file=sys.stderr); return 1
    fd = os.open(PASSWORD_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(pw + "\n")
    os.chmod(PASSWORD_FILE, 0o600)
    print("رمز بکاپ روی سرور تنظیم شد (فایل 600). حالا بکاپ بگیر: bash backup-ledger.sh")
    return 0


def drill(backup_path, password=None):
    password = password or _password()
    with tempfile.TemporaryDirectory() as td:
        dest = os.path.join(td, "restored.db")
        info = restore_backup(backup_path, password, dest)
        ledger = UnifiedLedger(dest)
        try:
            problems = ledger.verify()
            liabilities = ledger.liabilities()
        finally:
            ledger.conn.close()
    if problems:
        raise BackupError("drill_verify_failed: " + "; ".join(problems))
    return {**info, "liabilities_nano": liabilities, "drill": "ok"}


def latest_backup(backup_dir=BACKUP_DIR):
    files = sorted(glob.glob(os.path.join(backup_dir, "ledger-backup-*.json")))
    return files[-1] if files else None


def is_encrypted_backup(path):
    """فقط فایل بکاپ رمزنگاری‌شدهٔ خودمان برای ارسال مجاز است."""
    try:
        import json as _json
        with open(path, encoding="utf-8") as fh:
            doc = _json.load(fh)
    except Exception:
        return False
    return (doc.get("format") == "avenra-ledger-backup"
            and bool(doc.get("ciphertext")) and bool(doc.get("salt"))
            and "balances" not in doc and "password" not in doc)


def create(now=None, db_path=DB, backup_dir=BACKUP_DIR,
           password_file=PASSWORD_FILE, keep=KEEP):
    now = int(time.time()) if now is None else int(now)
    if not os.path.exists(db_path):
        raise BackupError("ledger_db_missing")
    os.makedirs(backup_dir, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S", time.gmtime(now))
    out = os.path.join(backup_dir, f"ledger-backup-{stamp}.json")
    ledger = UnifiedLedger(db_path)
    try:
        ledger.conn.execute("PRAGMA journal_mode=WAL")
        info = export_backup(ledger, _password(password_file), out, now=now)
    finally:
        ledger.conn.close()
    checked = drill(out, password=_password(password_file))
    # Retention: keep newest KEEP encrypted backups on the server.
    files = sorted(glob.glob(os.path.join(backup_dir, "ledger-backup-*.json")))
    for old in files[:-keep] if keep > 0 else []:
        os.remove(old)
    print(f"✅ بکاپ ساخته و تمرین بازیابی اوکی شد: {out} ({info['bytes']} بایت)")
    print(f"تعهد دفتر هنگام بکاپ: {checked['liabilities_nano']} نانو")
    print("این فایل رمزنگاری‌شده را روی گوشی خودت هم نگه دار.")
    return out


def main(argv):
    cmd = argv[1] if len(argv) > 1 else "create"
    try:
        if cmd == "setup":
            return setup()
        if cmd == "create":
            create(); return 0
        if cmd == "drill":
            files = sorted(glob.glob(os.path.join(BACKUP_DIR, "ledger-backup-*.json")))
            if not files:
                print("بکاپی نیست.", file=sys.stderr); return 1
            print(drill(files[-1])); return 0
    except BackupError as exc:
        print(f"خطای بکاپ: {exc}", file=sys.stderr); return 1
    print("usage: python3 backup_ledger.py setup|create|drill", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
