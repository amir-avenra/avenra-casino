#!/usr/bin/env bash
# Payment bot TEST service (@Botsaz_yeah_bot) — polling, mock settle,
# no real money, no real TON transaction. Token only from .env.test on
# this server; never printed. Does NOT restart the tunnel, casino or
# ledger, so the temporary tunnel link stays unchanged.
set -u
cd "$(dirname "$0")"
ROOT="$PWD"
mkdir -p runtime/logs runtime/payment-bot-state

alive() { [ -f "runtime/$1.pid" ] && kill -0 "$(cat "runtime/$1.pid")" 2>/dev/null; }

if [ -f .env.test ]; then set -a; . ./.env.test; set +a; fi
if [ -z "${PAYMENT_BOT_TOKEN:-}" ]; then
  echo "ERROR: PAYMENT_BOT_TOKEN is empty in .env.test — add the payment"
  echo "bot token on this server only (never in chat), then run again."
  exit 1
fi
if alive payment-bot; then
  echo "Payment bot already running (pid $(cat runtime/payment-bot.pid))."
  echo "Restart it with:"
  echo "  kill \$(cat runtime/payment-bot.pid); sleep 2; bash start-payment-bot.sh"
  exit 0
fi

echo "Starting payment bot test service (polling, mock only) ..."
PAYMENT_BOT_TEST=1 \
  CASINO_LEDGER_TEST_DB="$ROOT/runtime/ledger.db" \
  PAYMENT_BOT_STATE_DIR="$ROOT/runtime/payment-bot-state" \
  PAYMENT_BOT_USERNAME="${PAYMENT_BOT_USERNAME:-@Botsaz_yeah_bot}" \
  PAYMENT_ADMIN_ID="${PAYMENT_ADMIN_ID:-704758220}" \
  CASINO_PUBLIC_BASE_URL="${CASINO_PUBLIC_BASE_URL:-}" \
  TELEGRAM_MINI_APP_URL="${TELEGRAM_MINI_APP_URL:-}" \
  PAYMENT_HOT_WALLET="${PAYMENT_HOT_WALLET:-}" \
  nohup python3 -m payment_bot.service > runtime/logs/payment-bot.log 2>&1 &
echo $! > runtime/payment-bot.pid
sleep 2
if alive payment-bot; then
  echo "Payment bot is up (pid $(cat runtime/payment-bot.pid))."
  echo "Log: runtime/logs/payment-bot.log"
  echo "On the phone: open @Botsaz_yeah_bot and send /start"
else
  echo "ERROR: payment bot did not stay up — see runtime/logs/payment-bot.log"
  tail -n 20 runtime/logs/payment-bot.log 2>/dev/null
  exit 1
fi
