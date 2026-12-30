/*
 * Cloud 3: whether a managed host counts as in use (its heartbeat's `active`). In use while a turn
 * or card run is running here, while a person is connected (a remote call is live: an open window
 * holds its watch streams), and for `RECENT_USE_MS` after the last remote call, and for `ASKING_MS`
 * after an agent asked its owner something nobody answered yet. Otherwise idle: the control plane may
 * stop it after its idle minutes.
 */

export const RECENT_USE_MS = 5 * 60 * 1000;

/**
 * How long an unanswered question keeps the host up. A stop ends the turn, and the answer then finds
 * no one: long enough to come back to it, short enough that a forgotten one does not use up the hours.
 */
export const ASKING_MS = 3 * 60 * 60 * 1000;

/** The questions open in a workspace view (`WatchWorkspace`'s value), each from when it was first seen. */
export const makeAsks = () => {
  let asks = new Map<string, number>();
  return {
    see: (value: unknown, nowMs: number): void => {
      const open = new Map<string, number>();
      const projects = (value as { projects?: unknown } | null)?.projects;
      for (const p of Array.isArray(projects) ? projects : []) {
        const threads = (p as { threads?: unknown } | null)?.threads;
        for (const t of Array.isArray(threads) ? threads : []) {
          const thread = t as { id?: string; status?: string; waiting?: { requestId?: string } } | null;
          if (thread?.status !== "awaiting-approval") continue;
          const key = `${thread.id} ${thread.waiting?.requestId ?? ""}`;
          open.set(key, asks.get(key) ?? nowMs);
        }
      }
      asks = open;
    },
    /** Whether one of them is recent enough to wait for. */
    waitedFor: (nowMs: number): boolean => [...asks.values()].some((at) => nowMs - at < ASKING_MS),
  };
};

export const hostActive = (
  local: { readonly running: number } | undefined,
  remote: { readonly liveCalls: number; readonly lastCallAt: number },
  nowMs: number,
): boolean => (local?.running ?? 0) > 0 || remote.liveCalls > 0 || (remote.lastCallAt > 0 && nowMs - remote.lastCallAt < RECENT_USE_MS);
