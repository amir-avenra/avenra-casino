#!/usr/bin/env bash
set -u; cd "$(dirname "$0")"
python3 backup_ledger.py setup && bash backup-ledger.sh
