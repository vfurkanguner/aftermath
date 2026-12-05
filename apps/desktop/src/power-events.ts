import type { SHELL_TO_SERVER } from "@aftermath/contracts";

/*
 * C1 §5: the Mac going to sleep and waking reach the server's board (`KanbanEngine.onPower`) as
 * `{ type: "power", event }` over the utility-process channel. On the wake, a card run's retry
 * whose failure the sleep caused starts at once instead of after its backoff. A respawned server
 * hears only the events after it started (the board then has no suspend to compare with).
 */

type PowerEvent = "suspend" | "resume";

/** The part of Electron's `powerMonitor` this module uses (a fake in tests). */
export interface PowerMonitorLike {
  on(event: PowerEvent, listener: () => void): unknown;
  off(event: PowerEvent, listener: () => void): unknown;
}

/** Forwards `suspend` and `resume` to `post`. Returns the uninstall. */
export const installPowerEvents = (monitor: PowerMonitorLike, post: (m: SHELL_TO_SERVER) => void): (() => void) => {
  const onSuspend = () => post({ type: "power", event: "suspend" });
  const onResume = () => post({ type: "power", event: "resume" });
  monitor.on("suspend", onSuspend);
  monitor.on("resume", onResume);
  return () => {
    monitor.off("suspend", onSuspend);
    monitor.off("resume", onResume);
  };
};
