#!/usr/bin/env bash
# Manual or scheduled encrypted ledger backup + restore drill.
# Schedule example (daily 04:30 server time): 30 4 * * * cd ~/casino-test-fetch/casino-test && bash backup-ledger.sh >> runtime/logs/backup.log 2>&1
set -u; cd "$(dirname "$0")"; mkdir -p runtime/logs runtime/backups
python3 backup_ledger.py create
