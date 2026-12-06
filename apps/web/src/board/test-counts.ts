import type { TestReport } from "@aftermath/contracts";

/*
 * The Tests section's counts in words. Pure: the drawer and the card badges read them.
 */

const MS_PER_S = 1_000;
const S_PER_MIN = 60;

/** `0.4 s`, `12.3 s`, `2 min 5 s`. */
export const formatDuration = (ms: number): string => {
  const seconds = ms / MS_PER_S;
  if (seconds < S_PER_MIN) return `${seconds.toFixed(1)} s`;
  const whole = Math.round(seconds);
  return `${Math.floor(whole / S_PER_MIN)} min ${whole % S_PER_MIN} s`;
};

/** `2 passed · 3.4 s` (the passed count and duration of a Done card's suite run). */
export const passedMeta = (passed: number, durationMs: number): string => `${passed} passed · ${formatDuration(durationMs)}`;

/** How many tests a report skipped: the listed ones and the ones only counted. */
export const skippedCount = (report: TestReport | null): number =>
  report === null ? 0 : (report.skipped?.length ?? 0) + (report.skippedOmitted ?? 0);

/** `3 passed · 1 failed · 2 skipped · 4.0 s`: a skip is never folded into the passes. */
export const reportCounts = (report: TestReport): string => {
  const skipped = skippedCount(report);
  return `${report.passed} passed · ${report.failed} failed${skipped === 0 ? "" : ` · ${skipped} skipped`} · ${formatDuration(report.durationMs)}`;
};
