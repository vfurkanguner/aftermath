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
/** Less of the run's time left than this (after the main check's need and the margin): no retry. */
export const RETRY_MIN_MS = 2 * 60_000;
/**
 * Kept free after the retry in every case: the board's deadline kills the whole run, so the retry
 * stops this much earlier and the report (the first attempt's failures at worst) is still written.
 */
export const RETRY_MARGIN_MS = 2 * 60_000;
/**
 * More failures than this is not flakiness: the retry would only spend the run's time. They all
 * count, and the note says so.
 */
export const RETRY_MAX_TESTS = 20;

/**
 * Whether the retry may run, and for how long: `{ limitMs }` or `{ skip }` (why not). `remainingMs`:
 * the run's time left (null: unknown, a run with no deadline: the retry is capped at
 * `RETRY_RESERVE_MS`, so hung tests cannot hold the slot indefinitely); `afterMs`: what must stay
 * free after it (the main check's need when it may follow).
 */
export function retryBudget({ remainingMs, afterMs = 0, failures }) {
  if (failures === 0) return { skip: "no failed test can be run by name" };
  if (failures > RETRY_MAX_TESTS)
    return { skip: `${failures} tests failed (more than ${RETRY_MAX_TESTS}: not flakiness)` };
  if (remainingMs === null) return { limitMs: RETRY_RESERVE_MS };
  const limitMs = remainingMs - afterMs - RETRY_MARGIN_MS;
  if (limitMs < RETRY_MIN_MS)
    return {
      skip: `only ${Math.max(0, Math.round(remainingMs / 60_000))} min of the run's time left (the retry needs ${RETRY_MIN_MS / 60_000}${afterMs > 0 ? `, the main check ${Math.round(afterMs / 60_000)} after it` : ""}, and ${RETRY_MARGIN_MS / 60_000} to write the report)`,
    };
  return { limitMs };
}

const PERF_GREP_INVERT = "@perf(?![\\w-])";

/**
 * The suite's command line (after `node`) and env: one place for the first attempt and the retry,
 * so the retry never runs with other settings (target, workers, `--grep-invert`, the env). Only the
 * specs, the `--grep` and the lanes' report dir differ.
 */
export const suiteCommand = ({ runMjs, specs, grep, jsonDir, workersEnv = {}, extraArgs = [], grepInvert = null }) => ({
  args: [
    runMjs,
    "--all",
    ...specs,
    // Only the selected tests of each spec (on top of each lane's own grep).
    ...(grep === null ? [] : ["--grep", grep]),
    // `@perf` tests, and the quarantined (known-flaky) tests of a card run (quarantine.mjs): one
    // pattern, as Playwright takes one `--grep-invert`.
    "--grep-invert",
    grepInvert === null ? PERF_GREP_INVERT : `${PERF_GREP_INVERT}|${grepInvert}`,
    // The run's own settings (the review's repeat count, `instructions.mjs`), the same each attempt.
    ...extraArgs,
  ],
  env: { AFTERMATH_E2E_TARGET: "dev", AFTERMATH_E2E_JSON_DIR: jsonDir, ...workersEnv },
});

/**
 * The retry's outcome per test (`keyOf` → its `report-1` result: `status`, `file`, `titlePath`,
 * `attempts`), from its lanes' Playwright reports. Skipped tests are left out (they did not run).
 */
export function retriedOutcomes(lanes) {
  const { doc } = toReportDocument(lanes);
  const out = new Map();
  for (const r of doc.run.results) {
    if (typeof r.file !== "string" || r.file === "" || r.selected === false || r.status === "skipped") continue;
    out.set(keyOf(r.file, r.titlePath), r);
  }
  return out;
}

const FAILING = new Set(["failed", "timed-out"]);

const nameOf = (r) => [String(r.file).split("/").pop(), ...r.titlePath].join(" › ");

/**
 * A retry result without its screenshots: their paths index the retry's own copies, which are never
 * kept (its dir is removed), so in the merged report they would point at another test's first-attempt
 * screenshot under `results/`.
 */
const withoutArtifacts = (r) => ({
  ...r,
  attempts: (r.attempts ?? []).map(({ artifacts: _dropped, ...attempt }) => attempt),
});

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
 * and says so. A test that never passed on the first attempt (skipped there: its serial spec
 * stopped at an earlier failure, re-run whole) and fails on the retry is a failure too: it never
 * passed in either attempt, so a flaky neighbour must not hide it. `sha`: the branch's commit (the
 * ledger's). Returns the new document, the flaky tests' names, the names of those that failed
 * twice, and of those that failed on the retry after a skip.
 */
export function markRetried(doc, outcomes, { sha = null, why = null } = {}) {
  const flaky = [];
  const failedAgain = [];
  const failedOnRetry = [];
  const firstKeys = new Map();
  const mapped = doc.run.results.map((r) => {
    if (typeof r.file === "string" && r.file !== "" && r.selected !== false) firstKeys.set(keyOf(r.file, r.titlePath), r.status);
    if (!rerunnable(r) || r.preExistingOnMain === true) return r;
    if (outcomes === null) return withMessage(r, `not re-run on this branch: ${why ?? "the retry did not run"}`);
    const status = outcomes.get(keyOf(r.file, r.titlePath))?.status;
    if (status === "passed" || status === "flaky") {
      flaky.push(nameOf(r));
      return { ...r, status: "flaky", flakyOnRetry: true, attempts: [...(r.attempts ?? []), {}] };
    }
    if (status === undefined) return withMessage(r, "not re-run on this branch: the retry did not report it");
    failedAgain.push(nameOf(r));
    return withMessage(r, "failed again when re-run on this branch");
  });
  // Failures of the retry for tests that did not pass on the first attempt (skipped, or not
  // reported at all): counted, in place of their skip.
  const added = new Map();
  for (const [key, r] of outcomes ?? []) {
    if (!FAILING.has(r.status)) continue;
    const first = firstKeys.get(key);
    if (first !== undefined && first !== "skipped") continue;
    failedOnRetry.push(nameOf(r));
    added.set(key, {
      ...withMessage(withoutArtifacts(r), "skipped on the first attempt (its serial spec stopped at an earlier failure); failed when re-run on this branch"),
      failedOnRetry: true,
    });
  }
  const results = mapped.map((r) => {
    if (typeof r.file !== "string" || r.selected === false || r.status !== "skipped") return r;
    const key = keyOf(r.file, r.titlePath);
    const replaced = added.get(key);
    if (replaced === undefined) return r;
    added.delete(key);
    return replaced;
  });
  results.push(...added.values());
  const short = sha === null ? "" : ` (${String(sha).slice(0, 10)})`;
  const notes = [...(doc.notes ?? [])];
  if (failedOnRetry.length > 0)
    notes.unshift(
      `Failed on the retry after a skip${short}: ${failedOnRetry.length} test(s) skipped on the first attempt failed when re-run on this branch; they count: ${failedOnRetry.join("; ")}.`,
    );
  if (outcomes === null) notes.unshift(`Not re-run on this branch: ${why ?? "the retry did not run"}. Every failure counts.`);
  else if (flaky.length > 0)
    notes.unshift(
      `Flaky (passed on retry${short}): ${flaky.length} test(s) failed, then passed when re-run on this branch; they do not fail the run: ${flaky.join("; ")}.`,
    );
  if (outcomes !== null && failedAgain.length > 0)
    notes.unshift(`Failed twice on this branch${short}: ${failedAgain.length} test(s): ${failedAgain.join("; ")}.`);
  const summary = {
    ...doc.run.summary,
    // A skipped test was not counted as selected; one that failed on the retry now is.
    selected: doc.run.summary.selected + failedOnRetry.length,
    failed: doc.run.summary.failed - flaky.length + failedOnRetry.length,
    flaky: (doc.run.summary.flaky ?? 0) + flaky.length,
  };
  return {
    doc: { ...doc, ...(sha === null ? {} : { commit: String(sha) }), notes, run: { ...doc.run, results, summary } },
    flaky,
    failedAgain,
    failedOnRetry,
  };
}
