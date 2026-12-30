# -*- coding: utf-8 -*-
"""بکاپ رمزگذاری‌شدهٔ دفتر واحد برای گوشی امیر (فقط تست، بدون پول واقعی).

یک فایل واحد که امیر روی گوشی خودش نگه می‌دارد (تصمیم ۲۰۲۶-۱۲-۳۰):
- رمز را فقط خود امیر تعیین می‌کند؛ این ماژول رمز را نه می‌پرسد نه ذخیره
  می‌کند نه لاگ می‌گیرد. در CLI با getpass از خودش گرفته می‌شود و در
  تست‌ها فقط رمز تستی به کار می‌رود.
- استاندارد همان گاوصندوق امیر: PBKDF2-HMAC-SHA256 با ۶۰۰٬۰۰۰ دور و
  AES-256-GCM (از OpenSSL سیستم، libcrypto؛ بدون وابستگی تازه).
- قبل از رمزگذاری، دفتر با verify() بررسی می‌شود و بکاپ دفتر خراب
  ساخته نمی‌شود (fail-closed). بعد از بازیابی هم دفتر تازه با دروازهٔ
  راه‌اندازی و verify() بررسی می‌شود؛ رمز اشتباه یا فایل دستکاری‌شده
  هیچ فایل نیمه‌کاره‌ای جا نمی‌گذارد.
- بازیابی روی دیتابیس موجود نوشته نمی‌شود؛ مقصد باید تازه/خالی باشد.

قالب فایل (JSON، یک فایل): format/version/created_at/schema_version،
kdf و iterations و salt، cipher و nonce و ciphertext+tag (base64) و
sha256 متن خام برای بررسی دوم بعد از رمزگشایی.
"""
import base64
import ctypes
import ctypes.util
import getpass
import hashlib
import json
import os
import sqlite3
import sys
import time

from unified.core import SCHEMA_VERSION, UnifiedLedger

FORMAT = "avenra-ledger-backup"
VERSION = 1
ITERATIONS = 600_000
SALT_BYTES = 16
NONCE_BYTES = 12
TAG_BYTES = 16
KEY_BYTES = 32


class BackupError(Exception):
    """Stable machine-readable backup failure code."""


# ---------- AES-256-GCM via system OpenSSL (libcrypto EVP) ----------
_lib = None


def _libcrypto():
    global _lib
    if _lib is None:
        name = ctypes.util.find_library("crypto") or "libcrypto.so.3"
        lib = ctypes.CDLL(name)
        vp, ip, cp = ctypes.c_void_p, ctypes.POINTER(ctypes.c_int), ctypes.c_char_p
        lib.EVP_CIPHER_CTX_new.restype = vp
        lib.EVP_aes_256_gcm.restype = vp
        for fn in ("EVP_EncryptInit_ex", "EVP_DecryptInit_ex"):
            getattr(lib, fn).argtypes = [vp, vp, vp, cp, cp]
            getattr(lib, fn).restype = ctypes.c_int
        for fn in ("EVP_EncryptUpdate", "EVP_DecryptUpdate"):
            getattr(lib, fn).argtypes = [vp, vp, ip, cp, ctypes.c_int]
            getattr(lib, fn).restype = ctypes.c_int
        for fn in ("EVP_EncryptFinal_ex", "EVP_DecryptFinal_ex"):
            getattr(lib, fn).argtypes = [vp, vp, ip]
            getattr(lib, fn).restype = ctypes.c_int
        lib.EVP_CIPHER_CTX_ctrl.argtypes = [vp, ctypes.c_int, ctypes.c_int, vp]
        lib.EVP_CIPHER_CTX_ctrl.restype = ctypes.c_int
        lib.EVP_CIPHER_CTX_free.argtypes = [vp]
        _lib = lib
    return _lib


def _evp_gcm(encrypt, key, nonce, data, aad, tag=None):
    lib = _libcrypto()
    ctx = lib.EVP_CIPHER_CTX_new()
    if not ctx:
        raise BackupError("crypto_unavailable")
    try:
        init = lib.EVP_EncryptInit_ex if encrypt else lib.EVP_DecryptInit_ex
        update = lib.EVP_EncryptUpdate if encrypt else lib.EVP_DecryptUpdate
        final = lib.EVP_EncryptFinal_ex if encrypt else lib.EVP_DecryptFinal_ex
        if init(ctx, lib.EVP_aes_256_gcm(), None, None, None) != 1:
            raise BackupError("crypto_init_failed")
        # EVP_CTRL_GCM_SET_IVLEN = 0x9
        if lib.EVP_CIPHER_CTX_ctrl(ctx, 0x9, len(nonce), None) != 1:
            raise BackupError("crypto_iv_failed")
        if init(ctx, None, None, key, nonce) != 1:
            raise BackupError("crypto_key_failed")
        out_len = ctypes.c_int(0)
        if aad:
            if update(ctx, None, ctypes.byref(out_len), aad, len(aad)) != 1:
                raise BackupError("crypto_aad_failed")
        out = ctypes.create_string_buffer(len(data) + TAG_BYTES)
        if update(ctx, out, ctypes.byref(out_len), data, len(data)) != 1:
            raise BackupError("crypto_update_failed")
        total = out_len.value
        if not encrypt:
            # EVP_CTRL_GCM_SET_TAG = 0x11; must be set before Final.
            if lib.EVP_CIPHER_CTX_ctrl(
                    ctx, 0x11, TAG_BYTES,
                    ctypes.create_string_buffer(tag, TAG_BYTES)) != 1:
                raise BackupError("crypto_tag_failed")
        if final(ctx, ctypes.byref(out, total),
                 ctypes.byref(out_len)) != 1:
            raise BackupError("decrypt_failed")  # wrong password / tampered
        total += out_len.value
        if encrypt:
            tag_buf = ctypes.create_string_buffer(TAG_BYTES)
            # EVP_CTRL_GCM_GET_TAG = 0x10
            if lib.EVP_CIPHER_CTX_ctrl(ctx, 0x10, TAG_BYTES, tag_buf) != 1:
                raise BackupError("crypto_tag_failed")
            return out.raw[:total], tag_buf.raw
        return out.raw[:total], None
    finally:
        lib.EVP_CIPHER_CTX_free(ctx)


def _derive_key(password, salt, iterations):
    if isinstance(password, str):
        password = password.encode("utf-8")
    if not password:
        raise BackupError("password_required")
    return hashlib.pbkdf2_hmac("sha256", password, salt, iterations,
                               dklen=KEY_BYTES)


def _aad(created_at):
    return f"{FORMAT}:v{VERSION}:{created_at}".encode("utf-8")


# ---------- export / restore ----------
def export_backup(ledger, password, out_path, now=None):
    """Snapshot the ledger DB, verify it, encrypt it into one file.
    The password is Amir's own; it is never stored or logged here."""
    problems = ledger.verify()
    if problems:
        raise BackupError("ledger_verify_failed: " + "; ".join(problems))
    ledger.conn.commit()
    plaintext = ledger.conn.serialize()  # consistent SQLite snapshot
    created_at = int(time.time()) if now is None else int(now)
    salt = os.urandom(SALT_BYTES)
    nonce = os.urandom(NONCE_BYTES)
    key = _derive_key(password, salt, ITERATIONS)
    ciphertext, tag = _evp_gcm(True, key, nonce, plaintext, _aad(created_at))
    doc = {
        "format": FORMAT,
        "version": VERSION,
        "created_at": created_at,
        "schema_version": SCHEMA_VERSION,
        "kdf": "PBKDF2-HMAC-SHA256",
        "iterations": ITERATIONS,
        "salt": base64.b64encode(salt).decode("ascii"),
        "cipher": "AES-256-GCM",
        "nonce": base64.b64encode(nonce).decode("ascii"),
        "ciphertext": base64.b64encode(ciphertext).decode("ascii"),
        "tag": base64.b64encode(tag).decode("ascii"),
        "plaintext_sha256": hashlib.sha256(plaintext).hexdigest(),
    }
    # Never silently overwrite an existing backup: it may be the only
    # copy. Caller picks a fresh filename (e.g. with date).
    if os.path.exists(out_path):
        raise BackupError("backup_exists")
    tmp_path = f"{out_path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, ensure_ascii=False, indent=1)
        fh.write("\n")
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp_path, out_path)
    return {"path": out_path, "created_at": created_at,
            "bytes": os.path.getsize(out_path)}


def restore_backup(backup_path, password, dest_db_path):
    """Decrypt into a FRESH database file and verify it clean.
    Refuses to overwrite an existing database; a wrong password or a
    tampered file leaves no partial database behind."""
    if os.path.exists(dest_db_path) and os.path.getsize(dest_db_path) > 0:
        raise BackupError("destination_exists")
    try:
        with open(backup_path, encoding="utf-8") as fh:
            doc = json.load(fh)
    except (ValueError, UnicodeDecodeError):
        raise BackupError("malformed_backup") from None
    if not isinstance(doc, dict):
        raise BackupError("malformed_backup")
    if doc.get("format") != FORMAT or doc.get("version") != VERSION:
        raise BackupError("unknown_backup_format")
    if doc.get("cipher") != "AES-256-GCM" or \
            doc.get("kdf") != "PBKDF2-HMAC-SHA256":
        raise BackupError("unknown_backup_crypto")
    try:
        iterations = int(doc["iterations"])
        created_at = int(doc["created_at"])
        salt = base64.b64decode(doc["salt"], validate=True)
        nonce = base64.b64decode(doc["nonce"], validate=True)
        ciphertext = base64.b64decode(doc["ciphertext"], validate=True)
        tag = base64.b64decode(doc["tag"], validate=True)
    except (KeyError, TypeError, ValueError):
        raise BackupError("malformed_backup") from None
    if iterations < 100_000:
        raise BackupError("kdf_iterations_too_low")
    if iterations > 5_000_000:  # crafted backup must not hang restore
        raise BackupError("kdf_iterations_too_high")
    key = _derive_key(password, salt, iterations)
    plaintext, _ = _evp_gcm(False, key, nonce, ciphertext,
                            _aad(created_at), tag=tag)
    if hashlib.sha256(plaintext).hexdigest() != doc["plaintext_sha256"]:
        raise BackupError("plaintext_hash_mismatch")
    tmp_path = f"{dest_db_path}.restore-tmp"
    try:
        with open(tmp_path, "wb") as fh:
            fh.write(plaintext)
            fh.flush()
            os.fsync(fh.fileno())
        # Startup gate (schema/integrity/FK) + full ledger verification.
        ledger = UnifiedLedger(tmp_path)
        try:
            problems = ledger.verify()
            if problems:
                raise BackupError("restored_verify_failed: " +
                                  "; ".join(problems))
        finally:
            ledger.conn.close()
        os.replace(tmp_path, dest_db_path)
    except BaseException:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)
        raise
    return {"path": dest_db_path, "created_at": created_at,
            "schema_version": doc.get("schema_version")}


def _cli(argv):
    """Amir sets/types the password himself via getpass; never in argv."""
    if len(argv) != 4 or argv[1] not in ("export", "restore"):
        print("usage: python3 -m ledger_backup export <ledger.db> <backup-file>\n"
              "       python3 -m ledger_backup restore <backup-file> <new-ledger.db>",
              file=sys.stderr)
        return 2
    password = getpass.getpass("رمز بکاپ (فقط خودت می‌دانی): ")
    if argv[1] == "export":
        if password != getpass.getpass("تکرار رمز بکاپ: "):
            print("رمزها یکی نیستند؛ بکاپ ساخته نشد.", file=sys.stderr)
            return 1
        ledger = UnifiedLedger(argv[2])
        try:
            info = export_backup(ledger, password, argv[3])
        finally:
            ledger.conn.close()
    else:
        info = restore_backup(argv[2], password, argv[3])
    print(json.dumps(info, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(_cli(sys.argv))
