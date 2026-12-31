"""TON Connect base (TEST/MOCK ONLY): manifest, connect payload, deposit
transaction payload and server-side ton_proof verification + bind_wallet.

No stable domain yet (Amir, 2026-12-30): the manifest works on the
temporary tunnel address. The public base URL comes from ONE config
value — CASINO_PUBLIC_BASE_URL (fallback TELEGRAM_MINI_APP_URL, then
TONCONNECT_DOMAIN) — so when the tunnel address changes, update that
one .env.test value (plus the BotFather menu button) and restart the
test stack; manifest URL, manifest "url", icon and ton_proof domain all
derive from it. No wallet/key lives here; tests use mock keys only. Ed25519 verification prefers an
audited library when one is installed (cryptography, then PyNaCl) and
otherwise falls back to the pure-Python RFC 8032 implementation below,
which the test suite verifies against the official RFC 8032 test vectors.

ton_proof message (TON Connect spec):
  message = "ton-proof-item-v2/" || workchain:int32le || address_hash:32
            || domain_len:uint32le || domain || timestamp:uint64le || payload
  signed  = sha256(0xffff || "ton-connect" || sha256(message))
The payload is our one-time nonce; verification checks signature, domain,
timestamp window and nonce single-use, then binds via ledger.bind_wallet
(one wallet = one user stays enforced by the ledger).
"""
import base64
import hashlib
import json
import os
import secrets
import struct
import time

from .state import StateError
from .ton_cell import comment_payload_b64

from unified.core import LedgerError

# --- Ed25519 (RFC 8032, pure python; verify + mock signing for tests) ---
_Q = 2 ** 255 - 19
_L = 2 ** 252 + 27742317777372353535851937790883648493
_D = (-121665 * pow(121666, _Q - 2, _Q)) % _Q
_I = pow(2, (_Q - 1) // 4, _Q)


def _xrecover(y):
    xx = (y * y - 1) * pow(_D * y * y + 1, _Q - 2, _Q) % _Q
    x = pow(xx, (_Q + 3) // 8, _Q)
    if (x * x - xx) % _Q != 0:
        x = (x * _I) % _Q
    if x % 2 != 0:
        x = _Q - x
    return x


_BY = (4 * pow(5, _Q - 2, _Q)) % _Q
_B = (_xrecover(_BY), _BY)


def _edwards(P, Q):
    x1, y1 = P
    x2, y2 = Q
    denom = pow(1 + _D * x1 * x2 * y1 * y2, _Q - 2, _Q)
    x3 = (x1 * y2 + x2 * y1) * denom % _Q
    denom = pow(1 - _D * x1 * x2 * y1 * y2, _Q - 2, _Q)
    y3 = (y1 * y2 + x1 * x2) * denom % _Q
    return x3, y3


def _scalarmult(P, e):
    if e == 0:
        return 0, 1
    Q = _scalarmult(P, e // 2)
    Q = _edwards(Q, Q)
    if e & 1:
        Q = _edwards(Q, P)
    return Q


def _encode_point(P):
    x, y = P
    bits = [(y >> i) & 1 for i in range(255)] + [x & 1]
    return bytes(sum(bits[i * 8 + j] << j for j in range(8))
                 for i in range(32))


def _decode_point(data):
    if len(data) != 32:
        raise ValueError("bad_point")
    y = int.from_bytes(data, "little") & ((1 << 255) - 1)
    sign = (data[31] >> 7) & 1
    if y >= _Q:
        raise ValueError("bad_point")
    x = _xrecover(y)
    if x & 1 != sign:
        x = _Q - x
    return x, y


def _hint(data):
    return int.from_bytes(hashlib.sha512(data).digest(), "little")


def _audited_verify(public_key, message, signature):
    """True/False via an audited library, or None if none is installed."""
    try:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import \
            Ed25519PublicKey
        from cryptography.exceptions import InvalidSignature
        try:
            Ed25519PublicKey.from_public_bytes(public_key).verify(
                signature, message)
            return True
        except InvalidSignature:
            return False
    except ImportError:
        pass
    try:
        import nacl.signing
        import nacl.exceptions
        try:
            nacl.signing.VerifyKey(public_key).verify(message, signature)
            return True
        except nacl.exceptions.BadSignatureError:
            return False
    except ImportError:
        return None


def ed25519_verify(public_key, message, signature):
    if len(public_key) != 32 or len(signature) != 64:
        return False
    audited = _audited_verify(public_key, message, signature)
    if audited is not None:
        return audited
    try:
        R = _decode_point(signature[:32])
        A = _decode_point(public_key)
        S = int.from_bytes(signature[32:], "little")
        if S >= _L:
            return False
        h = _hint(signature[:32] + public_key + message) % _L
        return _scalarmult(_B, S) == _edwards(R, _scalarmult(A, h))
    except Exception:
        return False


def mock_keypair(seed=b"mock-seed-do-not-use"):
    """TEST ONLY deterministic keypair. Never a real wallet key."""
    h = hashlib.sha512(seed).digest()
    a = int.from_bytes(h[:32], "little")
    a &= (1 << 254) - 8
    a |= 1 << 254
    public = _encode_point(_scalarmult(_B, a))
    return seed, public


def mock_sign(seed, message):
    """TEST ONLY signing with a mock seed (see mock_keypair)."""
    h = hashlib.sha512(seed).digest()
    a = int.from_bytes(h[:32], "little")
    a &= (1 << 254) - 8
    a |= 1 << 254
    _, public = mock_keypair(seed)
    r = _hint(h[32:] + message) % _L
    R = _encode_point(_scalarmult(_B, r))
    S = (r + _hint(R + public + message) * a) % _L
    return R + S.to_bytes(32, "little")


# --- address parsing (raw "wc:hex" and friendly base64url) ---
def parse_address(address):
    """Returns (workchain:int, hash:bytes32). Raises LedgerError."""
    try:
        if ":" in address:
            wc, hexpart = address.split(":", 1)
            raw = bytes.fromhex(hexpart)
            if len(raw) != 32:
                raise ValueError
            return int(wc), raw
        padded = address + "=" * (-len(address) % 4)
        raw = base64.urlsafe_b64decode(padded)
        if len(raw) != 36:
            raise ValueError
        workchain = struct.unpack(">b", raw[1:2])[0]
        return workchain, raw[2:34]
    except Exception as exc:
        raise LedgerError("bad_wallet_address") from exc


# --- manifest / payloads ---
def public_base_url(env=None):
    """Configured public base URL (temporary tunnel for now), or None.

    Single source: CASINO_PUBLIC_BASE_URL, fallback TELEGRAM_MINI_APP_URL
    (the same tunnel link set in BotFather), then TONCONNECT_DOMAIN.
    Tunnel change = update that one value + BotFather menu, restart.
    """
    env = os.environ if env is None else env
    base = (env.get("CASINO_PUBLIC_BASE_URL")
            or env.get("TELEGRAM_MINI_APP_URL") or "").strip().rstrip("/")
    if not base and env.get("TONCONNECT_DOMAIN"):
        base = "https://" + env["TONCONNECT_DOMAIN"].strip().strip("/")
    if not base:
        return None
    if not (base.startswith("https://")
            or base.startswith("http://127.0.0.1")
            or base.startswith("http://localhost")):
        raise LedgerError("public_base_url_must_be_https")
    return base


def manifest_url(env=None):
    base = public_base_url(env)
    if not base:
        raise LedgerError("tonconnect_domain_not_configured")
    return base + "/tonconnect-manifest.json"


def tonconnect_domain(env=None):
    """Host part of the public base URL, for ton_proof verification."""
    base = public_base_url(env)
    if not base:
        raise LedgerError("tonconnect_domain_not_configured")
    return base.split("://", 1)[1].split("/", 1)[0]


def build_manifest(env=None):
    env = os.environ if env is None else env
    base = public_base_url(env)
    if not base:
        raise LedgerError("tonconnect_domain_not_configured")
    manifest = {"url": base,
                "name": env.get("TONCONNECT_APP_NAME", "Casino Test"),
                "iconUrl": env.get("TONCONNECT_ICON_URL")
                or base + "/art-omerta-v1/hero-penthouse.webp"}
    if env.get("TONCONNECT_TERMS_URL"):
        manifest["termsOfUseUrl"] = env["TONCONNECT_TERMS_URL"]
    if env.get("TONCONNECT_PRIVACY_URL"):
        manifest["privacyPolicyUrl"] = env["TONCONNECT_PRIVACY_URL"]
    return manifest


class NonceStore:
    """One-time ton_proof nonces with expiry. With `path` set, issued
    nonces persist on disk (atomic JSON) so a restart cannot resurrect a
    consumed nonce or forget an issued one; a corrupt file fails closed
    with StateError. Without a path it stays in-memory (tests)."""

    def __init__(self, ttl=600, clock=None, path=None):
        self.ttl = ttl
        self.clock = clock or (lambda: int(time.time()))
        self.path = path
        self._issued = {}
        if path and os.path.exists(path):
            try:
                with open(path, encoding="utf-8") as fh:
                    loaded = json.load(fh)
                self._issued = {k: (v[0], v[1]) for k, v in loaded.items()}
            except Exception as exc:
                raise StateError("nonce_store_corrupt") from exc

    def _save(self):
        if not self.path:
            return
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(self._issued, fh, sort_keys=True)
        os.replace(tmp, self.path)

    def issue(self, user_id, now=None):
        now = self.clock() if now is None else now
        nonce = secrets.token_urlsafe(24)
        self._issued[nonce] = (user_id, now + self.ttl)
        self._save()
        return nonce

    def consume(self, nonce, user_id, now=None):
        now = self.clock() if now is None else now
        entry = self._issued.pop(nonce, None)  # single use, win or lose
        self._save()
        if entry is None:
            raise LedgerError("ton_proof_nonce_unknown_or_reused")
        owner, expires = entry
        if owner != user_id:
            raise LedgerError("ton_proof_nonce_wrong_user")
        if now > expires:
            raise LedgerError("ton_proof_nonce_expired")


def connect_payload(nonce):
    """Items requested from the wallet at connect time."""
    return {"items": [{"name": "ton_addr"},
                      {"name": "ton_proof", "payload": nonce}]}


def deposit_tx_payload(intent, valid_until):
    """TON Connect sendTransaction request for a deposit intent. Amount is
    integer nano as string; the comment (= correlation_id) is encoded as a
    TON cell (0x00000000 prefix, snake-chained) serialized to a base64 BoC
    in "payload", exactly what the wallet expects; "comment" is kept for
    display/debugging only."""
    if type(intent["amount_nano"]) is not int:
        raise LedgerError("amount_must_be_positive_int_nano")
    out = {"validUntil": int(valid_until), "network": "-239",
            "messages": [{"address": intent["destination"],
                          "amount": str(intent["amount_nano"]),
                          "payload": comment_payload_b64(
                              intent["correlation_id"])}]}
    if intent.get("wallet_address"):
        try:
            wc, h = parse_address(intent["wallet_address"])
            out["from"] = f"{wc}:{h.hex()}"
        except LedgerError:
            pass  # mock wallet in tests; real bound wallet always parses
    return out


def proof_message(address, domain, timestamp, payload):
    workchain, addr_hash = parse_address(address)
    domain_b = domain.encode()
    message = (b"ton-proof-item-v2/" + struct.pack("<i", workchain)
               + addr_hash + struct.pack("<I", len(domain_b)) + domain_b
               + struct.pack("<Q", int(timestamp)) + payload.encode())
    return hashlib.sha256(b"\xff\xffton-connect"
                          + hashlib.sha256(message).digest()).digest()


class TonProofVerifier:
    def __init__(self, ledger, domain, nonce_store=None, max_age=600,
                 clock=None):
        self.ledger = ledger
        self.domain = domain
        self.nonces = nonce_store or NonceStore(clock=clock)
        self.max_age = max_age
        self.clock = clock or (lambda: int(time.time()))

    def verify_and_bind(self, user_id, address, public_key_hex, proof,
                        now=None):
        """proof: {timestamp, domain, payload(nonce), signature(base64)}.
        On success binds the wallet via ledger.bind_wallet and returns it."""
        now = self.clock() if now is None else now
        if proof.get("domain") != self.domain:
            raise LedgerError("ton_proof_domain_mismatch")
        timestamp = proof.get("timestamp")
        if type(timestamp) is not int or abs(now - timestamp) > self.max_age:
            raise LedgerError("ton_proof_stale")
        self.nonces.consume(proof.get("payload", ""), user_id, now=now)
        try:
            public_key = bytes.fromhex(public_key_hex)
            signature = base64.b64decode(proof.get("signature", ""))
        except Exception as exc:
            raise LedgerError("ton_proof_bad_encoding") from exc
        digest = proof_message(address, self.domain, timestamp,
                               proof["payload"])
        if not ed25519_verify(public_key, digest, signature):
            raise LedgerError("ton_proof_bad_signature")
        self.ledger.bind_wallet(user_id, address, now=now)
        return address
