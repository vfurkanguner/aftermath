/*
 * Turn-rail diagnostics (phase 10), counts and timings only: never an id or text. Read through
 * `diagnostics.ts` (`turnRail`) by the E2E perf and leak tests.
 */

/** Mount timings kept; older ones are dropped. */
const MOUNT_SAMPLES_MAX = 256;

const counters = { subscriptions: 0, observers: 0, tickRenders: 0, tickMounts: 0, navRenders: 0 };
const mountSamples: number[] = [];

export const countSubscription = (delta: 1 | -1): void => {
  counters.subscriptions += delta;
};

export const countObserver = (delta: 1 | -1): void => {
  counters.observers += delta;
};

export const countTickRender = (): void => {
  counters.tickRenders += 1;
};

export const countTickMount = (): void => {
  counters.tickMounts += 1;
};

export const countNavRender = (): void => {
  counters.navRenders += 1;
};

export const recordMountMs = (ms: number): void => {
  mountSamples.push(ms);
  if (mountSamples.length > MOUNT_SAMPLES_MAX) mountSamples.shift();
};

const percentile = (sorted: readonly number[], p: number): number =>
  sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;

export interface TurnRailDiagnostics {
  /** Live active-turn store subscriptions (one per mounted rail). */
  subscriptions: number;
  /** Live observers: in-flow turn lists' `IntersectionObserver`s and each mounted rail's `ResizeObserver`. */
  observers: number;
  /** Re-renders of an already mounted tick since start (scrolling must cause none). */
  tickRenders: number;
  /** Tick mounts since start: a tick entering the rail's view (P10-R23) mounts once. */
  tickMounts: number;
  /** Renders of the rail's nav since start (review R1-M2: the log's scroll state must cause none). */
  navRenders: number;
  /** Rail first render → its layout effect, over the kept samples; `lastMs` is the newest. */
  mountMs: { count: number; p50Ms: number; p95Ms: number; maxMs: number; lastMs: number };
}

export const turnRailDiagnostics = (): TurnRailDiagnostics => {
  const sorted = [...mountSamples].sort((a, b) => a - b);
  return {
    subscriptions: counters.subscriptions,
    observers: counters.observers,
    tickRenders: counters.tickRenders,
    tickMounts: counters.tickMounts,
    navRenders: counters.navRenders,
    mountMs: {
      count: sorted.length,
      p50Ms: percentile(sorted, 50),
      p95Ms: percentile(sorted, 95),
      maxMs: sorted.at(-1) ?? 0,
      lastMs: mountSamples.at(-1) ?? 0,
    },
  };
};
