# -*- coding: utf-8 -*-
"""Automated-signer SCAFFOLDING for the later stage (Amir, 2026-12-30).

Today real withdrawals are manual-signing: Amir sends from the hot-wallet
app himself and the watcher only observes. Later this becomes automatic.
Locked plan for that stage (see AUTO-SIGNER-PLAN-fa.md):

- A SEPARATE signer process/service, never inside the game API or the
  payment bot; it alone can sign, only for admin-approved withdrawals,
  only to the bound wallet, only within caps, with audit + stop switch.
- The hot wallet holds a SMALL balance only; the main funds stay in
  Amir's own wallet and top the hot wallet up manually.
- The secret key/seed is entered by Amir ONLY on the server through the
  setup command below (hidden getpass input). It is NEVER sent in chat,
  never committed to Git/OCTAVA, never logged, and stored only as
  AES-256-GCM ciphertext (PBKDF2-HMAC-SHA256, 600k) with a password Amir
  sets; the file is chmod 600 and never silently overwritten.
- Backup = the encrypted file + password kept separately by Amir.

This module deliberately CANNOT send a real transaction yet:
EncryptedFileSigner.sign() raises until TON transaction construction +
broadcast are implemented and reviewed in that later stage. MockAutoSigner
exists for tests only.
"""
import base64
import getpass
import hashlib
import json
import os
import sys
import time

from unified.core import LedgerError

from ledger_backup import ITERATIONS, _derive_key, _evp_gcm

FORMAT = "avenra-signer-secret"
VERSION = 1


class SignerError(LedgerError):
    pass


def _aad(created_at):
    return f"{FORMAT}:v{VERSION}:{created_at}".encode("utf-8")


def store_secret(path, secret, password, now=None):
    """Encrypt `secret` (str/bytes) to `path`. Never overwrites."""
    if isinstance(secret, str):
        secret = secret.encode("utf-8")
    if not secret:
        raise SignerError("signer_secret_empty")
    if not password:
        raise SignerError("signer_password_required")
    if os.path.exists(path):
        raise SignerError("signer_secret_exists")
    created_at = int(time.time()) if now is None else int(now)
    salt, nonce = os.urandom(16), os.urandom(12)
    key = _derive_key(password, salt, ITERATIONS)
    ciphertext, tag = _evp_gcm(True, key, nonce, secret, _aad(created_at))
    doc = {"format": FORMAT, "version": VERSION, "created_at": created_at,
           "kdf": "PBKDF2-HMAC-SHA256", "iterations": ITERATIONS,
           "salt": base64.b64encode(salt).decode("ascii"),
           "cipher": "AES-256-GCM",
           "nonce": base64.b64encode(nonce).decode("ascii"),
           "ciphertext": base64.b64encode(ciphertext).decode("ascii"),
           "tag": base64.b64encode(tag).decode("ascii"),
           "secret_sha256": hashlib.sha256(secret).hexdigest()}
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = path + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(doc, fh, ensure_ascii=False, indent=1)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
        os.chmod(path, 0o600)
    except BaseException:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise
    return {"path": path, "created_at": created_at}


def load_secret(path, password):
    """Decrypt in memory only. Wrong password/tamper -> SignerError."""
    try:
        with open(path, encoding="utf-8") as fh:
            doc = json.load(fh)
    except (OSError, ValueError, UnicodeDecodeError):
        raise SignerError("signer_secret_malformed") from None
    if not isinstance(doc, dict) or doc.get("format") != FORMAT or \
            doc.get("version") != VERSION or \
            doc.get("cipher") != "AES-256-GCM" or \
            doc.get("kdf") != "PBKDF2-HMAC-SHA256":
        raise SignerError("signer_secret_unknown_format")
    try:
        iterations = int(doc["iterations"])
        if not 100_000 <= iterations <= 5_000_000:
            raise SignerError("signer_secret_bad_kdf")
        salt = base64.b64decode(doc["salt"], validate=True)
        nonce = base64.b64decode(doc["nonce"], validate=True)
        ciphertext = base64.b64decode(doc["ciphertext"], validate=True)
        tag = base64.b64decode(doc["tag"], validate=True)
        created_at = int(doc["created_at"])
    except (KeyError, TypeError, ValueError):
        raise SignerError("signer_secret_malformed") from None
    key = _derive_key(password, salt, iterations)
    try:
        secret, _ = _evp_gcm(False, key, nonce, ciphertext,
                             _aad(created_at), tag=tag)
    except Exception:
        raise SignerError("signer_secret_wrong_password") from None
    if hashlib.sha256(secret).hexdigest() != doc.get("secret_sha256"):
        raise SignerError("signer_secret_tampered")
    return secret


class MockAutoSigner:
    """Tests only. Records calls, never holds a key."""

    def __init__(self, fail=False):
        self.fail = fail
        self.calls = []

    def sign(self, withdrawal_id, amount_nano, destination):
        self.calls.append((withdrawal_id, amount_nano, destination))
        if self.fail:
            raise SignerError("signer_unavailable")
        return f"mock_auto_sig:{withdrawal_id}"


class EncryptedFileSigner:
    """Later-stage signer seam. Loads the encrypted secret into memory
    (password supplied by Amir at service start on the server only) but
    refuses to sign until TON tx construction + broadcast are built and
    reviewed; manual signing stays the live path until then."""

    def __init__(self, path, password):
        self._secret = load_secret(path, password)

    def sign(self, withdrawal_id, amount_nano, destination):
        raise SignerError("auto_signer_not_implemented_yet")


def _cli(argv):
    """Server-only setup. Hidden input; secret/password never printed.

        python3 -m payment_completion.signer setup runtime/signer-secret.enc
        python3 -m payment_completion.signer check runtime/signer-secret.enc
    """
    if len(argv) != 3 or argv[1] not in ("setup", "check"):
        print(__doc__)
        return 2
    path = argv[2]
    if argv[1] == "setup":
        secret = getpass.getpass("Secret key/seed (hidden, server only): ")
        password = getpass.getpass("Encryption password (hidden): ")
        again = getpass.getpass("Encryption password again: ")
        if password != again:
            print("ERROR: passwords do not match; nothing stored.")
            return 2
        try:
            store_secret(path, secret, password)
        except SignerError as exc:
            print(f"ERROR: {exc}")
            return 2
        print(f"Encrypted signer secret stored at {path} (chmod 600). "
              "Keep the password separately; back up the file encrypted.")
        return 0
    password = getpass.getpass("Encryption password (hidden): ")
    try:
        load_secret(path, password)
    except SignerError as exc:
        print(f"ERROR: {exc}")
        return 2
    print("Signer secret decrypts correctly (value not shown).")
    return 0


if __name__ == "__main__":
    raise SystemExit(_cli(sys.argv))
