#!/usr/bin/env bash
# Payment bot TEST service (@Botsaz_yeah_bot) — polling, mock settle,
# no real money, no real TON transaction. Token only from .env.test on
# this server; never printed. Does NOT restart the tunnel, casino or
# ledger, so the temporary tunnel link stays unchanged.
set -u
cd "$(dirname "$0")"
ROOT="$PWD"
mkdir -p runtime/logs runtime/payment-bot-state

alive() {
  [ -f "runtime/$1.pid" ] || return 1
  pid="$(cat "runtime/$1.pid")"
  kill -0 "$pid" 2>/dev/null || return 1
  # A stale pid file whose pid was reused by another process must not
  # read as "already running" while the bot itself is dead.
  if [ -r "/proc/$pid/cmdline" ]; then
    tr '\0' ' ' < "/proc/$pid/cmdline" | grep -q "payment_bot.service" || return 1
  fi
  return 0
}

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
  PAYMENT_REAL_DEPOSIT_TEST="${PAYMENT_REAL_DEPOSIT_TEST:-0}" \
  PAYMENT_REAL_WITHDRAWAL_TEST="${PAYMENT_REAL_WITHDRAWAL_TEST:-0}" \
  BACKUP_SEND_HOURS="${BACKUP_SEND_HOURS:-24}" \
  nohup python3 -m payment_bot.service > runtime/logs/payment-bot.log 2>&1 &
echo $! > runtime/payment-bot.pid
# Preflight (getMe + getWebhookInfo) can fail closed, e.g. a webhook
# left by the old bot-builder: wait for the polling line, not just
# for the process to exist.
for i in $(seq 1 20); do
  alive payment-bot || break
  grep -q "polling as" runtime/logs/payment-bot.log 2>/dev/null && break
  sleep 0.5
done
if alive payment-bot && grep -q "polling as" runtime/logs/payment-bot.log 2>/dev/null; then
  echo "Payment bot is up (pid $(cat runtime/payment-bot.pid))."
  echo "Log: runtime/logs/payment-bot.log"
  echo "On the phone: open @Botsaz_yeah_bot and send /start"
else
  echo "ERROR: payment bot is NOT answering — see runtime/logs/payment-bot.log"
  tail -n 20 runtime/logs/payment-bot.log 2>/dev/null
  exit 1
fi
