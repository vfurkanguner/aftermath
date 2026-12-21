/*
 * Release updates: the detached shell script that swaps the running `.app` for the verified release.
 * The server writes it and starts it in its own session; it outlives the app it quits.
 *
 *   0. Checks the new bundle's signature again (it waited in a user-writable directory); a failure
 *      leaves the running app as it is and marks the version bad.
 *   1. Removes the healthy marker, quits the app (Apple Events), waits for its pid to exit
 *      (TERM after the grace; gives up, leaving the app as it is, if it still runs).
 *   2. Moves the running bundle to `<bundle>.old` and `ditto`s the new one in its place
 *      (a failed copy, or a copy that fails the signature check, puts `.old` back), then `open`s it.
 *   3. Waits for the new app to write the healthy marker holding the new version. None within the
 *      health timeout: the version is marked bad (never offered again), the new app is quit, `.old`
 *      is restored and opened. Healthy: `.old` and the download are removed.
 *
 * Every step logs to `logFile` (~/Library/Logs/aftermath-update.log).
 */

export interface SwapScriptInput {
  /** The running app's bundle (`/Applications/Aftermath.app`). */
  readonly appBundle: string;
  /** The verified release's bundle (unpacked from its zip). */
  readonly newBundle: string;
  /** The download's directory, removed once the new app is healthy. */
  readonly downloadDir: string;
  /** The running app's (desktop main process) pid. */
  readonly appPid: number;
  /** The bundle ids the quit is sent to: the app's, and any it ran under before (a rename). */
  readonly appIds: readonly string[];
  /** The file the new app writes its version into once it booted. */
  readonly healthyMarker: string;
  /** One version per line; the rollback appends the new version. */
  readonly badVersionsFile: string;
  /** The release's version (`1.2.3`). */
  readonly version: string;
  readonly logFile: string;
  /**
   * The code requirement the new bundle must meet (verify.ts DEVELOPER_ID_REQUIREMENT). The bundle
   * was verified at download, but it then waits in a user-writable directory (for hours, while cards
   * run) and nothing re-checks it at launch (a fetched app has no quarantine flag): the script checks
   * it again before quitting the app, and the installed copy once more before opening it.
   */
  readonly codesignRequirement: string;
  /** Seconds the new app has to report healthy. */
  readonly healthTimeoutS?: number;
  /** Seconds the running app has to quit before it is sent TERM. */
  readonly quitTimeoutS?: number;
}

export const HEALTH_TIMEOUT_S = 120;
export const QUIT_TIMEOUT_S = 120;

/** A POSIX shell single-quoted literal: safe for any string (spaces, quotes, `$`, newlines). */
export const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

const BUNDLE_ID = /^[A-Za-z0-9.-]+$/;
const VERSION = /^\d+\.\d+\.\d+$/;

export const swapScript = (i: SwapScriptInput): string => {
  if (!Number.isInteger(i.appPid) || i.appPid <= 1) throw new Error(`bad pid ${i.appPid}`);
  if (i.appIds.length === 0) throw new Error("no bundle id to quit");
  for (const id of i.appIds) if (!BUNDLE_ID.test(id)) throw new Error(`bad bundle id ${id}`);
  if (!VERSION.test(i.version)) throw new Error(`bad version ${i.version}`);
  for (const p of [i.appBundle, i.newBundle, i.downloadDir, i.healthyMarker, i.badVersionsFile, i.logFile]) {
    if (!p.startsWith("/")) throw new Error(`not an absolute path: ${p}`);
  }
  if (i.appBundle === i.newBundle) throw new Error("the new bundle is the running one");
  const health = i.healthTimeoutS ?? HEALTH_TIMEOUT_S;
  const quit = i.quitTimeoutS ?? QUIT_TIMEOUT_S;
  const quitApp = i.appIds.map((id) => `osascript -e ${shQuote(`tell application id "${id}" to quit`)} >>"$LOG" 2>&1 || true`).join("\n");
  return `#!/bin/bash
# Aftermath release update swap (generated). Runs detached from the app it replaces.
set -u
LOG=${shQuote(i.logFile)}
APP=${shQuote(i.appBundle)}
OLD=${shQuote(`${i.appBundle}.old`)}
NEW=${shQuote(i.newBundle)}
DL=${shQuote(i.downloadDir)}
PID=${i.appPid}
VERSION=${shQuote(i.version)}
MARKER=${shQuote(i.healthyMarker)}
BAD=${shQuote(i.badVersionsFile)}
REQ=${shQuote(`=${i.codesignRequirement}`)}
log() { printf '%s %s\\n' "$(date '+%Y-%m-%dT%H:%M:%S')" "$*" >> "$LOG"; }
signed() { codesign --verify --deep --strict -R "$REQ" "$1" >> "$LOG" 2>&1; }

# Checked at download, then left in a user-writable directory: check again before anything changes.
if ! signed "$NEW"; then
  log "$NEW no longer passes the signature check: update abandoned, $VERSION marked bad"
  echo "$VERSION" >> "$BAD"
  rm -rf "$DL"
  exit 1
fi

log "update to $VERSION: quitting pid $PID"
rm -f "$MARKER"
${quitApp}
i=0
while kill -0 "$PID" 2>/dev/null && [ "$i" -lt ${quit} ]; do sleep 1; i=$((i + 1)); done
if kill -0 "$PID" 2>/dev/null; then
  log "pid $PID still running after ${quit}s: TERM"
  kill -TERM "$PID" 2>/dev/null
  sleep 10
fi
if kill -0 "$PID" 2>/dev/null; then
  log "pid $PID did not exit: update abandoned, the running app is left as it is"
  exit 1
fi

rm -rf "$OLD"
if ! mv "$APP" "$OLD"; then
  # The app has already quit: without the mark, the reopened app would offer this update again at once.
  log "could not move $APP aside: $VERSION marked bad, reopening it"
  echo "$VERSION" >> "$BAD"
  open "$APP"
  exit 1
fi
if ! ditto "$NEW" "$APP"; then
  log "ditto failed: restoring the old app"
  rm -rf "$APP"
  mv "$OLD" "$APP"
  echo "$VERSION" >> "$BAD"
  open "$APP"
  exit 1
fi
if ! signed "$APP"; then
  log "the installed copy fails the signature check: restoring the old app, $VERSION marked bad"
  rm -rf "$APP"
  mv "$OLD" "$APP"
  echo "$VERSION" >> "$BAD"
  rm -rf "$DL"
  open "$APP"
  exit 1
fi
log "installed $VERSION: opening"
open "$APP"

i=0
while [ "$i" -lt ${health} ]; do
  if [ -f "$MARKER" ] && [ "$(cat "$MARKER")" = "$VERSION" ]; then
    log "healthy after \${i}s"
    rm -rf "$OLD" "$DL"
    exit 0
  fi
  sleep 1
  i=$((i + 1))
done

log "no healthy marker after ${health}s: rolling back, $VERSION marked bad"
echo "$VERSION" >> "$BAD"
${quitApp}
i=0
while pgrep -f -- "$APP/Contents/MacOS/" >/dev/null 2>&1 && [ "$i" -lt 30 ]; do sleep 1; i=$((i + 1)); done
pkill -9 -f -- "$APP/Contents/MacOS/" 2>/dev/null
sleep 1
if [ ! -d "$OLD" ]; then
  log "$OLD is missing: cannot roll back, leaving the new app in place"
  open "$APP"
  exit 1
fi
rm -rf "$APP"
mv "$OLD" "$APP"
log "restored the old app: opening"
open "$APP"
exit 1
`;
};
