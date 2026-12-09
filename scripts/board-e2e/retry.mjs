// Flaky-test policy (owner, 2026-12-09): a failed test is re-run once on the card's own branch,
// in the same worktree and slot, with a fresh Playwright process (fresh workers) and the same
// settings as the first attempt (the same env, target, workers and `--grep-invert`; only the specs
// and `--grep` narrow to the failures), before anyone blames the card or main:
//
// - passes on the retry → flaky: status `flaky`, `flakyOnRetry`, listed in its own "Flaky (passed
//   on retry)" section and the notes; it leaves `summary.failed` (counted in `summary.flaky`), so
//   it neither fails the run nor spends a round. The board records it in its flaky ledger.
// - fails again → a real failure on this branch: only these go on to the main check (main-check.mjs).
//
// Never hides a real failure: a test the retry did not run (cut short, no report, not selected)
// keeps its failure, and the message says why.
//
// Pure: the caller (board-e2e.mjs) runs the retry and passes its lanes' reports here.
import { keyOf, rerunnable, toReportDocument } from "./report.mjs";

/**
 * What the board reserves for the retry up front (`reserveMs` of the plan, beside the main check's):
 * re-running a handful of failed tests on a built tree, no install or build.
 */
export const RETRY_RESERVE_MS = 10 * 60_000;
/** Less of the run's time left than this (after what the main check needs): no retry. */
export const RETRY_MIN_MS = 2 * 60_000;
/**
 * More failures than this is not flakiness: the retry would only spend the run's time. They all
 * count, and the note says so.
 */
export const RETRY_MAX_TESTS = 20;

/**
 * Whether the retry may run, and for how long: `{ limitMs }` (null: no deadline known, no limit) or
 * `{ skip }` (why not). `remainingMs`: the run's time left (null: unknown); `afterMs`: what must stay
 * free after it (the main check's need when it may follow).
 */
export function retryBudget({ remainingMs, afterMs = 0, failures }) {
  if (failures === 0) return { skip: "no failed test can be run by name" };
  if (failures > RETRY_MAX_TESTS)
    return { skip: `${failures} tests failed (more than ${RETRY_MAX_TESTS}: not flakiness)` };
  if (remainingMs === null) return { limitMs: null };
  const limitMs = remainingMs - afterMs;
  if (limitMs < RETRY_MIN_MS)
    return {
      skip: `only ${Math.max(0, Math.round(remainingMs / 60_000))} min of the run's time left (the retry needs ${RETRY_MIN_MS / 60_000}${afterMs > 0 ? `, the main check ${Math.round(afterMs / 60_000)} after it` : ""})`,
    };
  return { limitMs };
}

const PERF_GREP_INVERT = "@perf(?![\\w-])";

/**
 * The suite's command line (after `node`) and env: one place for the first attempt and the retry,
 * so the retry never runs with other settings (target, workers, `--grep-invert`, the env). Only the
 * specs, the `--grep` and the lanes' report dir differ.
 */
export const suiteCommand = ({ runMjs, specs, grep, jsonDir, workersEnv = {} }) => ({
  args: [
    runMjs,
    "--all",
    ...specs,
    // Only the selected tests of each spec (on top of each lane's own grep).
    ...(grep === null ? [] : ["--grep", grep]),
    "--grep-invert",
    PERF_GREP_INVERT,
  ],
  env: { AFTERMATH_E2E_TARGET: "dev", AFTERMATH_E2E_JSON_DIR: jsonDir, ...workersEnv },
});

/** The retry's outcome per test (`keyOf` → its `report-1` status), from its lanes' Playwright reports. */
export function retriedOutcomes(lanes) {
  const { doc } = toReportDocument(lanes);
  const out = new Map();
  for (const r of doc.run.results) {
    if (typeof r.file !== "string" || r.file === "" || r.selected === false || r.status === "skipped") continue;
    out.set(keyOf(r.file, r.titlePath), r.status);
  }
  return out;
}

const nameOf = (r) => [String(r.file).split("/").pop(), ...r.titlePath].join(" › ");

const withMessage = (r, text) => {
  const attempts = r.attempts ?? [];
  const last = attempts.at(-1) ?? {};
  const message = `${last.error?.message ?? r.status}\n\n[${text}]`;
  return { ...r, attempts: [...attempts.slice(0, -1), { ...last, error: { ...last.error, message } }] };
};

/**
 * Applies the retry's `outcomes` (`retriedOutcomes`; null: the retry did not run, `why`) to the
 * report: a failure that passed on the retry becomes `flaky` (its first attempt, with its message,
 * kept, and a passing one after it); one that failed again, or was not re-run, keeps its failure
 * and says so. `sha`: the branch's commit (the ledger's). Returns the new document, the flaky
 * tests' names and the names of those that failed twice.
 */
export function markRetried(doc, outcomes, { sha = null, why = null } = {}) {
  const flaky = [];
  const failedAgain = [];
  const results = doc.run.results.map((r) => {
    if (!rerunnable(r) || r.preExistingOnMain === true) return r;
    if (outcomes === null) return withMessage(r, `not re-run on this branch: ${why ?? "the retry did not run"}`);
    const status = outcomes.get(keyOf(r.file, r.titlePath));
    if (status === "passed" || status === "flaky") {
      flaky.push(nameOf(r));
      return { ...r, status: "flaky", flakyOnRetry: true, attempts: [...(r.attempts ?? []), {}] };
    }
    if (status === undefined) return withMessage(r, "not re-run on this branch: the retry did not report it");
    failedAgain.push(nameOf(r));
    return withMessage(r, "failed again when re-run on this branch");
  });
  const short = sha === null ? "" : ` (${String(sha).slice(0, 10)})`;
  const notes = [...(doc.notes ?? [])];
  if (outcomes === null) notes.unshift(`Not re-run on this branch: ${why ?? "the retry did not run"}. Every failure counts.`);
  else if (flaky.length > 0)
    notes.unshift(
      `Flaky (passed on retry${short}): ${flaky.length} test(s) failed, then passed when re-run on this branch; they do not fail the run: ${flaky.join("; ")}.`,
    );
  if (outcomes !== null && failedAgain.length > 0)
    notes.unshift(`Failed twice on this branch${short}: ${failedAgain.length} test(s): ${failedAgain.join("; ")}.`);
  const summary = {
    ...doc.run.summary,
    failed: doc.run.summary.failed - flaky.length,
    flaky: (doc.run.summary.flaky ?? 0) + flaky.length,
  };
  return {
    doc: { ...doc, ...(sha === null ? {} : { commit: String(sha) }), notes, run: { ...doc.run, results, summary } },
    flaky,
    failedAgain,
  };
}
