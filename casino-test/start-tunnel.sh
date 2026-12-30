#!/usr/bin/env bash
# Open a temporary Cloudflare tunnel to the TEST casino port 13101 only.
# Prints the https://*.trycloudflare.com link to put in the SEPARATE test
# bot (BotFather menu button). Never point the live bot at this link.
set -u
cd "$(dirname "$0")"
mkdir -p runtime/logs
CASINO_PORT=13101

if [ -f runtime/tunnel.pid ] && kill -0 "$(cat runtime/tunnel.pid)" 2>/dev/null; then
  echo "Tunnel already running (pid $(cat runtime/tunnel.pid))."
  grep -Eo 'https://[a-z0-9-]+\.trycloudflare\.com' runtime/logs/tunnel.log | tail -1
  exit 0
fi
curl -fsS -m 2 "http://127.0.0.1:$CASINO_PORT/health" >/dev/null 2>&1 || {
  echo "ERROR: test casino is not answering on $CASINO_PORT. Run: bash start-test.sh"
  exit 1
}
BIN=""
for c in "$(command -v cloudflared || true)" "$HOME/cloudflared" "$HOME/cloudflared-old" /usr/local/bin/cloudflared; do
  [ -n "$c" ] && [ -x "$c" ] && { BIN="$c"; break; }
done
[ -n "$BIN" ] || { echo "ERROR: cloudflared binary not found (PATH, ~/cloudflared, ~/cloudflared-old)."; exit 1; }

nohup "$BIN" tunnel --url "http://127.0.0.1:$CASINO_PORT" > runtime/logs/tunnel.log 2>&1 &
echo $! > runtime/tunnel.pid
for i in $(seq 1 60); do
  URL="$(grep -Eo 'https://[a-z0-9-]+\.trycloudflare\.com' runtime/logs/tunnel.log | tail -1)"
  [ -n "$URL" ] && break
  sleep 1
done
if [ -z "${URL:-}" ]; then
  echo "ERROR: tunnel link did not appear in 60s. Log: runtime/logs/tunnel.log"
  tail -20 runtime/logs/tunnel.log
  exit 1
fi
echo "TEST TUNNEL LINK (put this exact link, no /health, in the test bot menu):"
echo "$URL"
