// The run's time budget (board tests, 2026-12-08). A run used to be killed at the board's deadline
// mid-test, with no report and its failures unchecked against main. Now, near the deadline, it
// stops starting tests and ends with the report it has:
//
// - the stop time is the go's deadline less the main check's reserve (a whole-suite run) and a
//   margin for the report (`stopAtOf`): tests that end by then leave the main check its time;
// - e2e/playwright.config.ts turns `AFTERMATH_E2E_STOP_AT` into Playwright's `globalTimeout`: at
//   the stop time Playwright starts no more tests, interrupts the running ones, and still writes
//   every lane's JSON report (with a "Timed out waiting …s for the … to run" error);
// - the adapter marks that report `run.incomplete: { reason: "time-budget", notRun }`
//   (`markIncomplete`): the board keeps it and counts it as a harness failure (no round spent).
// Pure: no I/O.

/** The env e2e/playwright.config.ts reads: when to stop starting tests (epoch ms). */
export const STOP_AT_ENV = "AFTERMATH_E2E_STOP_AT";
/** Left after the tests for the report (translate, copy screenshots, restore e2e/artifacts). */
export const REPORT_MARGIN_MS = 3 * 60_000;
export const TIME_BUDGET = "time-budget";

/**
 * When the tests must stop: the run's deadline (epoch ms) less `reserveMs` (the main check's, for
 * a whole-suite run) and `marginMs`. Null: no deadline known (a run by hand).
 */
export function stopAtOf({ deadline, reserveMs = 0, marginMs = REPORT_MARGIN_MS }) {
  if (!Number.isFinite(deadline) || deadline <= 0) return null;
  return deadline - Math.max(0, reserveMs) - Math.max(0, marginMs);
}

/**
 * Playwright's `globalTimeout` (ms) for a lane starting at `now`: what is left until `stopAt`, at
 * least 1 (0 would mean no limit: a lane starting after the stop time stops at once). Undefined:
 * no stop time.
 */
export function globalTimeoutOf(stopAt, now = Date.now()) {
  if (stopAt === null || stopAt === undefined || !Number.isFinite(stopAt) || stopAt <= 0) return undefined;
  return Math.max(1, Math.round(stopAt - now));
}

const ANSI = /\u001b\[[0-9;]*m/g;
const plain = (text) => String(text ?? "").replace(ANSI, "");
/** Playwright's own error when its `globalTimeout` runs out. */
const BUDGET_ERROR = /Timed out waiting [\d.]+s for the .+ to run/;

const isBudgetError = (message) => BUDGET_ERROR.test(plain(message));

/** Whether any lane stopped on its `globalTimeout` (the run's time budget). */
export function budgetStopped(lanes) {
  return lanes.some(({ report }) =>
    (report?.errors ?? []).some((e) => isBudgetError(e?.message ?? e?.value)),
  );
}

function* testsOf(suite) {
  for (const spec of suite?.specs ?? []) yield* spec.tests ?? [];
  for (const child of suite?.suites ?? []) yield* testsOf(child);
}

/**
 * The tests the budget left unrun: skipped though not meant to be (never started, or interrupted
 * at the stop time); a test skipped on purpose (`expectedStatus: "skipped"`) is not one.
 */
export function notRunOf(lanes) {
  let n = 0;
  for (const { report } of lanes) {
    for (const file of report?.suites ?? []) {
      for (const test of testsOf(file)) {
        if (test.status === "skipped" && test.expectedStatus !== "skipped") n += 1;
      }
    }
  }
  return n;
}

/**
 * The run's `report-1` document marked incomplete: the lanes' budget errors (Playwright's "Timed
 * out waiting …") are no failures of the card's and leave the results, `run.incomplete` says why and
 * how many tests did not run, and the first note says so.
 */
export function markIncomplete(doc, lanes) {
  const notRun = notRunOf(lanes);
  let dropped = 0;
  const results = doc.run.results.filter((r) => {
    const budget =
      r.status === "failed" &&
      r.file === undefined &&
      /lane error$/.test(r.titlePath?.[0] ?? "") &&
      isBudgetError(r.attempts?.[0]?.error?.message);
    if (budget) dropped += 1;
    return !budget;
  });
  const summary = {
    ...doc.run.summary,
    selected: Math.max(0, doc.run.summary.selected - dropped),
    failed: Math.max(0, doc.run.summary.failed - dropped),
  };
  return {
    ...doc,
    notes: [incompleteNote(notRun), ...(doc.notes ?? [])],
    run: { ...doc.run, results, summary, incomplete: { reason: TIME_BUDGET, notRun } },
  };
}

/** The report's note (and the adapter's ERROR line) for a run stopped on its time budget. */
export function incompleteNote(notRun) {
  return `Incomplete: time budget. The run stopped starting tests near its time limit${
    notRun > 0 ? ` (${notRun} test(s) not run)` : ""
  }; not checked against main. A harness failure, not the card's: no round spent.`;
}
