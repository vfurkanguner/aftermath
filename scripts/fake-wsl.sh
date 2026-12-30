#!/bin/bash
# TEST ONLY: `wsl.exe` for scripts/check-windows-app.mjs. What the app runs "in Linux" runs here, in a
# home of its own; what would change the system (root's scripts, an install) is only written down.
# State in $AFTERMATH_FAKE_WSL: `none` (no WSL), `empty` (WSL without a Linux), `ready`.
state="$AFTERMATH_FAKE_WSL/state" log="$AFTERMATH_FAKE_WSL/log" home="$AFTERMATH_FAKE_WSL/home"
echo "$*" >> "$log"
case "$1" in
  --status) [ "$(cat "$state")" != none ] ;;
  --list)
    [ "$(cat "$state")" = ready ] || { echo "Windows Subsystem for Linux has no installed distributions."; exit 1; }
    printf '  NAME                   STATE           VERSION\r\n* docker-desktop         Running         2\r\n  Ubuntu                 Stopped         2\r\n' ;;
  --install)
    [ -e "$AFTERMATH_FAKE_WSL/offline" ] && { rm "$AFTERMATH_FAKE_WSL/offline"; echo "Failed to fetch the list distribution."; exit 1; }
    sleep 1; echo ready > "$state" ;;
  --terminate) ;;
  -d)
    [ "$(cat "$state")" = ready ] || exit 1
    if [ "$3" = "-u" ]; then
      script="$(cat)"; printf '%s\n' "$script" >> "$AFTERMATH_FAKE_WSL/root-scripts"
      case "$script" in *useradd*) echo made ;;
        # The tools are "installed": names on the PATH that do nothing.
        *) mkdir -p "$AFTERMATH_FAKE_WSL/bin"; for t in bwrap socat rg; do printf '#!/bin/sh\nexit 1\n' > "$AFTERMATH_FAKE_WSL/bin/$t"; chmod +x "$AFTERMATH_FAKE_WSL/bin/$t"; done; sleep 1 ;;
      esac
      exit 0
    fi
    mkdir -p "$home"; cd "$home" || exit 1
    # Nothing of the test's own environment comes along, as nothing of Windows' does.
    exec env -i HOME="$home" USER=me SHELL=/bin/bash LANG=C.UTF-8 PATH="/usr/local/bin:/usr/bin:/bin:$AFTERMATH_FAKE_WSL/bin" bash -s ;;
  *) echo "fake-wsl: $*" >&2; exit 1 ;;
esac
