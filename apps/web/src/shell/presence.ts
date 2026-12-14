import { PRESENCE_THREADS_MAX } from "@aftermath/contracts";
import type { DockviewApi } from "dockview-react";
import { Effect } from "effect";
import { call, onConnected } from "@/data/connection";
import { panelParams } from "@/dock/dock-store";

/*
 * Presence: which thread panels the owner can see right now, so the server can stay quiet about
 * a turn that finished in front of them. Computed from dockview (a panel its group shows) and
 * the document's visibility (a hidden or minimised window shows nothing). Sent only when the
 * set changes, debounced, and once per (re)connect: never per render, never on a timer.
 */

/** Quiet time after the last change before the report goes out. */
export const PRESENCE_DEBOUNCE_MS = 100;

/** A failed report is retried after these waits (doubling), at most this many times in a row. */
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_ATTEMPTS = 4;

let timer: ReturnType<typeof setTimeout> | null = null;

/** Diagnostics, counts only: pending debounce timers (0 or 1). */
export const presenceDiagnostics = (): { timers: number } => ({ timers: timer === null ? 0 : 1 });

/** The ids of the thread panels shown by their group; none while the page is hidden. */
export const visibleThreadIds = (api: DockviewApi): string[] => {
  if (document.visibilityState !== "visible") return [];
  const ids = new Set<string>();
  for (const panel of api.panels) {
    const p = panelParams(panel);
    if (p?.kind === "thread" && panel.api.isVisible) ids.add(p.threadId);
  }
  return [...ids].sort().slice(0, PRESENCE_THREADS_MAX);
};

/** Cloud 4b: the ids of the projects whose board panel its group shows; none while hidden. */
export const visibleBoardProjectIds = (api: DockviewApi): string[] => {
  if (document.visibilityState !== "visible") return [];
  const ids = new Set<string>();
  for (const panel of api.panels) {
    const p = panelParams(panel);
    if (p?.kind === "board" && panel.api.isVisible) ids.add(p.projectId);
  }
  return [...ids].sort().slice(0, PRESENCE_THREADS_MAX);
};

/*
 * Cloud 4b: the card drawers open now, per board (a board view holds at most one). Set by the
 * board view; a change reports again.
 */
const openDrawers = new Map<string, string>();
const drawerListeners = new Set<() => void>();

/** The board of `projectId` shows `cardId`'s drawer (null: none). */
export const setOpenCardDrawer = (projectId: string, cardId: string | null): void => {
  if ((openDrawers.get(projectId) ?? null) === cardId) return;
  if (cardId === null) openDrawers.delete(projectId);
  else openDrawers.set(projectId, cardId);
  for (const l of drawerListeners) l();
};

/** The ids of the cards whose drawer is open; none while the page is hidden. */
export const visibleCardIds = (): string[] =>
  document.visibilityState !== "visible" ? [] : [...new Set(openDrawers.values())].sort().slice(0, PRESENCE_THREADS_MAX);

const sameIds = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((id, i) => id === b[i]);

/**
 * Starts reporting for `api`; returns the disposer, which cancels the pending report and every
 * subscription it holds.
 */
export const startPresence = (api: DockviewApi): (() => void) => {
  /** What the server holds for this connection (a report's ids, joined); `null` before the first report of a connection. */
  let sent: readonly string[] | null = null;
  let disposed = false;
  /** Sequence of the latest report; only its reply may record `sent`. */
  let latest = 0;
  let failures = 0;
  const panelSubs = new Map<string, { dispose(): void }>();

  const send = (): void => {
    timer = null;
    if (disposed) return;
    const threadIds = visibleThreadIds(api);
    const cardIds = visibleCardIds();
    const boardIds = visibleBoardProjectIds(api);
    const ids = [...threadIds.map((id) => `t:${id}`), ...cardIds.map((id) => `c:${id}`), ...boardIds.map((id) => `b:${id}`)];
    if (sent !== null && sameIds(sent, ids)) return;
    latest += 1;
    const seq = latest;
    void call((c) =>
      c.ReportPresence({ visibleThreadIds: threadIds, visibleCardIds: cardIds, visibleBoardProjectIds: boardIds }),
    ).then((r) => {
      if (disposed || seq !== latest) return;
      if (r.ok) {
        sent = ids;
        failures = 0;
        return;
      }
      // Not delivered: try again with a bounded backoff; a reconnect resets it and reports anyway.
      if (failures >= RETRY_MAX_ATTEMPTS) return;
      const wait = RETRY_BASE_MS * 2 ** failures;
      failures += 1;
      scheduleAfter(wait);
    });
  };
  const scheduleAfter = (ms: number): void => {
    if (disposed) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(send, ms);
  };
  const schedule = (): void => scheduleAfter(PRESENCE_DEBOUNCE_MS);

  const watchPanel = (id: string, subscribe: () => { dispose(): void }): void => {
    if (!panelSubs.has(id)) panelSubs.set(id, subscribe());
  };
  const trackPanels = (): void => {
    const live = new Set<string>();
    for (const panel of api.panels) {
      live.add(panel.id);
      watchPanel(panel.id, () => panel.api.onDidVisibilityChange(schedule));
    }
    for (const [id, sub] of panelSubs) {
      if (live.has(id)) continue;
      sub.dispose();
      panelSubs.delete(id);
    }
  };
  const onDockChange = (): void => {
    trackPanels();
    schedule();
  };

  const subs = [
    api.onDidAddPanel(onDockChange),
    api.onDidRemovePanel(onDockChange),
    api.onDidActivePanelChange(schedule),
    api.onDidActiveGroupChange(schedule),
    api.onDidLayoutChange(schedule),
  ];
  document.addEventListener("visibilitychange", schedule);
  drawerListeners.add(schedule);
  trackPanels();
  // Once on (re)connect: the server forgets a dropped connection's presence.
  const stopConnected = onConnected(() =>
    Effect.sync(() => {
      sent = null;
      failures = 0;
      schedule();
    }),
  );

  return () => {
    disposed = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    stopConnected();
    document.removeEventListener("visibilitychange", schedule);
    drawerListeners.delete(schedule);
    for (const s of subs) s.dispose();
    for (const s of panelSubs.values()) s.dispose();
    panelSubs.clear();
  };
};
