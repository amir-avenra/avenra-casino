# -*- coding: utf-8 -*-
"""Gap-completion tests: provider mapping fixtures (Toncenter/TonAPI),
TON comment cell, RFC 8032 vectors, persistent nonce/admin queue,
initData verification, watcher address-format reconciliation.
Mock fixtures only: no network, no real wallet/key/token."""
import base64
import os

import pytest

from unified.core import NANO, LedgerError, MockSigner, UnifiedLedger
from payment_completion import (AdminApprovalQueue, DepositWatcher,
                                MockRpcSource, TonApiSource, ToncenterSource,
                                WithdrawalWatcher, canonical_address,
                                comment_payload_b64, decode_comment_boc,
                                hot_wallet_from_env, manifest_url,
                                public_base_url, tonconnect_domain,
                                validate_ton_address, verify_init_data)
from payment_completion.providers import (tonapi_deposit_view,
                                          tonapi_withdrawal_view,
                                          toncenter_deposit_view,
                                          toncenter_withdrawal_view)
from payment_completion.rpc import RpcUnavailable
from payment_completion.state import StateError
from payment_completion.telegram_auth import sign_init_data_for_test
from payment_completion.tonconnect import NonceStore, ed25519_verify

NOW = 1_800_000_000
HOT_RAW = "0:" + "cd" * 32
USER_RAW = "0:" + "ab" * 32
AMOUNT = NANO // 2


def friendly(raw, bounceable=True):
    wc, hexpart = raw.split(":")
    body = bytes([0x11 if bounceable else 0x51, int(wc)]) + bytes.fromhex(hexpart)
    crc = 0
    for byte in body:
        crc ^= byte << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if crc & 0x8000 \
                else (crc << 1) & 0xFFFF
    return base64.urlsafe_b64encode(body + crc.to_bytes(2, "big")).decode()


def toncenter_payload(cid, amount=AMOUNT, aborted=False, lt=12345):
    return {"transactions": [{
        "hash": "AA" * 32, "lt": lt, "now": NOW, "aborted": aborted,
        "in_msg": {"source": friendly(USER_RAW),
                   "destination": friendly(HOT_RAW),
                   "value": str(amount),
                   "message_content": {"decoded": {"comment": cid}}},
        "out_msgs": []}]}


def tonapi_payload(cid, amount=AMOUNT, success=True, lt=12345):
    return {"transactions": [{
        "hash": "aa" * 32, "lt": lt, "utime": NOW, "success": success,
        "in_msg": {"source": {"address": USER_RAW},
                   "destination": {"address": HOT_RAW},
                   "value": amount,
                   "decoded_op_name": "text_comment",
                   "decoded_body": {"text": cid}},
        "out_msgs": []}]}


# ---------- provider mapping ----------
def test_provider_mapping_deposit_both_sources_agree():
    a = toncenter_deposit_view(toncenter_payload("dep_x"), "dep_x", HOT_RAW)
    b = tonapi_deposit_view(tonapi_payload("dep_x"), "dep_x", HOT_RAW)
    assert a == b
    assert a["amount_nano"] == AMOUNT and a["final"] is True
    assert a["from_wallet"] == USER_RAW and a["to_wallet"] == HOT_RAW
    # not seen / wrong comment / wrong destination -> None
    assert toncenter_deposit_view(toncenter_payload("dep_y"), "dep_x",
                                  HOT_RAW) is None
    assert tonapi_deposit_view(tonapi_payload("dep_x"), "dep_x",
                               USER_RAW) is None
    # non-final and aborted are never final
    assert toncenter_deposit_view(
        toncenter_payload("dep_x", lt=0), "dep_x", HOT_RAW)["final"] is False
    assert tonapi_deposit_view(
        tonapi_payload("dep_x", success=False), "dep_x",
        HOT_RAW)["final"] is False


def test_provider_mapping_withdrawal_and_bad_amount():
    tc = {"transactions": [{"hash": "bb" * 32, "lt": 9, "aborted": False,
                            "in_msg": {},
                            "out_msgs": [{"destination": friendly(USER_RAW),
                                          "value": str(AMOUNT),
                                          "message_content": {"decoded":
                                                              {"comment": "wd_1"}}}]}]}
    ta = {"transactions": [{"hash": "bb" * 32, "lt": 9, "success": True,
                            "in_msg": {},
                            "out_msgs": [{"destination": {"address": USER_RAW},
                                          "value": AMOUNT,
                                          "decoded_body": {"text": "wd_1"}}]}]}
    assert toncenter_withdrawal_view(tc, "wd_1", HOT_RAW) == \
        tonapi_withdrawal_view(ta, "wd_1", HOT_RAW)
    view = tonapi_withdrawal_view(ta, "wd_1", HOT_RAW)
    assert view["status"] == "confirmed" and view["final"] is True
    ta["transactions"][0]["success"] = False
    assert tonapi_withdrawal_view(ta, "wd_1", HOT_RAW)["status"] == "failed"
    bad = tonapi_payload("dep_x", amount=0.5)  # float nano: reject, never round
    with pytest.raises(RpcUnavailable):
        tonapi_deposit_view(bad, "dep_x", HOT_RAW)


def test_provider_sources_fail_closed_without_env():
    env = {}
    for cls in (ToncenterSource, TonApiSource):
        src = cls("a", env=env)
        with pytest.raises(RpcUnavailable):
            src.deposit_view("dep_x")
        with pytest.raises(RpcUnavailable):
            src.head()


def test_provider_sources_with_fixture_fetcher_credit_once():
    ledger = UnifiedLedger(hot_wallet_balance_nano=100 * NANO,
                           treasury=HOT_RAW)
    ledger.bind_wallet(7, USER_RAW, now=NOW)
    intent = ledger.create_deposit_intent(7, AMOUNT, "r1", now=NOW)
    ledger.mark_submitted(7, intent["correlation_id"], now=NOW)
    cid = intent["correlation_id"]
    env = {"PAYMENT_HOT_WALLET": HOT_RAW}
    a = ToncenterSource("a", env=env, clock=lambda: NOW, fetcher=lambda p:
                        {"last": {"seqno": 10}} if "masterchain" in p
                        else toncenter_payload(cid))
    b = TonApiSource("b", env=env, clock=lambda: NOW, fetcher=lambda p:
                     {"seqno": 10} if "masterchain" in p
                     else tonapi_payload(cid))
    watcher = DepositWatcher(ledger, a, b)
    events = watcher.poll_once(now=NOW)
    assert events[-1]["status"] == "confirmed"
    assert ledger.balances(7)["available"] == AMOUNT
    watcher.poll_once(now=NOW)  # replay: no double credit
    assert ledger.balances(7)["available"] == AMOUNT


def test_watcher_reconciles_friendly_vs_raw_no_dispute():
    ledger = UnifiedLedger(hot_wallet_balance_nano=100 * NANO,
                           treasury=friendly(HOT_RAW))
    ledger.bind_wallet(7, friendly(USER_RAW), now=NOW)
    intent = ledger.create_deposit_intent(7, AMOUNT, "r1", now=NOW)
    cid = intent["correlation_id"]
    raw_view = {"tx_hash": "TX1", "amount_nano": AMOUNT,
                "from_wallet": USER_RAW, "to_wallet": HOT_RAW, "final": True}
    friendly_view = {"tx_hash": "tx1", "amount_nano": AMOUNT,
                     "from_wallet": friendly(USER_RAW, bounceable=False),
                     "to_wallet": friendly(HOT_RAW, bounceable=False),
                     "final": True}
    watcher = DepositWatcher(
        ledger,
        MockRpcSource("a", deposits={cid: raw_view}, seq=1, seen_at=NOW),
        MockRpcSource("b", deposits={cid: friendly_view}, seq=1, seen_at=NOW))
    events = watcher.poll_once(now=NOW)
    assert events[-1]["status"] == "confirmed"
    assert ledger.stops()["rpc_dispute"] is False


# ---------- TON comment cell ----------
def test_comment_cell_roundtrip_and_opcode():
    for text in ("", "dep_abc123", "x" * 300, "سلام دنیا"):
        boc = base64.b64decode(comment_payload_b64(text))
        assert boc[:4] == bytes.fromhex("b5ee9c72")
        assert decode_comment_boc(boc) == text
    boc = base64.b64decode(comment_payload_b64("dep_abc123"))
    assert b"\x00\x00\x00\x00dep_abc123" in boc
    tampered = boc[:-5] + bytes([boc[-5] ^ 1]) + boc[-4:]
    with pytest.raises(ValueError):
        decode_comment_boc(tampered)


# ---------- Ed25519 official vectors ----------
def test_ed25519_rfc8032_official_vector():
    # RFC 8032 TEST 1 (empty message)
    public = bytes.fromhex(
        "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
    signature = bytes.fromhex(
        "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155"
        "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b")
    assert ed25519_verify(public, b"", signature) is True
    assert ed25519_verify(public, b"x", signature) is False
    bad = signature[:-1] + bytes([signature[-1] ^ 1])
    assert ed25519_verify(public, b"", bad) is False


# ---------- persistent nonce + admin queue ----------
def test_nonce_store_persists_and_never_resurrects(tmp_path):
    path = str(tmp_path / "nonces.json")
    store = NonceStore(clock=lambda: NOW, path=path)
    nonce = store.issue(7, now=NOW)
    reopened = NonceStore(clock=lambda: NOW, path=path)
    reopened.consume(nonce, 7, now=NOW)
    again = NonceStore(clock=lambda: NOW, path=path)
    with pytest.raises(LedgerError):
        again.consume(nonce, 7, now=NOW)
    with open(path, "w") as fh:
        fh.write("{corrupt")
    with pytest.raises(StateError):
        NonceStore(path=path)


def test_admin_queue_persists_across_restart(tmp_path):
    ledger = UnifiedLedger(hot_wallet_balance_nano=100 * NANO)
    ledger.bind_wallet(7, USER_RAW, now=NOW)
    ledger.conn.execute("UPDATE balances SET available=? WHERE user_id=7",
                        (AMOUNT,))
    ledger.conn.commit()
    wd = ledger.request_withdrawal(7, AMOUNT, USER_RAW, "w1", now=NOW)
    path = str(tmp_path / "admin-queue.json")
    queue = AdminApprovalQueue(ledger, "admin", state_path=path)
    review = queue.review(wd["withdrawal_id"], "approve", "admin", now=NOW)
    reopened = AdminApprovalQueue(ledger, "admin", state_path=path)
    result = reopened.confirm(review["nonce"], "admin", now=NOW)
    assert result["status"] == "approved"
    # consumed button stays consumed after another restart
    again = AdminApprovalQueue(ledger, "admin", state_path=path)
    with pytest.raises(LedgerError):
        again.confirm(review["nonce"], "admin", now=NOW)
    assert [e["action"] for e in again.audit] == ["review", "approve"]
    with open(path, "w") as fh:
        fh.write("nope")
    with pytest.raises(StateError):
        AdminApprovalQueue(ledger, "admin", state_path=path)


# ---------- Telegram initData ----------
def test_initdata_valid_tampered_expired():
    token = "mock-bot-token-for-tests"
    data = sign_init_data_for_test({"id": 7, "first_name": "Amir"}, NOW, token)
    user = verify_init_data(data, token, now=NOW + 10)
    assert user["id"] == 7
    with pytest.raises(LedgerError):
        verify_init_data(data.replace("Amir", "Evil"), token, now=NOW + 10)
    with pytest.raises(LedgerError):
        verify_init_data(data, "wrong-token", now=NOW + 10)
    with pytest.raises(LedgerError):
        verify_init_data(data, token, max_age=60, now=NOW + 3600)
    with pytest.raises(LedgerError):
        verify_init_data(data, "", now=NOW)
    with pytest.raises(LedgerError):
        verify_init_data("", token, now=NOW)


def test_canonical_address_forms():
    assert canonical_address(USER_RAW) == USER_RAW
    assert canonical_address(friendly(USER_RAW)) == USER_RAW
    assert canonical_address(friendly(USER_RAW, bounceable=False)) == USER_RAW
    assert canonical_address("MOCK_TREASURY") is None
    assert canonical_address("") is None


def test_validate_ton_address_checksum_and_env_wiring(tmp_path):
    # Generated mock address only; no real wallet value in code/tests.
    addr = friendly(HOT_RAW, bounceable=False)
    info = validate_ton_address(addr)
    assert info["form"] == "friendly" and info["workchain"] == 0
    assert info["bounceable"] is False and info["testnet"] is False
    assert info["canonical"] == HOT_RAW
    assert validate_ton_address(HOT_RAW)["canonical"] == HOT_RAW
    # One flipped character breaks the CRC16 checksum: rejected.
    bad = addr[:-1] + ("A" if addr[-1] != "A" else "B")
    assert validate_ton_address(bad) is None
    assert canonical_address(bad) is None
    assert validate_ton_address(addr[:-2]) is None
    # Env wiring: unset -> None (mock treasury), valid -> value,
    # invalid configured value -> fail closed.
    assert hot_wallet_from_env({}) is None
    assert hot_wallet_from_env({"PAYMENT_HOT_WALLET": addr}) == addr
    with pytest.raises(RpcUnavailable):
        hot_wallet_from_env({"PAYMENT_HOT_WALLET": bad})
    # Runner builds the ledger treasury from the env address.
    from payment_completion import runner
    saved = {k: os.environ.get(k) for k in
             ("PAYMENT_MOCK_RPC", "PAYMENT_HOT_WALLET",
              "CASINO_LEDGER_TEST_DB", "PAYMENT_WATCHER_STATE_DIR")}
    try:
        os.environ.update(PAYMENT_MOCK_RPC="1", PAYMENT_HOT_WALLET=addr,
                          CASINO_LEDGER_TEST_DB=":memory:",
                          PAYMENT_WATCHER_STATE_DIR=str(tmp_path))
        ledger, *_ = runner.build(now=NOW)
        assert ledger.treasury == addr
        os.environ["PAYMENT_HOT_WALLET"] = bad
        with pytest.raises(RpcUnavailable):
            runner.build(now=NOW)
    finally:
        for k, v in saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


def test_manifest_from_temporary_tunnel_base_url():
    from payment_completion import build_manifest
    tunnel = "https://example-tunnel.trycloudflare.com"
    env = {"CASINO_PUBLIC_BASE_URL": tunnel + "/"}
    assert public_base_url(env) == tunnel
    assert manifest_url(env) == tunnel + "/tonconnect-manifest.json"
    assert tonconnect_domain(env) == "example-tunnel.trycloudflare.com"
    manifest = build_manifest(env)
    assert manifest["url"] == tunnel
    assert manifest["iconUrl"].startswith(tunnel + "/")
    # Fallback: the BotFather mini-app URL is the same tunnel link.
    assert public_base_url({"TELEGRAM_MINI_APP_URL": tunnel}) == tunnel
    # Tunnel change = one config value; everything derives from it.
    env2 = {"CASINO_PUBLIC_BASE_URL": "https://new-name.trycloudflare.com"}
    assert manifest_url(env2).startswith("https://new-name.")
    assert build_manifest(env2)["url"] == "https://new-name.trycloudflare.com"
    with pytest.raises(LedgerError):
        public_base_url({"CASINO_PUBLIC_BASE_URL": "http://evil.example"})
    assert public_base_url({}) is None
