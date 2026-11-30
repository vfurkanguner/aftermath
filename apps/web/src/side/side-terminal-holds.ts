import { holdTerminal } from "@/terminal/terminal-client";
import { allSideTerminalIds, subscribeSideTabs } from "./side-tabs-store";

/*
 * A column terminal tab's PTY lives until its tab closes, while its view mounts only when the tab
 * is the active chat's active tab. The server reaps a PTY nobody has attached to for
 * `TERMINAL_DETACHED_TTL_MS` (a stale layout, a window closed without quitting), so every column
 * PTY is held (`HoldTerminal`) for as long as its tab exists, whether its view is mounted or not.
 * A hold carries no output (a hidden shell's output goes to the server's scrollback ring only) and
 * never competes with the view's attachment. It is scoped to the connection: a closed or crashed
 * renderer lets go, and the TTL reaps what it left behind.
 */

/** Holds by terminal id: their disposers. */
const held = new Map<string, () => void>();
/** Terminals whose shell ended or that the server no longer knows: never held again. */
const over = new Set<string>();

let subscribed = false;

const hold = (terminalId: string): void => {
  const dispose = holdTerminal(terminalId, () => {
    // `exit` or `gone`: the hold let go by itself.
    held.delete(terminalId);
    over.add(terminalId);
  });
  held.set(terminalId, dispose);
};

/** Holds every column PTY a tab holds, and lets go of the PTYs of closed tabs. */
const sync = (): void => {
  const ids = allSideTerminalIds();
  for (const [id, dispose] of held) {
    if (ids.has(id)) continue;
    held.delete(id);
    dispose();
  }
  for (const id of over) if (!ids.has(id)) over.delete(id);
  for (const id of ids) if (!held.has(id) && !over.has(id)) hold(id);
};

/** Starts following the column's tab sets (once; the first column PTY's open calls it). */
export const startSideTerminalHolds = (): void => {
  if (subscribed) return;
  subscribed = true;
  subscribeSideTabs(sync);
  sync();
};

/** Diagnostics: the column PTYs held now. */
export const sideTerminalHoldsDiagnostics = (): { holds: number } => ({ holds: held.size });
