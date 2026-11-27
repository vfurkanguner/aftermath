/*
 * The review pane's chunk (the pane, `@pierre/diffs`) is not in the start-up bundle. Once a
 * diff stat is on screen it is fetched in idle time, so the first open pays neither the
 * download nor the parse (a few hundred ms) inside its first-paint budget. Loading the chunk
 * creates no highlighter: that happens only when a diff is drawn.
 */

/** A step that found no idle time runs after this long anyway. */
const PREFETCH_IDLE_TIMEOUT_MS = 2_000;

type ReviewModule = typeof import("./review-pane");
let loaded: ReviewModule | null = null;

/** Loads the review chunk (once); later calls resolve with the same module. */
export const loadReviewPane = (): Promise<ReviewModule> =>
  import("./review-pane").then((m) => {
    loaded = m;
    return m;
  });

/** The review module when already loaded, so an open renders it at once (no Suspense delay). */
export const loadedReviewPane = (): ReviewModule | null => loaded;

let prefetched = false;

/** Fetches the review chunk once, in idle time (or now, when `now` is set: a pointer is on the stat). */
export const prefetchReviewPane = (now = false): void => {
  if (prefetched) return;
  if (now) {
    prefetched = true;
    void loadReviewPane();
    return;
  }
  prefetched = true;
  const run = (): void => void loadReviewPane();
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(run, { timeout: PREFETCH_IDLE_TIMEOUT_MS });
  } else {
    setTimeout(run, 0);
  }
};
