# -*- coding: utf-8 -*-
"""Smallest real-network deposit test wiring. Mock RPC/Telegram only:
no network, no transaction, no key. Real mode = deposit only, 0.1 TON."""
import base64
import pytest
from unified.core import NANO, LedgerError, UnifiedLedger, caps_from_env
from payment_completion import DepositWatcher, MockRpcSource
from payment_completion.providers import TonApiSource, ToncenterSource, _tx_hash
from payment_bot.service import PaymentBotService

NOW=1_800_000_000; ADMIN=704758220
HOT="0:"+"cd"*32; SENDER_RAW="0:"+"ab"*32
def friendly(raw):
    body=bytes([0x51,0])+bytes.fromhex(raw.split(":")[1]); crc=0
    for b in body:
        crc ^= b<<8
        for _ in range(8): crc=((crc<<1)^0x1021)&0xFFFF if crc&0x8000 else (crc<<1)&0xFFFF
    return base64.urlsafe_b64encode(body+crc.to_bytes(2,"big")).decode()
HOT_F=friendly(HOT); SENDER_F=friendly(SENDER_RAW)
class TG:
    def __init__(self): self.sent=[]; self.n=1
    def send_message(self,c,t,buttons=None):
        self.sent.append((c,t,buttons)); self.n+=1; return self.n
    def edit_message_text(self,c,m,t,buttons=None): return m
    def answer_callback_query(self,c,t=None): return True
    def get_updates(self,offset=None,timeout=0): return []
def msg(text):
    return {"update_id":1,"message":{"text":text,"chat":{"id":ADMIN},"from":{"id":ADMIN}}}

def test_real_caps_tiny_and_env_override():
    caps=caps_from_env({"PAYMENT_REAL_DEPOSIT_TEST":"1"})
    assert caps["per_tx_cap"]==NANO//10
    assert caps["user_daily_cap"]==3*NANO//10
    assert caps["global_daily_cap"]==3*NANO//10
    assert caps["intent_ttl"]==3600
    with pytest.raises(LedgerError):
        caps_from_env({"PAYMENT_PER_TX_CAP_NANO":"0.1"})

def test_public_rpc_defaults_only_in_real_mode():
    env={"PAYMENT_REAL_DEPOSIT_TEST":"1","PAYMENT_HOT_WALLET":HOT_F}
    assert ToncenterSource("a",env=env).url=="https://toncenter.com"
    assert TonApiSource("b",env=env).url=="https://tonapi.io"
    assert ToncenterSource("a",env={"PAYMENT_HOT_WALLET":HOT_F}).url==""
    assert _tx_hash(base64.b64encode(bytes.fromhex("aa"*32)).decode())=="aa"*32

def test_one_sided_indexer_waits_no_dispute_then_credits_once():
    led=UnifiedLedger(treasury=HOT_F,caps=caps_from_env({"PAYMENT_REAL_DEPOSIT_TEST":"1"}))
    led.bind_wallet(ADMIN,"TESTWALLET",now=NOW)
    intent=led.create_deposit_intent(ADMIN,NANO//10,"r1",now=NOW,sender_wallet=SENDER_F)
    led.mark_submitted(ADMIN,intent["correlation_id"],now=NOW)
    cid=intent["correlation_id"]
    view={"tx_hash":"aa"*32,"amount_nano":NANO//10,"from_wallet":SENDER_RAW,
          "to_wallet":HOT,"final":True}
    a=MockRpcSource("a",deposits={cid:view},seq=10,seen_at=NOW)
    b=MockRpcSource("b",deposits={},seq=10,seen_at=NOW)
    w=DepositWatcher(led,a,b)
    ev=w.poll_once(now=NOW)
    assert ev[-1]["kind"]=="waiting_second_source"
    assert led.stops()["rpc_dispute"] is False
    assert led.balances(ADMIN)["available"]==0
    b.deposits[cid]=dict(view)
    ev=w.poll_once(now=NOW)
    assert ev[-1]["status"]=="confirmed"
    assert led.balances(ADMIN)["available"]==NANO//10
    w.poll_once(now=NOW)
    assert led.balances(ADMIN)["available"]==NANO//10

def test_real_bot_exact_instructions_and_withdraw_disabled():
    led=UnifiedLedger(treasury=HOT_F,caps=caps_from_env({"PAYMENT_REAL_DEPOSIT_TEST":"1"}))
    led.bind_wallet(ADMIN,"TESTWALLET",now=NOW)
    tg=TG(); env={"PAYMENT_REAL_DEPOSIT_TEST":"1","PAYMENT_HOT_WALLET":HOT_F,
                  "PAYMENT_BOT_USERNAME":"@Botsaz_yeah_bot"}
    svc=PaymentBotService(led,tg,admin_id=ADMIN,env=env,clock=lambda:NOW)
    svc.handle_update(msg("/deposit 0.1"),now=NOW)
    assert "آدرس-ولت-فرستنده" in tg.sent[-1][1]
    svc.handle_update(msg(f"/deposit 0.2 {SENDER_F}"),now=NOW)
    assert "فقط دقیقاً 0.1" in tg.sent[-1][1]
    svc.handle_update(msg(f"/deposit 0.1 {SENDER_F}"),now=NOW)
    text="\n".join(x[1] for x in tg.sent)
    assert HOT_F in text and SENDER_F in text and "کامنت دقیق" in text
    assert "برداشت واقعی" in text
    intent=dict(led.conn.execute("SELECT * FROM deposit_intents").fetchone())
    assert intent["wallet_address"]==SENDER_F
    assert intent["destination"]==HOT_F
    assert intent["status"]=="awaiting_network"
    assert intent["expires_at"]-intent["created_at"]==3600
    svc.handle_update(msg("/withdraw 0.1"),now=NOW)
    assert any("برداشت واقعی در این مرحله خاموش" in x[1] for x in tg.sent)
    assert led.conn.execute("SELECT COUNT(*) FROM withdrawals").fetchone()[0]==0
