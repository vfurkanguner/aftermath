/*
 * Spotlight diagnostics (phase 10), counts only: `Search` requests in flight and live search
 * subscriptions. Zero in wave A; T3 owns this file and keeps the counters.
 */

const counters = { inflight: 0, subscriptions: 0 };

/** Diagnostics: Spotlight's in-flight `Search` requests and live subscriptions. */
export const spotlightDiagnostics = (): { inflight: number; subscriptions: number } => ({
  inflight: counters.inflight,
  subscriptions: counters.subscriptions,
});
