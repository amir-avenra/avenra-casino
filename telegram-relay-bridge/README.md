# Telegram relay bridge (read-only)

Runs on Amir's server with a spare/low-value Telegram account.
Telegram API credentials + session stay ONLY on that server.
Muse queries the bridge with a separate BRIDGE_TOKEN.

## Install (Termius, root)
```bash
cd ~/telegram-relay-bridge
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
cp .env.example .env
nano .env        # fill TELEGRAM_API_ID, TELEGRAM_API_HASH, BRIDGE_TOKEN
chmod 600 .env
.venv/bin/python bridge.py login   # phone/code/2FA typed here only
```

Generate BRIDGE_TOKEN: `openssl rand -hex 32`

## Run
```bash
cp telegram-relay-bridge.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now telegram-relay-bridge
curl -s -H "Authorization: Bearer <BRIDGE_TOKEN>" http://127.0.0.1:8787/health
```

Bridge binds 127.0.0.1 only. Expose it to Muse only through an
HTTPS tunnel/reverse proxy; never open the raw port publicly.

## Endpoints
- GET /health
- GET /messages?channel=@toolais&limit=20&after_id=0
- GET /search?q=...&limit=20   (global message search)
- GET /peers?q=...&limit=20    (global channel/user search)

Read-only: no send, join, react, or mark-read anywhere in the code.
