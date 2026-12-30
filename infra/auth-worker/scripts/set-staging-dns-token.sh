#!/bin/sh
# Lets the test deployment (wrangler.staging.jsonc) give hosts names of our own. Asks for a Cloudflare
# API token (Zone > DNS > Edit, the zone getaftermath.co only), tries it, and stores it as the Worker's
# secret with the zone's id. The token is not shown or written to disk. Run again, it replaces it.
set -eu
cd "$(dirname "$0")/.."
WRANGLER="${WRANGLER:-node_modules/.bin/wrangler}"
ZONE=getaftermath.co
DOMAIN=hosts.staging.getaftermath.co
fail() { echo "$*" >&2; exit 1; }
trap 'stty echo 2>/dev/null || true' EXIT
trap 'exit 130' INT TERM

$WRANGLER secret list -c wrangler.staging.jsonc >/dev/null 2>&1 || fail "wrangler is not signed in, or the test Worker is not there."
printf 'Cloudflare API token (it stays hidden): '
stty -echo; read -r TOKEN; stty echo; printf '\n'
case "$TOKEN" in "" | *[!A-Za-z0-9_-]*) fail "That is not an API token. Nothing was changed." ;; esac
try() { printf '%s\n%s\n%s\n%s\n' "$ZONE" "$DOMAIN" "$TOKEN" "$1" | node scripts/try-dns-token.mjs; }
CODE=0
ZONE_ID="$(try "")" || CODE=$?
if [ "$CODE" = 2 ]; then
  # A token for DNS alone may not be allowed to look its zone up.
  printf 'Zone ID of %s (its Overview page in Cloudflare, on the right): ' "$ZONE"
  read -r GIVEN
  CODE=0
  ZONE_ID="$(try "$GIVEN")" || CODE=$?
fi
[ "$CODE" = 0 ] || fail "Nothing was changed."

put() { printf %s "$2" | $WRANGLER secret put "$1" -c wrangler.staging.jsonc >/dev/null || fail "$1 was not stored."; echo "  $1 stored"; }
put CLOUD_DNS_ZONE_ID "$ZONE_ID"
put CLOUD_DNS_TOKEN "$TOKEN"
echo "Done."
