#!/bin/sh
# The cloud host of cloud-5-composer.spec.ts: `claude auth login` as on a machine without a browser. It
# prints its link, waits for the page's code and is then signed in (`auth status` exits 0).
# Everything else is `fake-claude-auth.sh`.
if [ "$1 $2" = "auth login" ]; then
  echo "Opening browser to sign in…"
  echo "If the browser didn't open, visit: https://claude.test/oauth/authorize?code=true&state=e2e"
  printf "Paste code here if prompted > "
  read -r code
  [ "$code" = "e2e-code" ] || { echo "Invalid code"; exit 1; }
  mkdir -p "$HOME/.claude"
  echo 0 > "$HOME/.claude/.fake-status"
  echo "Login successful"
  exit 0
fi
exec "$(dirname "$0")/fake-claude-auth.sh" "$@"
