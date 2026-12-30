#!/bin/sh
# Opens Aftermath Cloud on the LIVE Worker (wrangler.jsonc): the owner's last step, once it is ready to be
# sold. Asks for the live Stripe key, a Hetzner token and an R2 token, tries each, makes Stripe's webhook,
# and stores them as the Worker's secrets. Nothing is changed before you type OPEN, and no secret is shown
# or written to disk; the backup password is put on the clipboard once, for you to keep.
#
# The settings in wrangler.jsonc must be deployed first: without prices, hosts would be free. The Hetzner
# token goes in last, since it is what opens the cloud. Run again, it replaces the keys and keeps the
# backup password: with another one, older backups could not be read.
set -eu
cd "$(dirname "$0")/.."
WRANGLER="${WRANGLER:-node_modules/.bin/wrangler}"
CONFIG=wrangler.jsonc
fail() { echo "$*" >&2; exit 1; }
trap 'stty echo 2>/dev/null || true' EXIT
trap 'exit 130' INT TERM
# Asks for a secret, hidden while it is pasted, into $REPLY_TEXT.
hidden() { printf '%s (it stays hidden): ' "$1"; stty -echo; read -r REPLY_TEXT; stty echo; printf '\n'; }

# ---- What is deployed now
echo "Reading the live Worker's settings..."
VERSION="$($WRANGLER deployments status -c $CONFIG --json 2>/dev/null | jq -r 'if (.versions | length) == 1 then .versions[0].version_id else empty end')" || VERSION=
[ -n "$VERSION" ] || fail "The live Worker's deployment could not be read. Is wrangler signed in? Nothing was changed."
BINDINGS="$($WRANGLER versions view "$VERSION" -c $CONFIG --json 2>/dev/null | jq -c '.resources.bindings')" || BINDINGS=
case "$BINDINGS" in '['*) ;; *) fail "The live Worker's settings could not be read. Nothing was changed." ;; esac
setting() { printf %s "$BINDINGS" | jq -r --arg n "$1" '[.[] | select(.name == $n and .type == "plain_text") | .text][0] // empty'; }
AUTH_URL="$(setting AUTH_URL)"
DEPLOYMENT="$(setting CLOUD_DEPLOYMENT)"
BUCKET="$(setting BACKUP_BUCKET)"
OS_IMAGE="$(setting HETZNER_OS_IMAGE)"
MISSING=
for name in AUTH_URL CLOUD_DEPLOYMENT CLOUD_IMAGE CLOUD_PACKAGES BACKUP_BUCKET; do
  [ -n "$(setting $name)" ] || MISSING="$MISSING $name"
done
[ "$(printf %s "$BINDINGS" | jq -r '[.[] | select(.name == "BACKUPS" and .type == "r2_bucket") | .bucket_name][0] // empty')" = "${BUCKET:-none}" ] || MISSING="$MISSING BACKUPS"
[ -z "$MISSING" ] || fail "The live Worker is not ready to sell yet. Add to $CONFIG and deploy first:$MISSING. Nothing was changed."
[ "$DEPLOYMENT" != staging ] || fail "CLOUD_DEPLOYMENT is 'staging' on the live Worker. Nothing was changed."
TAKEN="$(printf %s "$BINDINGS" | jq -r '[.[] | select(.type != "secret_text" and (.name | IN("BACKUP_ACCOUNT_ID", "BACKUP_PARENT_KEY_ID", "BACKUP_SECRET_KEY", "BACKUP_PASSWORD_KEY", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "HETZNER_TOKEN"))) | .name] | join(" ")')"
[ -z "$TAKEN" ] || fail "These are stored as secrets, so take them out of $CONFIG and deploy first: $TAKEN. Nothing was changed."
bound() { [ "$(printf %s "$BINDINGS" | jq -r --arg n "$1" 'any(.[]; .name == $n)')" = true ]; }
ACCOUNT="$($WRANGLER whoami 2>/dev/null | grep -oE '[0-9a-f]{32}' | sort -u)" || ACCOUNT=
case "$ACCOUNT" in ????????????????????????????????) ;; *) fail "wrangler is not signed in to one Cloudflare account. Nothing was changed." ;; esac

# ---- Stripe
hidden 'Stripe LIVE secret key (sk_live_...)'; STRIPE="$REPLY_TEXT"
case "$STRIPE" in *[!A-Za-z0-9_]*) fail "That is not a Stripe key. Nothing was changed." ;; sk_live_?*) ;; *) fail "That is not a live secret key (sk_live_...). Nothing was changed." ;; esac
stripe() { printf 'user = "%s:"\n' "$STRIPE" | curl -sS -K - "$@"; }
SELLER="$(stripe https://api.stripe.com/v1/account | jq -r 'select(.id) | "\(.settings.dashboard.display_name // .business_profile.name // "no name") (\(.id))|\(.charges_enabled)"')" || SELLER=
[ -n "$SELLER" ] || fail "Stripe did not accept the key, or it may not read the account. Nothing was changed."
[ "${SELLER##*|}" = true ] || fail "Stripe account ${SELLER%|*} cannot take payments yet. Nothing was changed."
HOOK_URL="$AUTH_URL/stripe/webhook"
API=https://api.stripe.com/v1/webhook_endpoints
OLD="$(stripe "$API?limit=100" | jq -r --arg u "$HOOK_URL" 'if (.data | type) == "array" then "listed", (.data[] | select(.url == $u) | .id) else empty end')" || OLD=
case "$OLD" in listed*) OLD="${OLD#listed}" ;; *) fail "The key may not read Stripe's webhooks. Nothing was changed." ;; esac
echo "  Stripe account: ${SELLER%|*}"

# ---- Hetzner: a project of its own, since the Worker removes servers it does not know
hidden 'Hetzner API token of the LIVE project (Read & Write)'; HETZNER="$REPLY_TEXT"
case "$HETZNER" in "" | *[!A-Za-z0-9]*) fail "That is not a Hetzner token. Nothing was changed." ;; esac
hetzner() { ASKED="$1"; shift; printf 'header = "Authorization: Bearer %s"\n' "$HETZNER" | curl -sS -K - "$@" "https://api.hetzner.cloud/v1/$ASKED"; }
count() { hetzner "$1" | jq -r '.meta.pagination.total_entries // empty'; }
FOUND=0
for kind in servers volumes primary_ips firewalls; do
  ALL="$(count "$kind?per_page=1")" || ALL=
  case "$ALL" in "" | *[!0-9]*) fail "Hetzner did not accept the token, or did not answer. Nothing was changed." ;; esac
  [ "$ALL" = 0 ] || [ "$ALL" = "$(count "$kind?per_page=1&label_selector=aftermath-deployment%3D$DEPLOYMENT")" ] ||
    fail "That Hetzner project holds other $kind. The live cloud needs a project of its own. Nothing was changed."
  FOUND=$((FOUND + ALL))
done
# A firewall without a name cannot be made: a token that may write is told so, one that may only read is not.
WRITE="$(hetzner firewalls -X POST -H 'content-type: application/json' -d '{}' | jq -r '.error.code // empty')" || WRITE=
[ "$WRITE" = invalid_input ] || fail "The Hetzner token may not write (${WRITE:-no answer}): make one with Read & Write. Nothing was changed."
if [ "$FOUND" = 0 ] && bound HETZNER_TOKEN; then
  printf 'The cloud is already open, and this Hetzner project is empty. Hosts in the project used until now would be cut off. Type NEW if that is meant: '
  read -r ANSWER
  [ "$ANSWER" = NEW ] || fail "Nothing was changed."
fi
case "$OS_IMAGE" in
  "" | *[!0-9]*) ;;
  *) [ "$(hetzner "images/$OS_IMAGE" | jq -r '.image.status // empty')" = available ] || fail "Snapshot $OS_IMAGE (HETZNER_OS_IMAGE) is not in that Hetzner project. Nothing was changed." ;;
esac
echo "  Hetzner token works"

# ---- R2, for backups
printf 'Access Key ID of the R2 token for %s: ' "$BUCKET"; read -r KEY_ID
case "$KEY_ID" in "" | *[!0-9a-f]*) fail "That is not an access key id. Nothing was changed." ;; esac
hidden 'Its Secret Access Key'; SECRET="$REPLY_TEXT"
case "$SECRET" in "" | *[!A-Za-z0-9_-]*) fail "That is not a secret access key. Nothing was changed." ;; esac
# The page's Token value does too: the secret access key is its SHA-256.
printf %s "$SECRET" | grep -Eqx '[0-9a-f]{64}' || SECRET="$(printf %s "$SECRET" | shasum -a 256 | cut -c1-64)"
printf '%s\n%s\n%s\n%s\n' "$ACCOUNT" "$BUCKET" "$KEY_ID" "$SECRET" | node scripts/try-backup-key.mjs || fail "Nothing was changed."

# ---- The switch
echo
echo "This opens Aftermath Cloud at $AUTH_URL to everyone who can sign in, with real payments to ${SELLER%|*}."
echo "Packages: $(setting CLOUD_PACKAGES)"
printf 'Type OPEN to go on: '; read -r ANSWER
[ "$ANSWER" = OPEN ] || fail "Nothing was changed."

set --
for e in checkout.session.completed checkout.session.async_payment_succeeded customer.subscription.updated customer.subscription.deleted invoice.paid invoice.payment_failed payment_intent.succeeded charge.refunded charge.dispute.created charge.dispute.updated charge.dispute.closed; do
  set -- "$@" -d "enabled_events[]=$e"
done
MADE="$(stripe "$API" -d "url=$HOOK_URL" "$@" | jq -r 'select(.secret) | "\(.id) \(.secret)"')" || MADE=
[ -n "$MADE" ] || fail "Stripe did not make the webhook. Nothing was stored."

PASSWORD=
if ! bound BACKUP_PASSWORD_KEY; then
  PASSWORD="$(openssl rand -hex 32)"
  printf %s "$PASSWORD" | pbcopy
  printf 'The backup password is on your clipboard. Without it no backup can be read: save it in your password manager, then press Return. '
  read -r _
  pbcopy </dev/null
fi

put() {
  printf %s "$2" | $WRANGLER secret put "$1" -c $CONFIG >/dev/null || fail "$1 was not stored, so the cloud was not opened by this run. Run this again."
  echo "  $1 stored"
}
if [ -n "$PASSWORD" ]; then
  (put BACKUP_PASSWORD_KEY "$PASSWORD") || fail "If the next run gives you a new backup password, keep that one instead."
fi
put BACKUP_ACCOUNT_ID "$ACCOUNT"
put BACKUP_PARENT_KEY_ID "$KEY_ID"
put BACKUP_SECRET_KEY "$SECRET"
put STRIPE_SECRET_KEY "$STRIPE"
put STRIPE_WEBHOOK_SECRET "${MADE#* }"
for id in $OLD; do stripe -X DELETE "$API/$id" | jq -e '.deleted == true' >/dev/null || echo "  Stripe's old webhook $id is still there: delete it in Stripe." >&2; done
put HETZNER_TOKEN "$HETZNER"
echo "Done. Aftermath Cloud is open."
