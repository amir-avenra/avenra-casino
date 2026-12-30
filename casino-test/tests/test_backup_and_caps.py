# -*- coding: utf-8 -*-
import os
import pytest
import backup_ledger
from ledger_backup import export_backup
from unified.core import NANO, LedgerError, UnifiedLedger, caps_from_env
ENV={"PAYMENT_REAL_WITHDRAWAL_TEST":"1"}
W="UQDNTv9ACD4Kdov9YldjAgM72sXtnTqZ8fMO7zk84q-RGIFP"
def funded(amount=30*NANO):
    led=UnifiedLedger(caps=caps_from_env(ENV)); led.bind_wallet(7,W,now=1000)
    led.conn.execute("INSERT INTO balances(user_id,available) VALUES(7,?) ON CONFLICT(user_id) DO UPDATE SET available=?", (amount,amount)); led.conn.commit(); return led
def test_withdrawal_caps_separate_and_alert():
    led=funded()
    with pytest.raises(LedgerError): led.request_withdrawal(7,10*NANO+1,W,"a",now=1000)
    wd=led.request_withdrawal(7,5*NANO,W,"b",now=1000)
    assert wd["large_alert"] is True
    led.request_withdrawal(7,10*NANO,W,"c",now=1001)
    with pytest.raises(LedgerError): led.request_withdrawal(7,6*NANO,W,"d",now=1002)  # user daily 20
def test_backup_drill_round_trip(tmp_path):
    led=UnifiedLedger(caps=caps_from_env(ENV)); led.bind_wallet(7,W,now=1000); intent=led.create_deposit_intent(7,NANO,"dep",now=1000,sender_wallet=W); view={"tx_hash":"tx1","amount_nano":NANO,"from_wallet":W,"to_wallet":intent["destination"],"final":True}; led.observe_deposit(intent["correlation_id"],view,dict(view),now=1000); backup=str(tmp_path/"b.json")
    export_backup(led,"test-password-123",backup,now=1000)
    info=backup_ledger.drill(backup,password="test-password-123")
    assert info["drill"]=="ok"
