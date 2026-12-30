#!/usr/bin/env python3
"""Fund a Telegram user id with mock test balance (idempotent).

Three mock deposits of 100 cents = $3.00 test balance, respecting the
locked ledger caps (per tx 1, per user 24h 3, system 24h 10 units).
Fixed client_request_id/tx_hash per user: re-running never double-credits.
Mock only — no real money, no network, no wallet.
Usage: python3 tools/fund_test_user.py <telegram_user_id>
"""
import json
import sys
import urllib.request

BASE = "http://127.0.0.1:18791"


def post(path, obj):
    req = urllib.request.Request(
        BASE + path, data=json.dumps(obj).encode(),
        headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=5) as r:
        return json.loads(r.read())


def get(path):
    with urllib.request.urlopen(BASE + path, timeout=5) as r:
        return json.loads(r.read())


def main():
    uid = int(sys.argv[1])
    post("/wallet/bind", {"user_id": uid,
                          "wallet_address": f"TESTWALLET{uid}"})
    for i in (1, 2, 3):
        out = post("/deposit/mock", {
            "user_id": uid, "amount_cents": 100,
            "client_request_id": f"phone-test-fund-{uid}-{i}",
            "tx_hash": f"mocktx-phone-test-fund-{uid}-{i}"})
        print(f"deposit {i}: {out.get('status')}")
    bal = get(f"/balance?user_id={uid}")
    print(f"user {uid} test balance: {bal['balance_cents']} cents "
          f"(${bal['balance_cents'] / 100:.2f} mock)")


if __name__ == "__main__":
    main()
