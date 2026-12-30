#!/usr/bin/env bash
# Status of the test stack only. Read-only.
set -u
cd "$(dirname "$0")"
for name in ledger casino tunnel; do
  if [ -f "runtime/$name.pid" ] && kill -0 "$(cat "runtime/$name.pid")" 2>/dev/null; then
    echo "$name: running (pid $(cat "runtime/$name.pid"))"
  else
    echo "$name: not running"
  fi
done
echo -n "casino health: "; curl -fsS -m 2 http://127.0.0.1:13101/health || echo "no answer"
echo
echo -n "ledger health: "; curl -fsS -m 2 http://127.0.0.1:18791/health || echo "no answer"
echo
echo -n "Amir test balance: "
curl -fsS -m 2 "http://127.0.0.1:18791/balance?user_id=704758220" || echo "no answer"
echo
[ -f runtime/logs/tunnel.log ] && grep -Eo 'https://[a-z0-9-]+\.trycloudflare\.com' runtime/logs/tunnel.log | tail -1 || true
