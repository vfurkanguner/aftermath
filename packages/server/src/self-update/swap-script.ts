/*
 * Self-update: the detached shell script that swaps the running `.app` for a freshly built one.
 * The server writes it and starts it in its own session; it outlives the app it quits.
 *
 *   1. Removes the healthy marker, quits the app (Apple Events), waits for its pid to exit
 *      (TERM after the grace; gives up, leaving the app as it is, if it still runs).
 *   2. Moves the running bundle to `<bundle>.old` and `ditto`s the new one in its place
 *      (a failed copy puts `.old` back), then `open`s it.
 *   3. Waits for the new app to write the healthy marker holding the new sha. None within the
 *      health timeout: the sha is marked bad, the new app is quit, `.old` is restored and opened.
 *
 * Every step logs to `logFile` (~/Library/Logs/aftermath-swap.log).
 */

export interface SwapScriptInput {
  /** The running app's bundle (`/Applications/Aftermath.app`). */
  readonly appBundle: string;
  /** The freshly built bundle. */
  readonly newBundle: string;
  /** The running app's (desktop main process) pid. */
  readonly appPid: number;
  /** The bundle ids the quit is sent to: the app's, and any it ran under before (a rename). */
  readonly appIds: readonly string[];
  /** The file the new app writes its build sha into once it booted. */
  readonly healthyMarker: string;
  /** One sha per line; the rollback appends the new sha. */
  readonly badShasFile: string;
  /** The commit the new bundle was built from. */
  readonly sha: string;
  readonly logFile: string;
  /** Seconds the new app has to report healthy. */
  readonly healthTimeoutS?: number;
  /** Seconds the running app has to quit before it is sent TERM. */
  readonly quitTimeoutS?: number;
}

export const HEALTH_TIMEOUT_S = 90;
export const QUIT_TIMEOUT_S = 120;

/** A POSIX shell single-quoted literal: safe for any string (spaces, quotes, `$`, newlines). */
export const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

const BUNDLE_ID = /^[A-Za-z0-9.-]+$/;
const SHA = /^[0-9a-f]{40}$/;

export const swapScript = (i: SwapScriptInput): string => {
  if (!Number.isInteger(i.appPid) || i.appPid <= 1) throw new Error(`bad pid ${i.appPid}`);
  if (i.appIds.length === 0) throw new Error("no bundle id to quit");
  for (const id of i.appIds) if (!BUNDLE_ID.test(id)) throw new Error(`bad bundle id ${id}`);
  if (!SHA.test(i.sha)) throw new Error(`bad sha ${i.sha}`);
  for (const p of [i.appBundle, i.newBundle, i.healthyMarker, i.badShasFile, i.logFile]) {
    if (!p.startsWith("/")) throw new Error(`not an absolute path: ${p}`);
  }
  if (i.appBundle === i.newBundle) throw new Error("the new bundle is the running one");
  const health = i.healthTimeoutS ?? HEALTH_TIMEOUT_S;
  const quit = i.quitTimeoutS ?? QUIT_TIMEOUT_S;
  const quitApp = i.appIds.map((id) => `osascript -e ${shQuote(`tell application id "${id}" to quit`)} >>"$LOG" 2>&1 || true`).join("\n");
  return `#!/bin/bash
# Aftermath self-update swap (generated). Runs detached from the app it replaces.
set -u
LOG=${shQuote(i.logFile)}
APP=${shQuote(i.appBundle)}
OLD=${shQuote(`${i.appBundle}.old`)}
NEW=${shQuote(i.newBundle)}
PID=${i.appPid}
SHA=${shQuote(i.sha)}
MARKER=${shQuote(i.healthyMarker)}
BAD=${shQuote(i.badShasFile)}
log() { printf '%s %s\\n' "$(date '+%Y-%m-%dT%H:%M:%S')" "$*" >> "$LOG"; }

log "swap to $SHA: quitting pid $PID"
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
  log "pid $PID did not exit: swap abandoned, the running app is left as it is"
  exit 1
fi

rm -rf "$OLD"
if ! mv "$APP" "$OLD"; then
  # The app has already quit: without the mark, the reopened app would rebuild and quit again.
  log "could not move $APP aside: $SHA marked bad, reopening it"
  echo "$SHA" >> "$BAD"
  open "$APP"
  exit 1
fi
if ! ditto "$NEW" "$APP"; then
  log "ditto failed: restoring the old app"
  rm -rf "$APP"
  mv "$OLD" "$APP"
  echo "$SHA" >> "$BAD"
  open "$APP"
  exit 1
fi
log "installed $SHA: opening"
open "$APP"

i=0
while [ "$i" -lt ${health} ]; do
  if [ -f "$MARKER" ] && [ "$(cat "$MARKER")" = "$SHA" ]; then
    log "healthy after \${i}s"
    exit 0
  fi
  sleep 1
  i=$((i + 1))
done

log "no healthy marker after ${health}s: rolling back, $SHA marked bad"
echo "$SHA" >> "$BAD"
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
