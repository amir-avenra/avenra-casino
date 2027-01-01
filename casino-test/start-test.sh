#!/usr/bin/env bash
# Casino payment TEST stack — mock only, no real money.
# Ledger service: 127.0.0.1:18791 (never public, no auth by design)
# Casino test copy: 0.0.0.0:13101 (tunnel this port only)
# Live casino (3001) and exchange (3000) are NOT touched.
set -u
cd "$(dirname "$0")"
ROOT="$PWD"
LEDGER_PORT=18791
CASINO_PORT=13101
ADMIN_TG_ID=704758220
mkdir -p runtime/logs runtime/casino-data runtime/watcher-state

alive() { [ -f "runtime/$1.pid" ] && kill -0 "$(cat "runtime/$1.pid")" 2>/dev/null; }
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null && { exec 3>&-; return 0; } || return 1; }
wait_url() { # url name
  for i in $(seq 1 40); do
    curl -fsS -m 2 "$1" >/dev/null 2>&1 && return 0
    sleep 0.5
  done
  echo "ERROR: $2 did not answer at $1 — see runtime/logs/"
  return 1
}

# Optional test-bot settings (token stays on this server only).
if [ -f .env.test ]; then set -a; . ./.env.test; set +a; fi
# Mini App address: keep bot menu buttons on the SAME public URL as the
# BotFather menu button. If .env.test has no TELEGRAM_MINI_APP_URL, take
# the current tunnel address from its log instead of a stale/placeholder.
if [ -z "${TELEGRAM_MINI_APP_URL:-}" ] && [ -f runtime/logs/tunnel.log ]; then
  TELEGRAM_MINI_APP_URL="$(grep -Eo 'https://[a-z0-9-]+\.trycloudflare\.com' runtime/logs/tunnel.log | tail -1)"
fi
if [ -z "${CASINO_PUBLIC_BASE_URL:-}" ]; then CASINO_PUBLIC_BASE_URL="${TELEGRAM_MINI_APP_URL:-}"; fi
export TELEGRAM_MINI_APP_URL CASINO_PUBLIC_BASE_URL

if alive ledger && alive casino; then
  echo "Already running (ledger pid $(cat runtime/ledger.pid), casino pid $(cat runtime/casino.pid))."
  echo "Stop first with: bash stop-test.sh"
  exit 0
fi
for p in $LEDGER_PORT $CASINO_PORT; do
  if port_busy $p; then
    echo "ERROR: port $p is already in use. Not starting anything."
    echo "Check with: ss -tlnp | grep -E ':$LEDGER_PORT|:$CASINO_PORT'"
    exit 1
  fi
done
if [ ! -d casino/node_modules/express ]; then
  echo "ERROR: casino dependencies not installed. Run first:"
  echo "  cd casino && npm install --omit=dev && cd .."
  exit 1
fi

echo "Starting ledger test service on 127.0.0.1:$LEDGER_PORT ..."
CASINO_LEDGER_TEST=1 CASINO_LEDGER_TEST_PORT=$LEDGER_PORT \
  CASINO_LEDGER_TEST_DB="$ROOT/runtime/ledger.db" \
  PAYMENT_HOT_WALLET="${PAYMENT_HOT_WALLET:-}" \
  nohup python3 -m casino_test.service > runtime/logs/ledger.log 2>&1 &
echo $! > runtime/ledger.pid
wait_url "http://127.0.0.1:$LEDGER_PORT/health" "ledger" || exit 1

echo "Funding test balance for Telegram id $ADMIN_TG_ID (mock, idempotent) ..."
python3 tools/fund_test_user.py "$ADMIN_TG_ID" || exit 1

echo "Starting casino test copy on port $CASINO_PORT ..."
cd casino
PORT=$CASINO_PORT DATA_DIR="$ROOT/runtime/casino-data" \
  CASINO_LEDGER_TEST=1 CASINO_LEDGER_TEST_URL="http://127.0.0.1:$LEDGER_PORT" \
  TELEGRAM_ADMIN_IDS=$ADMIN_TG_ID ALLOW_GUEST=false \
  TELEGRAM_BOT_TOKEN="${TELEGRAM_BOT_TOKEN:-}" \
  TELEGRAM_BOT_USERNAME="${TELEGRAM_BOT_USERNAME:-}" \
  TELEGRAM_MINI_APP_URL="${TELEGRAM_MINI_APP_URL:-}" \
  CASINO_PUBLIC_BASE_URL="${CASINO_PUBLIC_BASE_URL:-}" \
  nohup node server.js > "$ROOT/runtime/logs/casino.log" 2>&1 &
echo $! > "$ROOT/runtime/casino.pid"
cd "$ROOT"
wait_url "http://127.0.0.1:$CASINO_PORT/health" "casino" || exit 1

# Optional deposit/withdrawal watchers (mock/provider mapping, fail closed
# without env). Only with PAYMENT_WATCHERS=1; default off, tunnel untouched.
if [ "${PAYMENT_WATCHERS:-0}" = "1" ] && ! alive watcher; then
  echo "Starting payment watchers (test flag on) ..."
  CASINO_LEDGER_TEST_DB="$ROOT/runtime/ledger.db" \
    PAYMENT_HOT_WALLET="${PAYMENT_HOT_WALLET:-}" \
    PAYMENT_WATCHER_STATE_DIR="$ROOT/runtime/watcher-state" \
    nohup python3 -m payment_completion.runner --loop \
    > runtime/logs/watcher.log 2>&1 &
  echo $! > runtime/watcher.pid
fi

# Optional payment bot (@Botsaz_yeah_bot, polling, mock settle). Only
# with PAYMENT_BOT=1 and a token in .env.test; default off. Polling
# needs no tunnel change.
if [ "${PAYMENT_BOT:-0}" = "1" ] && ! alive payment-bot; then
  bash start-payment-bot.sh || echo "NOTE: payment bot did not start (see above)."
fi

echo
echo "TEST STACK IS UP (mock only, no real money):"
echo "  casino test copy : http://127.0.0.1:$CASINO_PORT/health"
curl -fsS "http://127.0.0.1:$CASINO_PORT/health"; echo
echo "  ledger (local)   : http://127.0.0.1:$LEDGER_PORT/health"
curl -fsS "http://127.0.0.1:$LEDGER_PORT/balance?user_id=$ADMIN_TG_ID"; echo
if [ -z "${TELEGRAM_BOT_TOKEN:-}" ]; then
  echo "  NOTE: no TELEGRAM_BOT_TOKEN in .env.test yet — phone login via the"
  echo "        separate test bot will not work until you add it and restart."
fi
echo "Next: bash start-tunnel.sh   (prints the https link for the test bot)"
echo "Stop: bash stop-test.sh"
