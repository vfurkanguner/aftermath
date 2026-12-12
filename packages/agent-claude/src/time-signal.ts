/*
 * Card agents: a board run's time limit, shown to the agent while it works (a PostToolUse hook's
 * added context), so it can pace itself: how long the turn has run of its limit, in plain minutes.
 * Shown after the first tool call, then every few minutes, and at once when the turn crosses
 * three quarters or nine tenths of its limit. Pure: no I/O.
 */

/** How often the signal repeats while nothing else makes it due. */
export const TIME_SIGNAL_EVERY_MS = 5 * 60_000;
/** Shares of the limit that show the signal at once when the turn crosses them. */
const THRESHOLDS = [0.75, 0.9] as const;

const MIN_MS = 60_000;
const minutes = (ms: number) => Math.max(0, Math.round(ms / MIN_MS));

/** Whether the signal is due now; `lastShownMs`: the elapsed time it was last shown at (null: never). */
export const timeSignalDue = (p: {
  readonly elapsedMs: number;
  readonly limitMs: number;
  readonly lastShownMs: number | null;
}): boolean => {
  if (p.lastShownMs === null) return true;
  if (p.elapsedMs - p.lastShownMs >= TIME_SIGNAL_EVERY_MS) return true;
  return THRESHOLDS.some((t) => p.lastShownMs! < t * p.limitMs && p.elapsedMs >= t * p.limitMs);
};

/** The signal's text: time used of the limit, time left, and what happens at the limit. */
export const timeSignalText = (p: { readonly elapsedMs: number; readonly limitMs: number }): string => {
  const used = minutes(p.elapsedMs);
  const limit = minutes(p.limitMs);
  const left = minutes(Math.max(0, p.limitMs - p.elapsedMs));
  return `Time: ${used} of ${limit} min used in this run, ${left} min left. At the limit the run is stopped; work you committed and your progress note carry over to the next run.`;
};

/**
 * One turn's signal state: `next(turnId, elapsedMs, limitMs)` gives the text when due, else null.
 * A new turn id starts over (the first tool call of every turn shows it).
 */
export const makeTimeSignal = () => {
  let turnId: string | null = null;
  let lastShownMs: number | null = null;
  return (id: string, elapsedMs: number, limitMs: number): string | null => {
    if (id !== turnId) {
      turnId = id;
      lastShownMs = null;
    }
    if (!(limitMs > 0) || !timeSignalDue({ elapsedMs, limitMs, lastShownMs })) return null;
    lastShownMs = elapsedMs;
    return timeSignalText({ elapsedMs, limitMs });
  };
};
