#!/bin/sh
# Phase 9 E2E stand-in for `claude auth login|logout|status` (AFTERMATH_TEST_ACCOUNT_CLI).
# Prints the config dir it was given and its argv, then the NAMES (never the values) of the env
# keys matching ^(AFTERMATH_|ANTHROPIC_|CLAUDE_), one per line, so a test can prove what reached
# an account terminal. Exits with the number in $CLAUDE_CONFIG_DIR/.fake-status, or 1.
echo "CONFIG=$CLAUDE_CONFIG_DIR ARGS=$*"
env | cut -d= -f1 | grep -E '^(AFTERMATH_|ANTHROPIC_|CLAUDE_)' | sort -u | while read -r key; do
  echo "ENVKEY $key"
done
echo "ENVKEYS-END"
status_file="$CLAUDE_CONFIG_DIR/.fake-status"
if [ -n "$CLAUDE_CONFIG_DIR" ] && [ -f "$status_file" ]; then
  exit "$(cat "$status_file")"
fi
exit 1
