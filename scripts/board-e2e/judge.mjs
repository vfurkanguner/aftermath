// What a run's failures are, once the suite has run (owner 2026-12-09, the flaky-test policy):
// 1. each failed test is re-run once on this branch (retry.mjs): a pass there is flaky;
// 2. only what failed twice, on a whole-suite run, goes to the main check (main-check.mjs): a
//    failure that fails at main's head the same way is pre-existing on main; one that passes there
//    is this change's.
// The steps that run the suite are passed in (board-e2e.mjs runs the real ones; the tests, fakes).
import { MAIN_CHECK_MIN_MS, tooLateFor } from "./main-check.mjs";
import { annotateFailures, failedTests, keyOf, mainCheckNote, mainCheckResults, markPreExisting } from "./report.mjs";
import { markRetried, retryBudget } from "./retry.mjs";

export const EXIT_PASSED = 0;
export const EXIT_FAILED = 1;

/**
 * @param {object} doc the first attempt's `report-1` document
 * @param {object} p
 * @param {boolean} p.retry the flaky retry is on (`--no-retry`: off)
 * @param {boolean} p.mainCheck the main check may run (a whole-suite run, `--no-main-check` off)
 * @param {string} p.base the main check's base
 * @param {string|null} p.sha this branch's commit (the flaky ledger's)
 * @param {() => number|null} p.remainingMs the run's time left now (null: no deadline known)
 * @param {(tests, limitMs: number|null) => Promise<{outcomes: Map}|{why: string}>} p.rerun the retry
 *   on this branch (`retriedOutcomes` of its lanes)
 * @param {(tests) => Promise<{sha: string, onMain: Map, passedOnMain?: Set, failedAlone?: Set}|{error: string}>} p.onMain the main check
 * @param {(line: string) => void} [p.log]
 * @param {(doc) => void} [p.write] writes the report after each step
 * @returns {Promise<{doc: object, flaky: string[], exit: number}>} `exit`: 1 while a failure still
 *   counts against this change, else 0 (the caller still checks run.mjs's own exit when nothing failed)
 */
export async function judgeFailures(doc, { retry, mainCheck, base, sha, remainingMs, rerun, onMain, log = () => {}, write = () => {} }) {
  let flaky = [];
  if (doc.run.summary.failed > 0 && retry) {
    const tests = failedTests(doc);
    if (tests.length > 0) {
      const budget = retryBudget({
        remainingMs: remainingMs(),
        afterMs: mainCheck ? MAIN_CHECK_MIN_MS : 0,
        failures: tests.length,
      });
      let retried;
      if ("skip" in budget) retried = { why: budget.skip };
      else {
        log(`${tests.length} failed test(s); re-running them once on this branch`);
        retried = await rerun(tests, budget.limitMs);
      }
      const marked = markRetried(doc, "outcomes" in retried ? retried.outcomes : null, {
        sha,
        why: "why" in retried ? retried.why : null,
      });
      doc = marked.doc;
      flaky = marked.flaky;
      log(
        "outcomes" in retried
          ? `re-run on this branch: ${marked.flaky.length} flaky (passed on retry), ${marked.failedAgain.length} failed again`
          : `not re-run on this branch: ${retried.why}`,
      );
      write(doc);
    }
  }

  // A failed whole-suite run: are its (twice-)failed tests main's? Only those, at main's head.
  if (doc.run.summary.failed > 0 && mainCheck) {
    const tests = failedTests(doc);
    const late = tooLateFor(remainingMs());
    log(`${tests.length} failed test(s); running them at ${base}'s head to see which are main's`);
    const atMain =
      tests.length === 0
        ? { error: "no failed test can be run by name" }
        : late !== null
          ? { error: late }
          : await onMain(tests);
    if ("error" in atMain) {
      log(`not checked against ${base}: ${atMain.error}`);
      doc = { ...doc, notes: [`Not checked against ${base}: ${atMain.error}. Every failure counts.`, ...(doc.notes ?? [])] };
      doc = annotateFailures(doc, `not checked against ${base}: ${atMain.error}`);
    } else {
      const passedOnMain = atMain.passedOnMain ?? new Set();
      // Run alone at main after main's run left them without a result, and failed there: main's.
      const failedAlone = atMain.failedAlone ?? new Set();
      const checked = mainCheckResults(doc, atMain.onMain, atMain.sha, passedOnMain, failedAlone);
      const marked = markPreExisting(doc, atMain.onMain, atMain.sha, failedAlone);
      doc = { ...marked.doc, run: { ...marked.doc.run, mainCheck: checked } };
      const short = atMain.sha.slice(0, 10);
      log(`checked against ${base} ${short}: ${marked.marked.length} of ${tests.length} also fail there`);
      if (marked.marked.length === 0) doc = { ...doc, notes: [mainCheckNote(doc, base, short, passedOnMain), ...(doc.notes ?? [])] };
      // A failure that never ran at main (a spec main lacks, a title the --grep missed) still counts,
      // but is not said to pass there.
      doc = annotateFailures(doc, (r) =>
        passedOnMain.has(keyOf(r.file, r.titlePath))
          ? `checked against ${base} ${short}: passes there, so this change's`
          : `checked against ${base} ${short}: did not run there, so this change's`,
      );
    }
    write(doc);
  }
  return { doc, flaky, exit: doc.run.summary.failed > 0 ? EXIT_FAILED : EXIT_PASSED };
}
