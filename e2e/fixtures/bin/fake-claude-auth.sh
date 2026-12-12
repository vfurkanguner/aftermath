#!/bin/sh
# Phase 9 E2E stand-in for `claude auth login|logout|status` (AFTERMATH_TEST_ACCOUNT_CLI).
# Prints the config dir it was given and its argv, then the NAMES (never the values) of the env
# keys matching ^(AFTERMATH_|ANTHROPIC_|CLAUDE_), one per line, so a test can prove what reached
# an account terminal. Exits with the number in $CLAUDE_CONFIG_DIR/.fake-status, or 1.
# `auth status` with $CLAUDE_CONFIG_DIR/.fake-identity present prints that file instead (the
# `--json` login the server reads as the account's identity).
# The default account (no $CLAUDE_CONFIG_DIR: the CLI's own ~/.claude) reads $HOME/.claude/.fake-status.
identity_file="$CLAUDE_CONFIG_DIR/.fake-identity"
if [ "$1 $2" = "auth status" ] && [ -n "$CLAUDE_CONFIG_DIR" ] && [ -f "$identity_file" ]; then
  cat "$identity_file"
  status_file="$CLAUDE_CONFIG_DIR/.fake-status"
  [ -f "$status_file" ] && exit "$(cat "$status_file")"
  exit 1
fi
echo "CONFIG=$CLAUDE_CONFIG_DIR ARGS=$*"
env | cut -d= -f1 | grep -E '^(AFTERMATH_|ANTHROPIC_|CLAUDE_)' | sort -u | while read -r key; do
  echo "ENVKEY $key"
done
echo "ENVKEYS-END"
status_file="$CLAUDE_CONFIG_DIR/.fake-status"
if [ -n "$CLAUDE_CONFIG_DIR" ] && [ -f "$status_file" ]; then
  exit "$(cat "$status_file")"
fi
if [ -z "$CLAUDE_CONFIG_DIR" ] && [ -f "$HOME/.claude/.fake-status" ]; then
  exit "$(cat "$HOME/.claude/.fake-status")"
fi
exit 1
