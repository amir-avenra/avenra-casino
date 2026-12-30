#!/usr/bin/env bash
# Later-stage automated signer: Amir enters the secret key/seed ONLY on
# this server, hidden input, stored AES-256-GCM encrypted (chmod 600).
# Never send the secret in chat; it is never printed or logged here.
set -u
cd "$(dirname "$0")"
mkdir -p runtime
exec python3 -m payment_completion.signer setup \
  "${1:-runtime/signer-secret.enc}"
