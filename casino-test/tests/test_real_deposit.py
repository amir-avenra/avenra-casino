# -*- coding: utf-8 -*-
"""Smallest real-network deposit test wiring. Mock RPC/Telegram only:
no network, no transaction, no key. Real mode = deposit only, 0.01-100 GRAM."""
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
    assert caps["per_tx_cap"]==100*NANO
    assert caps["min_deposit"]==NANO//100
    assert caps["user_daily_cap"]==100*NANO
    assert caps["global_daily_cap"]==100*NANO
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
    assert "setwallet" in tg.sent[-1][1]
    svc.handle_update(msg(f"/deposit 100.000000001 {SENDER_F}"),now=NOW)
    assert "از 0.01 تا 100" in tg.sent[-1][1]
    svc.handle_update(msg(f"/deposit 0.1 {SENDER_F}"),now=NOW)
    text="\n".join(x[1] for x in tg.sent)
    urls=[b["url"] for _c,_t,btns in tg.sent for row in (btns or []) for b in row if "url" in b]
    assert any(HOT_F in u and "amount=100000000" in u and "text=dep_" in u for u in urls)
    assert any("app.tonkeeper.com" in u for u in urls)
    intent=dict(led.conn.execute("SELECT * FROM deposit_intents").fetchone())
    assert intent["wallet_address"]==SENDER_F
    assert intent["destination"]==HOT_F
    assert intent["status"]=="awaiting_network"
    assert intent["expires_at"]-intent["created_at"]==3600
    svc.handle_update(msg("/withdraw 0.1"),now=NOW)
    assert any("برداشت واقعی در این مرحله خاموش" in x[1] for x in tg.sent)
    assert led.conn.execute("SELECT COUNT(*) FROM withdrawals").fetchone()[0]==0

def test_real_ttl_never_60_seconds_and_expiry_once():
    # Stray env override of 60 must not shrink the 60-minute deadline.
    caps=caps_from_env({"PAYMENT_REAL_DEPOSIT_TEST":"1","PAYMENT_INTENT_TTL_SECONDS":"60"})
    assert caps["intent_ttl"]==3600
    led=UnifiedLedger(treasury=HOT_F,caps=caps)
    led.bind_wallet(ADMIN,"TESTWALLET",now=NOW)
    intent=led.create_deposit_intent(ADMIN,NANO//10,"ttl1",now=NOW,sender_wallet=SENDER_F)
    led.mark_submitted(ADMIN,intent["correlation_id"],now=NOW)
    assert intent["expires_at"]-intent["created_at"]==3600
    assert led.expire_intents(now=NOW+61)==0   # not 60 seconds
    assert led.expire_intents(now=NOW+3599)==0
    assert led.expire_intents(now=NOW+3601)==1
    assert led.expire_intents(now=NOW+3700)==0  # exactly once
    sent=[]
    led.dispatch_outbox(sent.append,now=NOW+3700)
    led.dispatch_outbox(sent.append,now=NOW+3800)
    expired=[p for p in sent if p["status"]=="expired"]
    assert len(expired)==1

def test_late_deposit_after_expiry_credits_actual_once():
    led=UnifiedLedger(treasury=HOT_F,caps=caps_from_env({"PAYMENT_REAL_DEPOSIT_TEST":"1"}))
    led.bind_wallet(ADMIN,"TESTWALLET",now=NOW)
    intent=led.create_deposit_intent(ADMIN,NANO//10,"late1",now=NOW,sender_wallet=SENDER_F)
    led.mark_submitted(ADMIN,intent["correlation_id"],now=NOW)
    cid=intent["correlation_id"]
    assert led.expire_intents(now=NOW+3601)==1
    view={"tx_hash":"bb"*32,"amount_nano":NANO//10,"from_wallet":SENDER_F,
          "to_wallet":HOT_F,"final":True}
    a=MockRpcSource("a",deposits={cid:view},seq=10,seen_at=NOW+3700)
    b=MockRpcSource("b",deposits={cid:dict(view)},seq=10,seen_at=NOW+3700)
    w=DepositWatcher(led,a,b)
    w.poll_once(now=NOW+3700); w.poll_once(now=NOW+3800)
    # Money already in treasury: credit actual once, never twice.
    assert led.balances(ADMIN)["available"]==NANO//10

def test_fee_deducted_amount_credits_actual_and_duplicate_never():
    led=UnifiedLedger(treasury=HOT_F,caps=caps_from_env({"PAYMENT_REAL_DEPOSIT_TEST":"1"}))
    led.bind_wallet(ADMIN,"TESTWALLET",now=NOW)
    intent=led.create_deposit_intent(ADMIN,NANO//10,"mm1",now=NOW,sender_wallet=SENDER_F)
    led.mark_submitted(ADMIN,intent["correlation_id"],now=NOW)
    cid=intent["correlation_id"]
    # Amir case: 0.1 requested, 0.0999 arrived (fee deducted) -> credit 0.0999.
    arrived={"tx_hash":"cc"*32,"amount_nano":99_900_000,"from_wallet":SENDER_F,
             "to_wallet":HOT_F,"final":True}
    out=led.observe_deposit(cid,arrived,dict(arrived),now=NOW+10)
    assert out["status"]=="confirmed"
    assert out["requested_amount_nano"]==NANO//10
    assert out["received_amount_nano"]==99_900_000
    assert out["credited_amount_nano"]==99_900_000
    assert led.balances(ADMIN)["available"]==99_900_000
    led.observe_deposit(cid,arrived,dict(arrived),now=NOW+30)  # duplicate
    assert led.balances(ADMIN)["available"]==99_900_000  # once only
    import json as _json
    payload=_json.loads(led.conn.execute(
        "SELECT payload FROM outbox WHERE topic='deposit' AND status='confirmed'"
    ).fetchone()[0])
    assert payload["credited_amount_nano"]==99_900_000
    from payment_bot.texts import render
    text=render(payload)["text"]
    assert "0.0999" in text and "مبلغ شارژشده" in text


def _real_intent(led, ref):
    intent=led.create_deposit_intent(ADMIN,NANO//10,ref,now=NOW,sender_wallet=SENDER_F)
    led.mark_submitted(ADMIN,intent["correlation_id"],now=NOW)
    return intent["correlation_id"]

def test_over_cap_credits_up_to_cap_excess_alert():
    led=UnifiedLedger(treasury=HOT_F,caps=caps_from_env({"PAYMENT_REAL_DEPOSIT_TEST":"1"}))
    led.bind_wallet(ADMIN,"TESTWALLET",now=NOW)
    intent=led.create_deposit_intent(ADMIN,100*NANO,"over1",now=NOW,sender_wallet=SENDER_F)
    led.mark_submitted(ADMIN,intent["correlation_id"],now=NOW)
    cid=intent["correlation_id"]
    view={"tx_hash":"dd"*32,"amount_nano":200*NANO,"from_wallet":SENDER_F,
          "to_wallet":HOT_F,"final":True}
    out=led.observe_deposit(cid,view,dict(view),now=NOW+10)
    assert out["credited_amount_nano"]==100*NANO  # per-tx cap room
    assert out["excess_amount_nano"]==100*NANO
    assert led.balances(ADMIN)["available"]==100*NANO
    assert led.conn.execute("SELECT COUNT(*) FROM outbox WHERE status='deposit_excess_review'").fetchone()[0]==1

def test_dust_below_min_credit_no_credit_alert():
    led=UnifiedLedger(treasury=HOT_F,caps=caps_from_env({"PAYMENT_REAL_DEPOSIT_TEST":"1"}))
    led.bind_wallet(ADMIN,"TESTWALLET",now=NOW)
    cid=_real_intent(led,"dust1")
    view={"tx_hash":"ee"*32,"amount_nano":NANO//1000,"from_wallet":SENDER_F,
          "to_wallet":HOT_F,"final":True}
    out=led.observe_deposit(cid,view,dict(view),now=NOW+10)
    assert out["status"]!="confirmed" and led.balances(ADMIN)["available"]==0
    assert led.conn.execute("SELECT COUNT(*) FROM outbox WHERE status='amount_below_minimum_review'").fetchone()[0]==1

def test_watcher_rescue_already_sent_after_restart_marked_processed():
    # Amir already sent 0.0999; even if watcher state marked the intent
    # processed earlier, restart re-observes open intent and credits once.
    from payment_completion.state import WatcherState
    led=UnifiedLedger(treasury=HOT_F,caps=caps_from_env({"PAYMENT_REAL_DEPOSIT_TEST":"1"}))
    led.bind_wallet(ADMIN,"TESTWALLET",now=NOW)
    cid=_real_intent(led,"rescue1")
    view={"tx_hash":"ff"*32,"amount_nano":99_900_000,"from_wallet":SENDER_RAW,
          "to_wallet":HOT,"final":True}
    state=WatcherState(); state.mark_processed(cid)
    a=MockRpcSource("a",deposits={cid:view},seq=10,seen_at=NOW)
    b=MockRpcSource("b",deposits={cid:dict(view)},seq=10,seen_at=NOW)
    w=DepositWatcher(led,a,b,state=state)
    ev=w.poll_once(now=NOW+60)
    assert ev[-1]["status"]=="confirmed" and ev[-1]["credited_amount_nano"]==99_900_000
    w.poll_once(now=NOW+120)
    assert led.balances(ADMIN)["available"]==99_900_000

# --- 2026-12-30 rpc_outage head incident regression ---
from payment_completion.rpc import RpcUnavailable as _RpcU
import payment_completion.providers as _prov

class _HeadDown(MockRpcSource):
    def head(self): raise _RpcU(f"{self.name}_head_http_429")

def test_head_outage_does_not_block_credit_when_txs_agree():
    led=UnifiedLedger(treasury=HOT_F,caps=caps_from_env({"PAYMENT_REAL_DEPOSIT_TEST":"1"}))
    led.bind_wallet(ADMIN,SENDER_F,now=NOW)
    intent=led.create_deposit_intent(ADMIN,NANO//10,"r-head",now=NOW,sender_wallet=SENDER_F)
    led.mark_submitted(ADMIN,intent["correlation_id"],now=NOW)
    cid=intent["correlation_id"]
    view={"tx_hash":"aa"*32,"amount_nano":99_900_000,"from_wallet":SENDER_F,
          "to_wallet":HOT_F,"final":True}
    a=_HeadDown("toncenter",deposits={cid:view}); b=_HeadDown("tonapi",deposits={cid:view})
    events=DepositWatcher(led,a,b).poll_once(now=NOW)
    assert led.balances(ADMIN)["available"]==99_900_000  # actual amount once
    assert any(e["kind"]=="rpc_head_unavailable" and "http_429" in e["detail"] for e in events)
    DepositWatcher(led,a,b).poll_once(now=NOW)
    assert led.balances(ADMIN)["available"]==99_900_000

def test_provider_retry_backoff_ua_and_detail_no_secret():
    import io, json as _json, urllib.error
    calls=[]; sleeps=[]
    class Resp:
        def __enter__(self): return self
        def __exit__(self,*a): return False
        def read(self): return _json.dumps({"seqno":42}).encode()
    def fake_urlopen(req,timeout=None):
        calls.append(req)
        if len(calls)<3:
            raise urllib.error.HTTPError(req.full_url,429,"rate", {"Retry-After":"1"}, io.BytesIO(b"{}"))
        return Resp()
    orig=_prov.urllib.request.urlopen; _prov.urllib.request.urlopen=fake_urlopen
    try:
        env={"PAYMENT_HOT_WALLET":HOT_F,"PAYMENT_RPC_B_URL":"https://tonapi.io",
             "PAYMENT_RPC_B_KEY":" secret-key "}
        src=TonApiSource("b",env=env,clock=lambda:NOW,sleeper=sleeps.append)
        assert src.head()=={"seq":42,"seen_at":NOW}
    finally:
        _prov.urllib.request.urlopen=orig
    assert len(calls)==3 and len(sleeps)==2
    assert calls[0].get_header("User-agent").startswith("AVENRA-")
    assert calls[0].get_header("Authorization")=="Bearer secret-key"

def test_provider_http_error_detail_provider_status_no_key():
    import io, urllib.error
    def fake_urlopen(req,timeout=None):
        raise urllib.error.HTTPError(req.full_url,401,"no",{},io.BytesIO(b"{}"))
    orig=_prov.urllib.request.urlopen; _prov.urllib.request.urlopen=fake_urlopen
    try:
        env={"PAYMENT_HOT_WALLET":HOT_F,"PAYMENT_RPC_B_URL":"https://tonapi.io",
             "PAYMENT_RPC_B_KEY":"secret-key"}
        src=TonApiSource("b",env=env,clock=lambda:NOW,sleeper=lambda s:None)
        try:
            src.head(); assert False
        except _RpcU as exc:
            assert str(exc)=="tonapi_head_http_401" and "secret" not in str(exc)
    finally:
        _prov.urllib.request.urlopen=orig

def test_toncenter_head_v2_fallback_and_tx_cache():
    paths=[]
    def fetcher(path):
        paths.append(path)
        if "v3/masterchainInfo" in path: raise _RpcU("toncenter_head_http_429")
        if "getMasterchainInfo" in path: return {"ok":True,"result":{"last":{"seqno":77}}}
        return {"transactions":[]}
    src=ToncenterSource("a",env={"PAYMENT_HOT_WALLET":HOT_F},clock=lambda:NOW,fetcher=fetcher)
    assert src.head()["seq"]==77
    src.deposit_view("dep_x"); src.deposit_view("dep_y")
    assert sum("transactions" in p for p in paths)==1  # cached within poll

def test_amount_format_exact_trimmed_decimal_never_rounds():
    from payment_bot.texts import format_amount, render
    cases={
        100_000_000:"0.1 GRAM",
        99_900_000:"0.0999 GRAM",
        99_999_999:"0.099999999 GRAM",
        100_000_001:"0.100000001 GRAM",
        1:"0.000000001 GRAM",
        1_234_567_890:"1.23456789 GRAM",
        0:"0 GRAM",
    }
    for nano,expected in cases.items():
        assert format_amount(nano)==expected
    for bad in (True,False,0.1,"100000000",None,-1):
        with pytest.raises(ValueError):
            format_amount(bad)
    payload={"topic":"deposit","status":"confirmed","audience":"user",
             "amount_nano":99_900_000,"requested_amount_nano":100_000_000,
             "received_amount_nano":99_900_000,
             "credited_amount_nano":99_900_000}
    text=render(payload)["text"]
    assert "مبلغ درخواستی: 0.1 GRAM" in text
    assert "مبلغ رسیده: 0.0999 GRAM" in text
    assert "مبلغ شارژشده: 0.0999 GRAM" in text
    assert "مبلغ رسیده: 0.1" not in text

def test_provider_amount_parsing_exact_int_nano_no_rounding():
    from payment_completion.providers import tonapi_deposit_view, toncenter_deposit_view
    from payment_completion.rpc import RpcUnavailable
    # Toncenter sends nano as a decimal string; TonAPI as an int. Both must
    # preserve every nano (99_900_000), never round up to 100_000_000.
    tc={"transactions":[{"hash":"aa"*32,"lt":1,"aborted":False,
        "in_msg":{"source":SENDER_F,"destination":HOT_F,"value":"99900000",
                  "message_content":{"decoded":{"comment":"dep_exact"}}}}]}
    ta={"transactions":[{"hash":"aa"*32,"lt":1,"success":True,
        "in_msg":{"source":{"address":SENDER_F},
                  "destination":{"address":HOT_F},"value":99_900_000,
                  "decoded_body":{"text":"dep_exact"}}}]}
    assert toncenter_deposit_view(tc,"dep_exact",HOT_F)["amount_nano"]==99_900_000
    assert tonapi_deposit_view(ta,"dep_exact",HOT_F)["amount_nano"]==99_900_000
    for bad in (99_900_000.0,True,"99.9","-1",None):
        ta["transactions"][0]["in_msg"]["value"]=bad
        with pytest.raises(RpcUnavailable):
            tonapi_deposit_view(ta,"dep_exact",HOT_F)



def test_real_deposit_range_001_to_100_and_actual_credit():
    # Amir 2026-12-30: min 0.01 GRAM important, max 100 GRAM for now.
    def fresh():
        led=UnifiedLedger(treasury=HOT_F,caps=caps_from_env({"PAYMENT_REAL_DEPOSIT_TEST":"1"}))
        led.bind_wallet(ADMIN,"TESTWALLET",now=NOW)
        tg=TG(); env={"PAYMENT_REAL_DEPOSIT_TEST":"1","PAYMENT_HOT_WALLET":HOT_F,
                      "PAYMENT_BOT_USERNAME":"@Botsaz_yeah_bot"}
        return led,tg,PaymentBotService(led,tg,admin_id=ADMIN,env=env,clock=lambda:NOW)
    led,tg,svc=fresh()
    for bad in ("0.009","100.000000001"):
        svc.handle_update(msg(f"/deposit {bad} {SENDER_F}"),now=NOW)
        assert any("از 0.01 تا 100" in x[1] for x in tg.sent)
    assert led.conn.execute("SELECT COUNT(*) FROM deposit_intents").fetchone()[0]==0
    svc.handle_update(msg(f"/deposit 0.05 {SENDER_F}"),now=NOW)
    assert any("مبلغ: 0.05 GRAM" in x[1] for x in tg.sent)
    intent=dict(led.conn.execute("SELECT * FROM deposit_intents").fetchone())
    assert intent["amount_nano"]==NANO//20
    assert intent["status"]=="awaiting_network"
    cid=intent["correlation_id"]
    arrived={"tx_hash":"ab"*32,"amount_nano":49_900_000,"from_wallet":SENDER_F,
             "to_wallet":HOT_F,"final":True}
    out=led.observe_deposit(cid,arrived,dict(arrived),now=NOW+10)
    assert out["status"]=="confirmed"
    assert out["credited_amount_nano"]==49_900_000  # actual received
    assert led.balances(ADMIN)["available"]==49_900_000
    # Boundaries inclusive, each on a fresh daily-cap ledger.
    for text,amount in (("0.01",NANO//100),("100",100*NANO)):
        led2,tg2,svc2=fresh()
        svc2.handle_update(msg(f"/deposit {text} {SENDER_F}"),now=NOW)
        assert any(f"مبلغ: {text} GRAM" in x[1] for x in tg2.sent)
        row=dict(led2.conn.execute("SELECT * FROM deposit_intents").fetchone())
        assert row["amount_nano"]==amount


def test_credited_deposit_visible_in_casino_balance_same_user_shared_db():
    # Amir: credited deposit did not appear inside casino test bot.
    # Payment watcher and casino ledger service share runtime/ledger.db
    # and Telegram user 704758220; balance endpoint must reflect credit.
    import os, tempfile
    from casino_test.adapter import CasinoLedgerAdapter
    with tempfile.TemporaryDirectory() as td:
        db=os.path.join(td,"ledger.db")
        pay=UnifiedLedger(db,treasury=HOT_F,caps=caps_from_env({"PAYMENT_REAL_DEPOSIT_TEST":"1"}))
        pay.conn.execute("PRAGMA journal_mode=WAL")
        pay.bind_wallet(ADMIN,SENDER_F,now=NOW)
        intent=pay.create_deposit_intent(ADMIN,NANO//20,"vis1",now=NOW,sender_wallet=SENDER_F)
        pay.mark_submitted(ADMIN,intent["correlation_id"],now=NOW)
        casino=CasinoLedgerAdapter(UnifiedLedger(db,treasury=HOT_F),enabled=True)
        assert casino.get_balance_cents(ADMIN)==0
        view={"tx_hash":"cd"*32,"amount_nano":NANO//20,"from_wallet":SENDER_F,
              "to_wallet":HOT_F,"final":True}
        out=pay.observe_deposit(intent["correlation_id"],view,dict(view),now=NOW+10)
        assert out["status"]=="confirmed"
        # Separate casino connection, same DB/user: 0.05 GRAM = 5 cents of GRAM.
        assert casino.get_balance_cents(ADMIN)==5
        assert casino.balances_nano(ADMIN)["available"]==NANO//20
    root=os.path.join(os.path.dirname(__file__),"..")
    server=open(os.path.join(root,"casino","server.js"),encoding="utf-8").read()
    html=open(os.path.join(root,"casino","public","casino-mini-app.html"),encoding="utf-8").read()
    assert "case 'balance_refresh'" in server
    assert "coinsOf(me.userId, true)" in server  # fresh on auth + refresh
    assert "balance_refresh" in html and "visibilitychange" in html


def test_casino_balance_display_is_gram_not_usd():
    # Amir 2026-12-30: balance inside casino test is GRAM-denominated;
    # 0.05 deposit adds 0.05 GRAM directly, no USD conversion.
    import os
    root=os.path.join(os.path.dirname(__file__),"..")
    html=open(os.path.join(root,"casino","public","casino-mini-app.html"),encoding="utf-8").read()
    assert "window.fmtGram" in html and "+ ' GRAM'" in html
    assert "0.10 GRAM" in html and "$0.10" not in html
    assert 'title="موجودی GRAM"' in html
    assert "موجودی ($)" not in html
