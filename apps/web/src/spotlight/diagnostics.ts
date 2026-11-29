/*
 * Spotlight diagnostics (phase 10), counts only: `Search` requests in flight and live search
 * subscriptions (mounted `useSearch` hooks). Never a query, a title or a path.
 */

const counters = { inflight: 0, subscriptions: 0, revealsDropped: 0 };

/** A `Search` request left (+1), or it settled, failed or was interrupted (-1). */
export const countInflight = (delta: 1 | -1): void => {
  counters.inflight += delta;
};

/** A `useSearch` hook mounted (+1) or unmounted (-1). */
export const countSubscription = (delta: 1 | -1): void => {
  counters.subscriptions += delta;
};

/** A turn hit's reveal was dropped because its thread's panel had closed (review P10-M3). */
export const countRevealDropped = (): void => {
  counters.revealsDropped += 1;
};

/** Diagnostics: Spotlight's in-flight `Search` requests, live subscriptions and dropped reveals. */
export const spotlightDiagnostics = (): { inflight: number; subscriptions: number; revealsDropped: number } => ({
  inflight: counters.inflight,
  subscriptions: counters.subscriptions,
  revealsDropped: counters.revealsDropped,
});
