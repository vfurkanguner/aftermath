/*
 * Hotfix 2026-12-09 (owner rule: a finished test closes everything it started), review round 3:
 * when a card's test run leaves memory (passed, failed, timed out, stopped, cancelled), whoever
 * holds something for its thread is told, so it is closed now rather than by an idle reaper. The
 * device service listens: the simulators this server booted for that chat are shut down.
 */

type Listener = (threadId: string) => void;

const listeners = new Set<Listener>();

/** Listens for ended test runs; returns the unsubscribe. */
export const onTestRunEnded = (listener: Listener): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** A test run of `threadId` ended (the engine calls this once per run). Listeners never throw out. */
export const testRunEnded = (threadId: string): void => {
  for (const listener of listeners) {
    try {
      listener(threadId);
    } catch {
      // A listener's failure is its own.
    }
  }
};
