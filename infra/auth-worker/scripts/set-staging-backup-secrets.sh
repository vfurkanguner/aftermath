#!/bin/sh
# Turns on backups for the test deployment (wrangler.staging.jsonc). Asks for an R2 token of its backup
# bucket (Object Read & Write, that bucket only), tries it, and stores it as the Worker's secrets with a
# new password key. The token is not shown or written to disk. Run it once: a new password key makes older backups unreadable.
set -eu
cd "$(dirname "$0")/.."
WRANGLER="${WRANGLER:-node_modules/.bin/wrangler}"
BUCKET=aftermath-backups-staging
fail() { echo "$*" >&2; exit 1; }
trap 'stty echo 2>/dev/null || true' EXIT
trap 'exit 130' INT TERM

ACCOUNT="$($WRANGLER whoami 2>/dev/null | grep -oE '[0-9a-f]{32}' | sort -u)"
case "$ACCOUNT" in ????????????????????????????????) ;; *) fail "wrangler is not signed in to one Cloudflare account." ;; esac
printf 'Access Key ID: '
read -r KEY_ID
case "$KEY_ID" in "" | *[!0-9a-f]*) fail "That is not an access key id. Nothing was changed." ;; esac
printf 'Token value (the first one on the page; it stays hidden): '
stty -echo; read -r TOKEN; stty echo; printf '\n'
case "$TOKEN" in "" | *[!A-Za-z0-9_-]*) fail "That is not a token value. Nothing was changed." ;; esac

MADE="$(printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" | curl -sS -K - -H 'Content-Type: application/json' \
  -d "{\"bucket\":\"$BUCKET\",\"parentAccessKeyId\":\"$KEY_ID\",\"permission\":\"object-read-write\",\"ttlSeconds\":900,\"prefixes\":[\"hosts/try/\"]}" \
  "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT/r2/temp-access-credentials" | jq -r '.success // false')"
[ "$MADE" = true ] || fail "Cloudflare did not accept them for $BUCKET. Nothing was changed."

put() { printf %s "$2" | $WRANGLER secret put "$1" -c wrangler.staging.jsonc >/dev/null || fail "$1 was not stored."; echo "  $1 stored"; }
put BACKUP_ACCOUNT_ID "$ACCOUNT"
put BACKUP_PARENT_KEY_ID "$KEY_ID"
put BACKUP_API_TOKEN "$TOKEN"
put BACKUP_PASSWORD_KEY "$(openssl rand -hex 32)"
echo "Done."
