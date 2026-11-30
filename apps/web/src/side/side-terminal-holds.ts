import { attach } from "@/terminal/terminal-client";
import { allSideTerminalIds, subscribeSideTabs } from "./side-tabs-store";

/*
 * A column terminal tab's PTY lives until its tab closes, while its view mounts only when the tab
 * is the active chat's active tab. The server reaps a PTY nobody has been attached to for
 * `TERMINAL_DETACHED_TTL_MS` (a stale layout, a window closed without quitting), so a tab left in
 * the background for a minute would come back to a dead shell. Every column PTY whose view is not
 * mounted is therefore held by a background attachment here: its output is dropped as it arrives
 * (acked at once, so it never holds the shell back) and the server keeps the scrollback ring the
 * view replays when it mounts again. The server keeps one attachment per PTY and the last attach
 * wins, so a view takes over from the hold, and the hold is released as soon as the view mounts.
 */

/** Views mounted per terminal id (a moved view may mount before the old one unmounts). */
const viewed = new Map<string, number>();
/** Background attachments, by terminal id: their disposers. */
const held = new Map<string, () => void>();
/** PTYs the server no longer knows (closed, reaped, lost with a respawn): never held again. */
const gone = new Set<string>();

let subscribed = false;

const release = (terminalId: string): void => {
  const dispose = held.get(terminalId);
  if (dispose === undefined) return;
  held.delete(terminalId);
  dispose();
};

const hold = (terminalId: string): void => {
  const dispose = attach(terminalId, (e) => {
    // Closed, reaped or lost with a server respawn: nothing left to hold (the attach let go).
    if (e.type !== "gone") return;
    held.delete(terminalId);
    gone.add(terminalId);
  });
  held.set(terminalId, dispose);
};

/** Holds every column PTY with no mounted view, and lets go of the rest. */
const sync = (): void => {
  const ids = allSideTerminalIds();
  for (const id of held.keys()) if (!ids.has(id) || viewed.has(id)) release(id);
  for (const id of gone) if (!ids.has(id)) gone.delete(id);
  for (const id of ids) if (!viewed.has(id) && !held.has(id) && !gone.has(id)) hold(id);
};

/** Starts following the column's tab sets (once; the first column PTY's open calls it). */
export const startSideTerminalHolds = (): void => {
  if (subscribed) return;
  subscribed = true;
  subscribeSideTabs(sync);
  sync();
};

/**
 * A mounted view of `terminalId` (call after the view has attached, so its attach supersedes the
 * hold); returns its unmount, after which the PTY is held again.
 */
export const viewSideTerminal = (terminalId: string): (() => void) => {
  viewed.set(terminalId, (viewed.get(terminalId) ?? 0) + 1);
  release(terminalId);
  return () => {
    const n = (viewed.get(terminalId) ?? 1) - 1;
    if (n > 0) viewed.set(terminalId, n);
    else viewed.delete(terminalId);
    sync();
  };
};

/** Diagnostics: the column PTYs held in the background now. */
export const sideTerminalHoldsDiagnostics = (): { holds: number } => ({ holds: held.size });
