#!/usr/bin/env bash
# Interactive payment TEST env setup: asks values one by one and
# replaces them in .env.test (empty answer keeps the existing value).
# Token input is hidden (read -s), never printed or logged.
# Usage: bash setup-payment-env.sh [env-file]   (default .env.test)
set -u
cd "$(dirname "$0")"
ENV_FILE="${1:-.env.test}"
touch "$ENV_FILE"
chmod 600 "$ENV_FILE" 2>/dev/null || true

clean() {
  # Trim spaces, surrounding quotes and <> (paste artefacts).
  local v="$1"
  v="$(printf '%s' "$v" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  case "$v" in \"*\") v="${v#\"}"; v="${v%\"}";; \'*\') v="${v#\'}"; v="${v%\'}";; esac
  case "$v" in \<*\>) v="${v#<}"; v="${v%>}";; esac
  printf '%s' "$v" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//'
}

existing() {
  # First KEY= value in the env file, cleaned; empty if absent.
  local line
  line="$(grep -m1 "^$1=" "$ENV_FILE" 2>/dev/null || true)"
  [ -n "$line" ] && clean "${line#*=}" || printf ''
}

mask() {
  local v="$1"
  if [ -z "$v" ]; then printf '(empty)'
  elif [ "${#v}" -le 12 ]; then printf '%s…' "${v%????}"
  else printf '%s…%s' "$(printf '%s' "$v" | cut -c1-6)" "$(printf '%s' "$v" | rev | cut -c1-4 | rev)"; fi
}

valid_wallet() {
  python3 - "$1" <<'PY' 2>/dev/null
import sys
try:
    from payment_completion.providers import validate_ton_address
    sys.exit(0 if validate_ton_address(sys.argv[1]) else 1)
except Exception:
    a = sys.argv[1]
    sys.exit(0 if len(a) == 48 and a[:2] in ("EQ", "UQ", "kQ", "0Q") else 1)
PY
}

ask() {
  # ask KEY "label" "default" [hidden]
  local key="$1" label="$2" def="$3" hidden="${4:-}" val=""
  while true; do
    if [ "$hidden" = "hidden" ]; then
      if [ -n "$def" ]; then
        printf '%s [%s] (Enter = keep existing, input hidden): ' "$label" "$key" >&2
      else
        printf '%s [%s] (input hidden): ' "$label" "$key" >&2
      fi
      IFS= read -rs val || val=""
      printf '\n' >&2
    else
      if [ -n "$def" ]; then
        printf '%s [%s] (Enter = %s): ' "$label" "$key" "$(mask "$def")" >&2
      else
        printf '%s [%s]: ' "$label" "$key" >&2
      fi
      IFS= read -r val || val=""
    fi
    val="$(clean "$val")"
    [ -z "$val" ] && val="$def"
    case "$key" in
      PAYMENT_HOT_WALLET)
        if valid_wallet "$val"; then break; fi
        echo "  ! Invalid TON wallet address (checksum failed) — paste again." >&2;;
      PAYMENT_BOT_USERNAME)
        case "$val" in @*) ;; *) val="@$val";; esac
        if printf '%s' "$val" | grep -Eq '^@[A-Za-z0-9_]{5,}$'; then break; fi
        echo "  ! Invalid bot username — paste again." >&2;;
      PAYMENT_BOT_TOKEN)
        if printf '%s' "$val" | grep -Eq '^[0-9]+:[A-Za-z0-9_-]{30,}$'; then break; fi
        echo "  ! Token shape looks wrong (expected 123456:ABC...) — paste again." >&2
        def="";;
      PAYMENT_ADMIN_ID)
        if printf '%s' "$val" | grep -Eq '^[0-9]+$'; then break; fi
        echo "  ! Admin id must be digits only — paste again." >&2;;
      CASINO_PUBLIC_BASE_URL)
        val="${val%/}"
        case "$val" in https://*) break;; esac
        echo "  ! URL must start with https:// — paste again." >&2;;
      *) break;;
    esac
  done
  printf '%s' "$val"
}

echo "=== Payment test setup — paste each value, Enter keeps existing ===" >&2
DEF_WALLET="$(existing PAYMENT_HOT_WALLET)"
[ -z "$DEF_WALLET" ] && DEF_WALLET="UQCFr16_NczlmUbPR857nnPl7wChZU739TKxRZwQ7ljBg0Ll"
WALLET="$(ask PAYMENT_HOT_WALLET '1) Test wallet address' "$DEF_WALLET")"
DEF_USERNAME="$(existing PAYMENT_BOT_USERNAME)"
[ -z "$DEF_USERNAME" ] && DEF_USERNAME="@Botsaz_yeah_bot"
USERNAME="$(ask PAYMENT_BOT_USERNAME '2) Payment bot username' "$DEF_USERNAME")"
TOKEN="$(ask PAYMENT_BOT_TOKEN '3) Payment bot token (server only, never in chat)' "$(existing PAYMENT_BOT_TOKEN)" hidden)"
DEF_ADMIN="$(existing PAYMENT_ADMIN_ID)"
[ -z "$DEF_ADMIN" ] && DEF_ADMIN="704758220"
ADMIN_ID="$(ask PAYMENT_ADMIN_ID '4) Admin Telegram id' "$DEF_ADMIN")"
BASE_URL="$(ask CASINO_PUBLIC_BASE_URL '5) Current tunnel URL' "$(existing CASINO_PUBLIC_BASE_URL)")"

# Atomic replace: preserve other lines/comments, drop duplicate managed
# keys, append missing ones. Values arrive on stdin, never in argv/logs.
exec 3< <(printf '%s\n%s\n%s\n%s\n%s\n' "$WALLET" "$USERNAME" "$TOKEN" "$ADMIN_ID" "$BASE_URL")
ENV_FILE="$ENV_FILE" python3 - <<'PY'
import os, tempfile
keys = ["PAYMENT_HOT_WALLET", "PAYMENT_BOT_USERNAME", "PAYMENT_BOT_TOKEN",
        "PAYMENT_ADMIN_ID", "CASINO_PUBLIC_BASE_URL"]
with os.fdopen(3) as fh:
    values = dict(zip(keys, [l.rstrip("\n") for l in fh]))
path = os.environ["ENV_FILE"]
lines = []
if os.path.exists(path):
    with open(path, encoding="utf-8", errors="replace") as f:
        lines = f.read().splitlines()
out, done = [], set()
for line in lines:
    key = line.split("=", 1)[0].strip() if "=" in line and not line.lstrip().startswith("#") else None
    if key in values:
        if key not in done:
            out.append(f"{key}={values[key]}")
            done.add(key)
        continue  # drop duplicates of managed keys
    out.append(line)
for key in keys:
    if key not in done:
        out.append(f"{key}={values[key]}")
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(os.path.abspath(path)), prefix=".env.test.")
try:
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write("\n".join(out) + "\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)
except BaseException:
    try: os.unlink(tmp)
    except OSError: pass
    raise
PY
[ $? -eq 0 ] || { echo "ERROR: could not write $ENV_FILE" >&2; exit 1; }

echo "=== Saved to $ENV_FILE (masked) ===" >&2
echo "PAYMENT_HOT_WALLET=$(mask "$WALLET")" >&2
echo "PAYMENT_BOT_USERNAME=$USERNAME" >&2
echo "PAYMENT_BOT_TOKEN=set (hidden, ${#TOKEN} chars)" >&2
echo "PAYMENT_ADMIN_ID=$ADMIN_ID" >&2
echo "CASINO_PUBLIC_BASE_URL=$BASE_URL" >&2

if [ "$ENV_FILE" = ".env.test" ] && [ -f start-payment-bot.sh ]; then
  printf 'Start payment bot now? [y/N]: ' >&2
  IFS= read -r ans || ans=""
  case "$(clean "$ans")" in
    y|Y|yes|YES)
      if [ -f runtime/payment-bot.pid ]; then
        kill "$(cat runtime/payment-bot.pid)" 2>/dev/null; sleep 2
      fi
      bash start-payment-bot.sh;;
    *) echo "Not started. Start later with: bash start-payment-bot.sh" >&2;;
  esac
fi
