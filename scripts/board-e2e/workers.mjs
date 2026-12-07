// The functional lane's workers when a run shares the Mac with other board test runs.
//
// The board tells every suite how many suites are running as it starts, itself included
// (`E2E_PARALLEL_RUNS`; up to its "Test runs at once", default 3). Each starting the lane's usual 4
// workers would put 12 Electron apps on one machine, and timing-sensitive specs (the UI audit's
// screens, 5 s UI waits) then fail on load, not on the change. So the 4 workers measured for one
// run (e2e/playwright.config.ts `FUNCTIONAL_WORKERS`) are shared: 4 / runs, at least 1. A lone run
// keeps all 4 (a whole-suite run stays inside its timeout). `AFTERMATH_E2E_WORKERS` set by the
// caller wins. Read once at start: a suite already running keeps its workers when others start
// (with three: at most 4 + 2 + 1 apps, not 12).
// The board scales such a run's timeout by the same factor (server `suiteTimeoutFor`: 1 of 4
// workers, 4× the owner's timeout), so a shared run is never cut off for being slower.

export const LONE_RUN_WORKERS = 4;
export const PARALLEL_RUNS_ENV = "E2E_PARALLEL_RUNS";
export const WORKERS_ENV = "AFTERMATH_E2E_WORKERS";

/** Workers for a run among `parallelRuns` running ones; null: alone (the config's own). */
export const workersFor = (parallelRuns) =>
  Number.isInteger(parallelRuns) && parallelRuns > 1
    ? Math.max(1, Math.floor(LONE_RUN_WORKERS / parallelRuns))
    : null;

/** The env this run's suite gets for its workers (empty: unchanged), from the board's env. */
export function workersEnvOf(env) {
  if (env[WORKERS_ENV]) return { workers: null, env: {} };
  const workers = workersFor(Number.parseInt(env[PARALLEL_RUNS_ENV] ?? "", 10));
  return workers === null ? { workers: null, env: {} } : { workers, env: { [WORKERS_ENV]: String(workers) } };
}
