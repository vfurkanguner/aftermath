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

import { globalTimeoutOf, STOP_AT_ENV, TIME_BUDGET_REASON } from "../../e2e/helpers/stop-at.mjs";
import { decidingResultOf } from "./report.mjs";

// The env e2e/playwright.config.ts and e2e/run.mjs read: when to stop starting tests (epoch ms).
// run.mjs also starts no lane (nor its load gate or device-lock wait) past it.
export { globalTimeoutOf, STOP_AT_ENV };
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
 * The lanes e2e/run.mjs did not start because the stop time had passed (its `lanes.json`
 * record), by name. Such a lane writes no Playwright report, so only this says the run was cut.
 */
export function budgetSkippedLanes(record) {
  return Object.entries(record?.lanes ?? {})
    .filter(([, l]) => l?.reason === TIME_BUDGET_REASON)
    .map(([lane]) => lane);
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
        // Interrupted after a failed attempt is a failure (report.mjs's `decidingResultOf`), not unrun.
        const interrupted = decidingResultOf(test)?.status === "interrupted";
        if (interrupted || (test.status === "skipped" && test.expectedStatus !== "skipped")) n += 1;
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
export function markIncomplete(doc, lanes, skippedLanes = [], steps = []) {
  const notRun = notRunOf(lanes);
  let dropped = 0;
  const results = doc.run.results.filter((r) => {
    // Matched on its words, not its shape: a run error with or without a file is the budget's.
    const budget =
      (r.status === "failed" || r.status === "timed-out") &&
      isBudgetError(r.attempts?.at(-1)?.error?.message);
    if (budget) dropped += 1;
    return !budget;
  });
  const summary = {
    ...doc.run.summary,
    selected: Math.max(0, doc.run.summary.selected - dropped),
    failed: Math.max(0, doc.run.summary.failed - dropped),
  };
  const timed = timedSteps(steps);
  const used = timeUsedNote(timed);
  return {
    ...doc,
    notes: [incompleteNote(notRun, skippedLanes), ...(used === null ? [] : [used]), ...(doc.notes ?? [])],
    run: {
      ...doc.run,
      results,
      summary,
      incomplete: { reason: TIME_BUDGET, notRun, ...(timed.length > 0 ? { steps: timed } : {}) },
    },
  };
}

/**
 * AFT-559: the run's steps and their time (`{ step, ms }`, in order): which one used the budget is
 * said, not left to guess (the build, the checks beside the suite, the selection, the flaky test's
 * timed run, its repeats). A step with no name or a bad time is left out.
 */
export function timedSteps(steps) {
  return (steps ?? [])
    .filter((s) => typeof s?.step === "string" && s.step !== "" && Number.isFinite(s.ms) && s.ms >= 0)
    .map((s) => ({ step: s.step, ms: Math.round(s.ms) }));
}

/** The step that took the longest (the first of equals), or null. */
export function usedMostOf(steps) {
  let most = null;
  for (const s of steps) if (most === null || s.ms > most.ms) most = s;
  return most === null ? null : most.step;
}

const minutesOf = (ms) => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);

/** The note naming each step's time and the one that used the most; null with no steps. */
export function timeUsedNote(steps) {
  if (steps.length === 0) return null;
  const most = usedMostOf(steps);
  return `Time used: ${steps.map((s) => `${s.step} ${minutesOf(s.ms)}`).join("; ")}. Most of it: ${most}.`;
}

/** The report's note (and the adapter's ERROR line) for a run stopped on its time budget. */
export function incompleteNote(notRun, skippedLanes = []) {
  const parts = [
    ...(notRun > 0 ? [`${notRun} test(s) not run`] : []),
    ...(skippedLanes.length > 0 ? [`lane(s) not started: ${skippedLanes.join(", ")}`] : []),
  ];
  return `Incomplete: time budget. The run stopped starting tests near its time limit${
    parts.length > 0 ? ` (${parts.join("; ")})` : ""
  }; not checked against main. A harness failure, not the card's: no round spent.`;
}
