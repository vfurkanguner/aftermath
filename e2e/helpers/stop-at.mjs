// The run's stop time (scripts/board-e2e/budget.mjs sets it from the board's deadline): when a
// board run must stop starting tests, as epoch ms in `AFTERMATH_E2E_STOP_AT`. Read by
// e2e/playwright.config.ts (each lane's `globalTimeout`) and e2e/run.mjs (no lane, load gate or
// device-lock wait starts past it). Unset: no stop time (a run by hand). Pure.

export const STOP_AT_ENV = "AFTERMATH_E2E_STOP_AT";

/** The stop time from `env`, or null when unset or not a time. */
export function stopAtFromEnv(env) {
  const at = Number(env?.[STOP_AT_ENV] ?? "");
  return Number.isFinite(at) && at > 0 ? at : null;
}

/** Whether the stop time has passed (never, with no stop time). */
export const pastStop = (stopAt, now = Date.now()) => stopAt !== null && now >= stopAt;

/**
 * Playwright's `globalTimeout` (ms) for a lane starting at `now`: what is left until `stopAt`, at
 * least 1 (0 would mean no limit: a lane starting after the stop time stops at once). Undefined:
 * no stop time, or a `--list` (run.mjs asks how many tests a lane selects; a listing past the
 * stop time must still answer, or the lane's question reads as "unknown").
 */
export function globalTimeoutOf(stopAt, now = Date.now(), argv = []) {
  if (stopAt === null || stopAt === undefined || !Number.isFinite(stopAt) || stopAt <= 0) return undefined;
  if (argv.includes("--list")) return undefined;
  return Math.max(1, Math.round(stopAt - now));
}

/** The lane record run.mjs writes for a lane the stop time kept from starting. */
export const TIME_BUDGET_REASON = "the run's time budget ran out before it";
