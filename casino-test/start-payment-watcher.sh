#!/usr/bin/env bash
# Real-network stage: ONE watcher for deposits + manual-sign withdrawals
# (read-only RPC). No signer/key on server, no transaction sent by us:
# Amir signs himself in the hot-wallet app; this only observes + settles.
# Stop the old deposit-only watcher first so two runners never race.
# Public Toncenter + TonAPI endpoints are defaults in code when
# PAYMENT_REAL_DEPOSIT_TEST=1; API keys optional via .env.test:
#   PAYMENT_RPC_A_KEY=...  PAYMENT_RPC_B_KEY=...
# Optional overrides: PAYMENT_RPC_A_URL / PAYMENT_RPC_B_URL and
# PAYMENT_RPC_A_FALLBACK_URL / PAYMENT_RPC_B_FALLBACK_URL. Head failure
# no longer blocks credit; log detail shows provider+HTTP status.
set -u
cd "$(dirname "$0")"
ROOT="$PWD"
mkdir -p runtime/logs runtime/watcher-state
alive() {
  [ -f "runtime/$1.pid" ] || return 1
  pid="$(cat "runtime/$1.pid")"; kill -0 "$pid" 2>/dev/null || return 1
  if [ -r "/proc/$pid/cmdline" ]; then
    tr '\0' ' ' < "/proc/$pid/cmdline" | grep -q "payment_completion.runner" || return 1
  fi
  return 0
}
if [ -f .env.test ]; then set -a; . ./.env.test; set +a; fi
if [ -z "${PAYMENT_HOT_WALLET:-}" ]; then
  echo "ERROR: PAYMENT_HOT_WALLET empty in .env.test"; exit 1
fi
if alive payment-watcher; then
  echo "Payment watcher already running (pid $(cat runtime/payment-watcher.pid))."
  echo "Stop: kill \$(cat runtime/payment-watcher.pid)"
  exit 0
fi
echo "Starting REAL payment watcher: deposit + manual-sign withdrawal (Toncenter + TonAPI, read-only) ..."
PAYMENT_REAL_DEPOSIT_TEST=1 PAYMENT_REAL_WITHDRAWAL_TEST=1 PAYMENT_DEPOSIT_ONLY=0 \
  CASINO_LEDGER_TEST_DB="$ROOT/runtime/ledger.db" \
  PAYMENT_HOT_WALLET="$PAYMENT_HOT_WALLET" \
  PAYMENT_RPC_A_URL="${PAYMENT_RPC_A_URL:-https://toncenter.com}" \
  PAYMENT_RPC_B_URL="${PAYMENT_RPC_B_URL:-https://tonapi.io}" \
  PAYMENT_RPC_A_KEY="${PAYMENT_RPC_A_KEY:-}" \
  PAYMENT_RPC_B_KEY="${PAYMENT_RPC_B_KEY:-}" \
  PAYMENT_RPC_A_FALLBACK_URL="${PAYMENT_RPC_A_FALLBACK_URL:-}" \
  PAYMENT_RPC_B_FALLBACK_URL="${PAYMENT_RPC_B_FALLBACK_URL:-}" \
  PAYMENT_WATCHER_STATE_DIR="$ROOT/runtime/watcher-state" \
  PAYMENT_WATCHER_INTERVAL="${PAYMENT_WATCHER_INTERVAL:-10}" \
  nohup python3 -m payment_completion.runner --loop \
  > runtime/logs/payment-watcher.log 2>&1 &
echo $! > runtime/payment-watcher.pid
sleep 2
if alive payment-watcher; then
  echo "Payment watcher up (pid $(cat runtime/payment-watcher.pid))."
  echo "Log: runtime/logs/payment-watcher.log"
  tail -n 5 runtime/logs/payment-watcher.log || true
else
  echo "ERROR: payment watcher not running"; tail -n 30 runtime/logs/payment-watcher.log; exit 1
fi
