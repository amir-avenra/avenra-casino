#!/usr/bin/env bash
# Stop ONLY the test stack started by start-test.sh / start-tunnel.sh,
# by the exact PIDs recorded in runtime/. Never kills node generally,
# never touches live casino (3001) or exchange (3000).
set -u
cd "$(dirname "$0")"
for name in tunnel watcher casino ledger; do
  pidfile="runtime/$name.pid"
  if [ -f "$pidfile" ]; then
    pid="$(cat "$pidfile")"
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null
      for i in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
      kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null
      echo "stopped $name (pid $pid)"
    else
      echo "$name was not running (stale pid $pid)"
    fi
    rm -f "$pidfile"
  else
    echo "$name: no pid file, nothing to stop"
  fi
done
echo "Test stack stopped. Live ports 3000/3001 were not touched."
