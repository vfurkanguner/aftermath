import { expect, type ElectronApplication } from "@playwright/test";

/*
 * Phase 9: the main process's notification recording sink (Task 4). In unpackaged E2E
 * (`!app.isPackaged && AFTERMATH_E2E_HIDDEN=1`) the main never calls `Notification.show()`: it
 * records every `notify` on `globalThis.__aftermathNotify.log`, `click(id)` runs the click path
 * minus the window calls, and `setWindowState` stands in for the real window's focus/visibility
 * (default `{ focused: false, visible: false }`). Nothing here ever shows anything on screen.
 * Titles and bodies are fixed copy plus names; tests assert them, evidence keeps counts.
 */

export type NotifyEntry = { at: number; id: string; title: string; body: string; silent: boolean; closedAt?: number };
export type WindowState = { focused: boolean; visible: boolean };

const SINK_TIMEOUT_MS = 10_000;
const POLL_MS = 50;

type Sink = {
  log: NotifyEntry[];
  click: (id: string) => void;
  setWindowState: (s: WindowState) => void;
  live: () => number;
};

/** A copy of the sink's log; throws when the sink is missing (a packaged or non-hidden main). */
export async function notifyLog(app: ElectronApplication): Promise<NotifyEntry[]> {
  const log = await app.evaluate(() => {
    const sink = (globalThis as unknown as { __aftermathNotify?: Sink }).__aftermathNotify;
    return sink === undefined ? null : sink.log.map((e) => ({ ...e }));
  });
  if (log === null) throw new Error("globalThis.__aftermathNotify is missing: the recording sink is not installed");
  return log;
}

/** Clicks a recorded notification through the sink (the main posts `notification-click`). */
export async function clickNotification(app: ElectronApplication, id: string): Promise<void> {
  await app.evaluate((_electron, notificationId) => {
    const sink = (globalThis as unknown as { __aftermathNotify?: Sink }).__aftermathNotify;
    if (sink === undefined) throw new Error("no notification sink");
    sink.click(notificationId);
  }, id);
}

/** What the server is told about the window (in E2E only the sink sets it). */
export async function setWindowState(app: ElectronApplication, state: WindowState): Promise<void> {
  await app.evaluate((_electron, s) => {
    const sink = (globalThis as unknown as { __aftermathNotify?: Sink }).__aftermathNotify;
    if (sink === undefined) throw new Error("no notification sink");
    sink.setWindowState(s);
  }, state);
}

/** The main's live `Notification` references (shown, not yet closed or clicked). */
export async function liveNotifications(app: ElectronApplication): Promise<number> {
  return app.evaluate(() => {
    const sink = (globalThis as unknown as { __aftermathNotify?: Sink }).__aftermathNotify;
    if (sink === undefined) throw new Error("no notification sink");
    return sink.live();
  });
}

/** Waits until the log holds an entry matching `pred` past index `from`; returns it. */
export async function waitForNotification(
  app: ElectronApplication,
  pred: (e: NotifyEntry) => boolean,
  opts: { from?: number; ms?: number } = {},
): Promise<NotifyEntry> {
  let found: NotifyEntry | undefined;
  await expect
    .poll(
      async () => {
        found = (await notifyLog(app)).slice(opts.from ?? 0).find(pred);
        return found !== undefined;
      },
      { timeout: opts.ms ?? SINK_TIMEOUT_MS, intervals: [POLL_MS] },
    )
    .toBe(true);
  return found!;
}

/** Entries recorded after index `from` (for "exactly one" / "none" checks after a quiet wait). */
export async function notificationsSince(app: ElectronApplication, from: number): Promise<NotifyEntry[]> {
  return (await notifyLog(app)).slice(from);
}
