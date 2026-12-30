#!/bin/sh
# The owner's one step for the test deployment (wrangler.staging.jsonc). Asks for the testers' emails and
# a Hetzner token, takes the Stripe test key from .dev.vars, makes Stripe's webhook, and stores them as the
# Worker's secrets. Nothing is shown or written to disk. Run it again to change them (Stripe then gets a new webhook for the old one).
#
# The Hetzner project must be a new, empty one: the test deployment removes servers it does not know.
set -eu
cd "$(dirname "$0")/.."
URL="https://auth.staging.getaftermath.co/stripe/webhook"
WRANGLER="${WRANGLER:-npx --no-install wrangler}"
fail() { echo "$*" >&2; exit 1; }
trap 'stty echo 2>/dev/null || true' EXIT
trap 'exit 130' INT TERM

STRIPE="$(sed -n 's/^STRIPE_SECRET_KEY=//p' .dev.vars 2>/dev/null || true)"
case "$STRIPE" in sk_test_* | rk_test_*) ;; *) fail "No Stripe test key yet: run scripts/set-stripe-test-key.sh first." ;; esac

printf 'Emails that may sign in to the test server (comma-separated): '
read -r TESTERS
case "$TESTERS" in *@*.*) ;; *) fail "No email given. Nothing was changed." ;; esac
printf 'Hetzner API token of the NEW, empty test project (Read & Write): '
stty -echo; read -r HETZNER; stty echo; printf '\n'
case "$HETZNER" in "" | *[!A-Za-z0-9]*) fail "That is not a Hetzner token. Nothing was changed." ;; esac

hetzner() { printf 'header = "Authorization: Bearer %s"\n' "$HETZNER" | curl -sS -K - "https://api.hetzner.cloud/v1/$1"; }
SERVERS="$(hetzner servers | jq -r '.meta.pagination.total_entries // "refused"')"
case "$SERVERS" in "" | *[!0-9]*) fail "Hetzner did not accept the token, or did not answer. Nothing was changed." ;; esac
if [ "$SERVERS" != 0 ]; then
  KNOWN="$(hetzner 'servers?label_selector=aftermath-deployment%3Dstaging' | jq -r '.meta.pagination.total_entries')"
  [ "$SERVERS" = "$KNOWN" ] || fail "That project has other servers in it. Make a new project for the test. Nothing was changed."
fi

stripe() { printf 'user = "%s:"\n' "$STRIPE" | curl -sS -K - "$@"; }
API=https://api.stripe.com/v1/webhook_endpoints
OLD="$(stripe "$API?limit=100" | jq -r --arg u "$URL" '.data[] | select(.url == $u) | .id')"
set --
for e in checkout.session.completed checkout.session.async_payment_succeeded customer.subscription.updated customer.subscription.deleted invoice.paid invoice.payment_failed payment_intent.succeeded charge.refunded charge.dispute.created charge.dispute.updated charge.dispute.closed; do
  set -- "$@" -d "enabled_events[]=$e"
done
HOOK="$(stripe "$API" -d "url=$URL" "$@" | jq -r '.secret // empty')"
[ -n "$HOOK" ] || fail "Stripe did not make the webhook. Nothing was stored."

put() { printf %s "$2" | $WRANGLER secret put "$1" -c wrangler.staging.jsonc >/dev/null || fail "$1 was not stored."; echo "  $1 stored"; }
put TESTERS "$TESTERS"
put STRIPE_SECRET_KEY "$STRIPE"
put STRIPE_WEBHOOK_SECRET "$HOOK"
for id in $OLD; do stripe -X DELETE "$API/$id" >/dev/null; done
put HETZNER_TOKEN "$HETZNER"
echo "Done."
