# casino-test — TEST ONLY / فقط تست

This folder is the casino **payment test** copy. It is **not** the live casino.

- **No real money.** Mock/test balances only; no real TON, no real wallet,
  no real payment bot token in this folder.
- Test ports only: casino test copy on **13101**, ledger service on
  **127.0.0.1:18791** (never public, never tunneled).
- Live ports **3000** (exchange) and **3001** (live casino) are untouched.
  Never stop them for this test; never run `pkill node`.
  Stop this test only with `bash stop-test.sh` (its own PIDs).
- This lives on the separate `casino-test` branch so the live server,
  which pulls `main`, never receives or runs this code by accident.
- Secrets: copy `.env.test.example` to `.env.test` **on the server only**
  and fill the separate test bot token there. Never commit `.env.test`
  and never send any token in chat. The live bot and its menu stay untouched.

## Run on the server (summary)

Full Persian step-by-step: `INSTRUCTIONS-fa.md` in this folder.

```
cd ~/casino-test-fetch/casino-test/casino && npm install --omit=dev
```

```
cd ~/casino-test-fetch/casino-test && cp .env.test.example .env.test && nano .env.test
```

```
cd ~/casino-test-fetch/casino-test && bash start-test.sh
```

```
cd ~/casino-test-fetch/casino-test && bash start-tunnel.sh
```

Stop:

```
cd ~/casino-test-fetch/casino-test && bash stop-test.sh
```

Final version of this test work also lives in private OCTAVA at
`casino/payment-test/`.
