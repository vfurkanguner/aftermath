#!/bin/sh
# Turns on backups for the test deployment (wrangler.staging.jsonc). Asks for an R2 token of its backup
# bucket (Object Read & Write, that bucket only), tries it, and stores it as the Worker's secrets with a
# password key. The secret is not shown or written to disk. Run again, it replaces the
# token and keeps the password key: with another one, older backups could not be read.
set -eu
cd "$(dirname "$0")/.."
WRANGLER="${WRANGLER:-node_modules/.bin/wrangler}"
BUCKET=aftermath-backups-staging
fail() { echo "$*" >&2; exit 1; }
trap 'stty echo 2>/dev/null || true' EXIT
trap 'exit 130' INT TERM

ACCOUNT="$($WRANGLER whoami 2>/dev/null | grep -oE '[0-9a-f]{32}' | sort -u)"
case "$ACCOUNT" in ????????????????????????????????) ;; *) fail "wrangler is not signed in to one Cloudflare account." ;; esac
SECRETS="$($WRANGLER secret list -c wrangler.staging.jsonc 2>/dev/null)" || fail "The Worker's secrets could not be listed."
case "$SECRETS" in *'"name"'* | *'[]'*) ;; *) fail "The Worker's secrets could not be listed." ;; esac
printf 'Access Key ID: '
read -r KEY_ID
case "$KEY_ID" in "" | *[!0-9a-f]*) fail "That is not an access key id. Nothing was changed." ;; esac
printf 'Secret Access Key (it stays hidden): '
stty -echo; read -r SECRET; stty echo; printf '\n'
case "$SECRET" in "" | *[!A-Za-z0-9_-]*) fail "That is not a secret access key. Nothing was changed." ;; esac
# The page's Token value does too: the secret access key is its SHA-256.
printf %s "$SECRET" | grep -Eqx '[0-9a-f]{64}' || SECRET="$(printf %s "$SECRET" | shasum -a 256 | cut -c1-64)"

printf '%s\n%s\n%s\n%s\n' "$ACCOUNT" "$BUCKET" "$KEY_ID" "$SECRET" | node scripts/try-backup-key.mjs || fail "Nothing was changed."

put() { printf %s "$2" | $WRANGLER secret put "$1" -c wrangler.staging.jsonc >/dev/null || fail "$1 was not stored."; echo "  $1 stored"; }
put BACKUP_ACCOUNT_ID "$ACCOUNT"
put BACKUP_PARENT_KEY_ID "$KEY_ID"
put BACKUP_SECRET_KEY "$SECRET"
case "$SECRETS" in
  *'"BACKUP_PASSWORD_KEY"'*) echo "  BACKUP_PASSWORD_KEY kept" ;;
  *) put BACKUP_PASSWORD_KEY "$(openssl rand -hex 32)" ;;
esac
echo "Done."
