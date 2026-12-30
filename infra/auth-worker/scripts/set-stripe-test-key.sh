#!/bin/sh
# Asks for a Stripe TEST secret key (nothing is shown while you paste) and keeps it in .dev.vars, which
# git ignores and only you can read. `wrangler dev` and test/stripe-live.test.ts read it from there.
set -eu
FILE="$(cd "$(dirname "$0")/.." && pwd)/.dev.vars"
trap 'stty echo 2>/dev/null || true' EXIT
trap 'exit 130' INT TERM
printf 'Stripe test secret key (sk_test_...): '
stty -echo
read -r KEY
stty echo
printf '\n'
case "$KEY" in
  *[!A-Za-z0-9_]*) echo "That is not a Stripe key. Nothing was saved."; exit 1 ;;
  sk_test_?* | rk_test_?*) ;;
  *) echo "That is not a test key (sk_test_... or rk_test_...). Nothing was saved."; exit 1 ;;
esac
umask 077
touch "$FILE"
chmod 600 "$FILE"
REST="$(grep -v '^STRIPE_SECRET_KEY=' "$FILE" || true)"
{ [ -z "$REST" ] || printf '%s\n' "$REST"; printf 'STRIPE_SECRET_KEY=%s\n' "$KEY"; } > "$FILE"
echo "Saved for tests."
