// node --test scripts/board-e2e/retry.test.mjs
//
// The flaky-test policy (owner 2026-12-09): a failed test is re-run once on the branch before the
// card (or main) is blamed. A fake suite plays each attempt: the first run, the retry on the
// branch, the run at main's head; each writes Playwright JSON like the real lanes do.
import assert from "node:assert/strict";
import { spawn as rawSpawn } from "node:child_process";
import { afterEach, test } from "node:test";
import { EXIT_FAILED, EXIT_PASSED, judgeFailures } from "./judge.mjs";
import { ALONE_MAX, ALONE_MIN_MS, ALONE_RESERVE_MS, checkAlone, MAIN_CHECK_MIN_MS, unseenAtMain } from "./main-check.mjs";
import { failedKeys, passedKeys, toHtml, toReportDocument } from "./report.mjs";
import {
  markRetried,
  RETRY_MARGIN_MS,
  RETRY_MAX_TESTS,
  RETRY_MIN_MS,
  RETRY_RESERVE_MS,
  retriedOutcomes,
  retryBudget,
  suiteCommand,
} from "./retry.mjs";
import { descendantsOf, parsePs, signalPids, treeOf } from "./tree.mjs";

// Every child a test starts runs in its own process group, killed whole after the test (the
// parallel.test.mjs pattern): nothing it spawned outlives the test.
const live = new Set();
const spawn = (file, args, opts = {}) => {
  const c = rawSpawn(file, args, { ...opts, detached: true });
  live.add(c);
  return c;
};
afterEach(() => {
  for (const c of live) {
    try {
      process.kill(-c.pid, "SIGKILL");
    } catch {
      // Gone already.
    }
  }
  live.clear();
});

const SPEC = "phase-5-review.spec.ts";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const MAIN_SHA = "fedcba9876543210fedcba9876543210fedcba98";

/** One lane's Playwright JSON: `outcomes` maps a title to "pass" or a failure's message. */
const lane = (outcomes) => ({
  lane: "functional",
  report: {
    stats: { duration: 1 },
    suites: [
      {
        title: SPEC,
        file: SPEC,
        specs: Object.entries(outcomes).map(([title, outcome]) => ({
          title,
          file: SPEC,
          tests: [
            {
              status: outcome === "pass" ? "expected" : outcome === "skip" ? "skipped" : "unexpected",
              results: [
                outcome === "pass"
                  ? { status: "passed" }
                  : outcome === "skip"
                    ? { status: "skipped" }
                    : { status: "failed", error: { message: outcome } },
              ],
            },
          ],
        })),
      },
    ],
  },
});

/**
 * A fake suite: `attempts` is what each test does on the first run, on the retry and at main
 * (`[first, retry, main]`, each "pass" or a message). Records what was re-run where.
 */
function fakeSuite(attempts, { remainingMs = () => null, mainCheck = true, retry = true, serial = false, notAtMain = [], alone = null } = {}) {
  const pick = (i, only) =>
    Object.fromEntries(
      Object.entries(attempts)
        .filter(([title]) => only === undefined || only.includes(title))
        .map(([title, steps]) => [title, steps[i] ?? "pass"]),
    );
  const calls = { rerun: [], onMain: [] };
  const first = toReportDocument([lane(pick(0))]).doc;
  const run = () =>
    judgeFailures(first, {
      retry,
      mainCheck,
      base: "main",
      sha: SHA,
      remainingMs,
      rerun: async (tests, limitMs) => {
        const titles = tests.map((t) => t.titlePath.at(-1));
        calls.rerun.push({ titles, limitMs });
        // A serial spec is re-run whole (rerunPlan): every test of it runs again.
        return { outcomes: retriedOutcomes([lane(pick(1, serial ? undefined : titles))]) };
      },
      onMain: async (tests) => {
        const titles = tests.map((t) => t.titlePath.at(-1));
        calls.onMain.push(titles);
        // `notAtMain`: tests main's run never reports (a spec main lacks, a title the --grep missed).
        const atMain = [lane(pick(2, titles.filter((t) => !notAtMain.includes(t))))];
        const onMain = failedKeys(atMain);
        const passedOnMain = passedKeys(atMain);
        if (alone === null) return { sha: MAIN_SHA, onMain, passedOnMain };
        // `alone`: what each test does run alone at main (main-check.mjs `checkAlone`, as failuresOnMain runs it).
        calls.alone = [];
        const checked = await checkAlone({
          tests: unseenAtMain(tests, onMain, passedOnMain, () => true),
          remainingMs,
          runOne: async (t) => {
            const title = t.titlePath.at(-1);
            calls.alone.push(title);
            return title in alone ? [lane({ [title]: alone[title] })] : [];
          },
        });
        for (const key of checked.passed) passedOnMain.add(key);
        return { sha: MAIN_SHA, onMain, passedOnMain, failedAlone: checked.failed };
      },
    });
  return { first, calls, run };
}

const byTitle = (doc, title) => doc.run.results.find((r) => r.titlePath.at(-1) === title);

test("fails, then passes on the retry: flaky, listed apart, the run passes (no round), main never asked", async () => {
  const suite = fakeSuite({ ok: ["pass"], wobbly: ["rpc GetCard: no Exit within 5000 ms", "pass"] });
  const { doc, exit, flaky } = await suite.run();
  assert.equal(exit, EXIT_PASSED);
  assert.deepEqual(suite.calls.rerun.map((c) => c.titles), [["wobbly"]]);
  assert.deepEqual(suite.calls.onMain, [], "a flaky test never goes to the main check");
  assert.deepEqual(flaky, [`${SPEC} › wobbly`]);
  const r = byTitle(doc, "wobbly");
  assert.equal(r.status, "flaky");
  assert.equal(r.flakyOnRetry, true);
  assert.equal(r.attempts[0].error.message, "rpc GetCard: no Exit within 5000 ms", "the first attempt's message is kept");
  assert.deepEqual(doc.run.summary, { selected: 2, passed: 1, failed: 0, flaky: 1 });
  assert.equal(doc.commit, SHA, "the branch's sha, for the board's flaky ledger");
  assert.match(doc.notes[0], /^Flaky \(passed on retry \(0123456789\)\): 1 test\(s\).*wobbly/);
  const html = toHtml(doc);
  assert.match(html, /<h2>Flaky \(passed on retry\)<\/h2><ul><li><b>phase-5-review\.spec\.ts › wobbly<\/b><pre>rpc GetCard/);
  assert.doesNotMatch(html.split("<h2>Passed</h2>")[1] ?? "", /wobbly/, "a flaky test is not listed as passed");
});

test("fails twice and passes on main: a real failure, this change's", async () => {
  const suite = fakeSuite({ broken: ["expect(x).toBe(1)", "expect(x).toBe(1)", "pass"] });
  const { doc, exit, flaky } = await suite.run();
  assert.equal(exit, EXIT_FAILED);
  assert.deepEqual(flaky, []);
  assert.deepEqual(suite.calls.onMain, [["broken"]], "only after failing twice is main asked");
  const r = byTitle(doc, "broken");
  assert.equal(r.status, "failed");
  assert.equal(r.preExistingOnMain, undefined);
  assert.match(r.attempts.at(-1).error.message, /\[failed again when re-run on this branch\]/);
  assert.match(r.attempts.at(-1).error.message, /\[checked against main fedcba9876: passes there, so this change's\]/);
  assert.equal(doc.run.summary.failed, 1);
  assert.ok(doc.notes.some((n) => n.startsWith("Failed twice on this branch")));
});

test("fails twice and never runs at main: still this change's, said to have not run there (not to pass there)", async () => {
  const suite = fakeSuite(
    {
      broken: ["expect(x).toBe(1)", "expect(x).toBe(1)", "pass"],
      unseen: ["expect(y).toBe(2)", "expect(y).toBe(2)", "pass"],
    },
    { notAtMain: ["unseen"] },
  );
  const { doc, exit } = await suite.run();
  assert.equal(exit, EXIT_FAILED);
  assert.deepEqual(suite.calls.onMain, [["broken", "unseen"]]);
  const broken = byTitle(doc, "broken").attempts.at(-1).error.message;
  const unseen = byTitle(doc, "unseen").attempts.at(-1).error.message;
  assert.match(broken, /\[checked against main fedcba9876: passes there, so this change's\]/);
  assert.doesNotMatch(broken, /did not run there/);
  assert.match(unseen, /\[checked against main fedcba9876: did not run there, so this change's\]/);
  assert.doesNotMatch(unseen, /passes there/);
  assert.deepEqual(doc.run.mainCheck, { sha: MAIN_SHA, passed: [`${SPEC} › broken`], failed: [] });
  assert.ok(
    doc.notes.includes("Checked against main (fedcba9876): 1 failure(s) pass there; 1 did not run there. All count against this change."),
    doc.notes.join("\n"),
  );
  assert.equal(doc.run.summary.failed, 2);
});

// Harness 2026-12-15: two cards failed only on tests red on main that main's run left without a
// result; "did not run there" counted them against the cards (a fix round, hours in Test).
test("main's run leaves a failure without a result, it fails there run alone: main's, not counted, no round", async () => {
  const suite = fakeSuite(
    { unseen: ["expect(y).toBe(2)", "expect(y).toBe(2)", "pass"] },
    { notAtMain: ["unseen"], alone: { unseen: "Timed out waiting for the main-red card" } },
  );
  const { doc, exit } = await suite.run();
  assert.equal(exit, EXIT_PASSED, "a failure that also fails on main never fails the card");
  assert.deepEqual(suite.calls.alone, ["unseen"], "that one test runs alone at main");
  const r = byTitle(doc, "unseen");
  assert.equal(r.preExistingOnMain, true);
  assert.match(r.attempts.at(-1).error.message, /\[also fails on main \(checked fedcba9876\), so not this change's\]/);
  assert.doesNotMatch(r.attempts.at(-1).error.message, /did not run there/);
  assert.equal(doc.run.summary.failed, 0);
  assert.equal(doc.run.summary.preExistingOnMain, 1);
  // Main's baseline (and its "main is red" card) gets it as failing on main.
  assert.deepEqual(doc.run.mainCheck, { sha: MAIN_SHA, passed: [], failed: [`${SPEC} › unseen`] });
  assert.ok(doc.notes.some((n) => n.startsWith("Pre-existing on main (fedcba9876): 1 failure(s)")), doc.notes.join("\n"));
});

test("main's run leaves a failure without a result, it passes there run alone: this change's, said to pass there", async () => {
  const suite = fakeSuite(
    {
      broken: ["expect(x).toBe(1)", "expect(x).toBe(1)", "expect(x).toBe(1)"],
      unseen: ["expect(y).toBe(2)", "expect(y).toBe(2)", "pass"],
    },
    { notAtMain: ["unseen"], alone: { unseen: "pass" } },
  );
  const { doc, exit } = await suite.run();
  assert.equal(exit, EXIT_FAILED);
  assert.deepEqual(suite.calls.alone, ["unseen"], "only the test without a result at main runs alone");
  const r = byTitle(doc, "unseen");
  assert.equal(r.preExistingOnMain, undefined);
  assert.match(r.attempts.at(-1).error.message, /\[checked against main fedcba9876: passes there, so this change's\]/);
  assert.equal(byTitle(doc, "broken").preExistingOnMain, true, "the one main's run failed the same way stays main's");
  assert.equal(doc.run.summary.failed, 1);
  assert.deepEqual(doc.run.mainCheck, { sha: MAIN_SHA, passed: [`${SPEC} › unseen`], failed: [`${SPEC} › broken`] });
});

test("main's run leaves a failure without a result and run alone it gives none either: still this change's, did not run there", async () => {
  const suite = fakeSuite({ unseen: ["expect(y).toBe(2)", "expect(y).toBe(2)", "pass"] }, { notAtMain: ["unseen"], alone: {} });
  const { doc, exit } = await suite.run();
  assert.equal(exit, EXIT_FAILED);
  assert.deepEqual(suite.calls.alone, ["unseen"]);
  assert.match(byTitle(doc, "unseen").attempts.at(-1).error.message, /did not run there, so this change's\]/);
  assert.deepEqual(doc.run.mainCheck, { sha: MAIN_SHA, passed: [], failed: [] });
});

test("checkAlone: at most ALONE_MAX tests, none once the run's time is short, none whose spec main lacks", async () => {
  const tests = Array.from({ length: ALONE_MAX + 2 }, (_, i) => ({ file: SPEC, titlePath: [`t${i}`], key: `${SPEC}\u0000t${i}` }));
  const ran = [];
  const runOne = async (t) => {
    ran.push(t.titlePath[0]);
    return [lane({ [t.titlePath[0]]: "boom" })];
  };
  const all = await checkAlone({ tests, runOne });
  assert.equal(ran.length, ALONE_MAX);
  assert.equal(all.failed.size, ALONE_MAX);
  ran.length = 0;
  const late = await checkAlone({ tests, runOne, remainingMs: () => ALONE_MIN_MS - 1 });
  assert.deepEqual(ran, []);
  assert.equal(late.failed.size, 0);
  // Each alone run gets a limit inside the run's time (review: one started with 6 min left must not
  // outlive the run's deadline); none without a deadline.
  const limits = [];
  await checkAlone({ tests: tests.slice(0, 1), runOne: async (_t, _i, limitMs) => (limits.push(limitMs), []) });
  await checkAlone({ tests: tests.slice(0, 1), remainingMs: () => 6 * 60_000, runOne: async (_t, _i, limitMs) => (limits.push(limitMs), []) });
  assert.deepEqual(limits, [null, 6 * 60_000 - ALONE_RESERVE_MS]);
  assert.deepEqual(unseenAtMain(tests.slice(0, 2), new Map(), new Set(), () => false), [], "a spec main lacks cannot be main's");
  assert.deepEqual(
    unseenAtMain(tests.slice(0, 2), new Map(), new Set(), () => true, () => true),
    [],
    "a serial spec's test never runs alone (its earlier tests' setup would be missing)",
  );
  assert.deepEqual(
    unseenAtMain(tests.slice(0, 3), new Map([[tests[0].key, "x"]]), new Set([tests[1].key]), () => true).map((t) => t.titlePath[0]),
    ["t2"],
  );
});

test("fails twice and fails on main the same way: pre-existing on main, the run passes", async () => {
  const suite = fakeSuite({ mains: ["Locator: x\nTimeout 30000ms", "Locator: x\nTimeout 30000ms", "Locator: x\nTimeout 30000ms"] });
  const { doc, exit } = await suite.run();
  assert.equal(exit, EXIT_PASSED);
  const r = byTitle(doc, "mains");
  assert.equal(r.status, "failed", "still listed as failed");
  assert.equal(r.preExistingOnMain, true);
  assert.equal(doc.run.summary.failed, 0);
  assert.equal(doc.run.summary.preExistingOnMain, 1);
});

test("a mix: the flaky one is listed, the twice-failed one still counts; only it goes to main", async () => {
  const suite = fakeSuite({
    wobbly: ["Test timeout of 30000ms exceeded.", "pass"],
    broken: ["expect(x).toBe(1)", "expect(x).toBe(1)", "pass"],
  });
  const { doc, exit } = await suite.run();
  assert.equal(exit, EXIT_FAILED);
  assert.deepEqual(suite.calls.onMain, [["broken"]]);
  assert.equal(byTitle(doc, "wobbly").status, "flaky");
  assert.equal(byTitle(doc, "broken").status, "failed");
  assert.deepEqual(doc.run.summary, { selected: 2, passed: 0, failed: 1, flaky: 1 });
  assert.ok(doc.notes.some((n) => n.startsWith("Flaky (passed on retry")), "the report always lists the flaky ones");
});

test("an affected-tests run (no main check): retried on the branch all the same", async () => {
  const suite = fakeSuite({ broken: ["boom", "boom"], wobbly: ["boom", "pass"] }, { mainCheck: false });
  const { doc, exit } = await suite.run();
  assert.equal(exit, EXIT_FAILED);
  assert.deepEqual(suite.calls.rerun.map((c) => c.titles.sort()), [["broken", "wobbly"]]);
  assert.deepEqual(suite.calls.onMain, []);
  assert.equal(doc.run.summary.flaky, 1);
});

test("a test the retry did not report keeps its failure (never hidden)", () => {
  const first = toReportDocument([lane({ gone: "boom" })]).doc;
  const { doc, flaky } = markRetried(first, new Map(), { sha: SHA });
  assert.deepEqual(flaky, []);
  assert.equal(doc.run.summary.failed, 1);
  assert.match(byTitle(doc, "gone").attempts[0].error.message, /not re-run on this branch: the retry did not report it/);
});

test("a retry that could not run: every failure counts, and the report says why", () => {
  const first = toReportDocument([lane({ a: "boom" })]).doc;
  const { doc } = markRetried(first, null, { sha: SHA, why: "the retry wrote no report" });
  assert.equal(doc.run.summary.failed, 1);
  assert.match(doc.notes[0], /^Not re-run on this branch: the retry wrote no report\. Every failure counts\./);
});

test("the retry fits the deadline: it leaves the main check its time, or does not start", async () => {
  // 30 min left: the retry may take what the main check (15) does not need.
  const ample = fakeSuite({ broken: ["boom", "boom", "pass"] }, { remainingMs: () => 30 * 60_000 });
  await ample.run();
  assert.equal(ample.calls.rerun[0].limitMs, 30 * 60_000 - MAIN_CHECK_MIN_MS - RETRY_MARGIN_MS);

  // 16 min left on a whole-suite run: the retry would eat the main check's time, so it is skipped.
  const tight = fakeSuite({ broken: ["boom", "boom", "pass"] }, { remainingMs: () => 16 * 60_000 });
  const { doc, exit } = await tight.run();
  assert.deepEqual(tight.calls.rerun, []);
  assert.equal(exit, EXIT_FAILED);
  assert.match(doc.notes.find((n) => n.startsWith("Not re-run")) ?? "", /only 16 min of the run's time left/);

  // No main check (an affected run): the whole remainder is the retry's.
  const affected = fakeSuite({ wobbly: ["boom", "pass"] }, { remainingMs: () => 5 * 60_000, mainCheck: false });
  const passed = await affected.run();
  // No main check (an affected run): the remainder less the margin, so the retry stops before the
  // board's own deadline and the report is still written.
  assert.equal(affected.calls.rerun[0].limitMs, 5 * 60_000 - RETRY_MARGIN_MS);
  assert.equal(passed.exit, EXIT_PASSED);
});

test("a retry that hangs and uses its whole limit (plus the kill's wait) still leaves the main check its time", async () => {
  let left = 30 * 60_000;
  const first = toReportDocument([lane({ broken: "boom" })]).doc;
  const onMain = [];
  const { exit } = await judgeFailures(first, {
    retry: true,
    mainCheck: true,
    base: "main",
    sha: SHA,
    remainingMs: () => left,
    rerun: async (tests, limitMs) => {
      // Stopped at its limit, then the SIGKILL's 2 s and a slow report read.
      left -= limitMs + 2_000 + 30_000;
      return { outcomes: retriedOutcomes([lane({ broken: "boom" })]) };
    },
    onMain: async (tests) => {
      onMain.push(tests.map((t) => t.titlePath.at(-1)));
      return { sha: MAIN_SHA, onMain: failedKeys([lane({ broken: "boom" })]) };
    },
  });
  assert.deepEqual(onMain, [["broken"]], "the main check is not skipped as too late");
  assert.equal(exit, EXIT_PASSED, "pre-existing on main: not the card's");
});

test("retryBudget: no deadline, too many failures, too little time", () => {
  // No deadline (a run by hand): capped all the same, so hung tests cannot hold the slot forever.
  assert.deepEqual(retryBudget({ remainingMs: null, failures: 1 }), { limitMs: RETRY_RESERVE_MS });
  assert.match(retryBudget({ remainingMs: null, failures: RETRY_MAX_TESTS + 1 }).skip, /not flakiness/);
  assert.equal(retryBudget({ remainingMs: RETRY_MIN_MS + RETRY_MARGIN_MS, failures: 1 }).limitMs, RETRY_MIN_MS);
  assert.ok("skip" in retryBudget({ remainingMs: RETRY_MIN_MS + RETRY_MARGIN_MS - 1, failures: 1 }));
});

test("--no-retry: failures go straight to the main check, as before", async () => {
  const suite = fakeSuite({ broken: ["boom", "pass", "pass"] }, { retry: false });
  const { exit } = await suite.run();
  assert.deepEqual(suite.calls.rerun, []);
  assert.deepEqual(suite.calls.onMain, [["broken"]]);
  assert.equal(exit, EXIT_FAILED);
});

test("the retry runs with the first attempt's settings: only the specs, the grep and the report dir differ", () => {
  const workersEnv = { AFTERMATH_E2E_WORKERS: "2" };
  const a = suiteCommand({ runMjs: "e2e/run.mjs", specs: ["a.spec.ts", "b.spec.ts"], grep: "x", jsonDir: "/o/playwright", workersEnv });
  const b = suiteCommand({ runMjs: "e2e/run.mjs", specs: ["b.spec.ts"], grep: "y", jsonDir: "/o/playwright-retry", workersEnv });
  const strip = (c) => ({
    args: c.args.filter((x) => !x.endsWith(".spec.ts") && x !== "x" && x !== "y"),
    env: { ...c.env, AFTERMATH_E2E_JSON_DIR: undefined },
  });
  assert.deepEqual(strip(a), strip(b));
  assert.ok(a.args.includes("--grep-invert"));
  assert.equal(b.env.AFTERMATH_E2E_WORKERS, "2");
  // The run's own settings (the review's repeat count) go last, the same for every attempt.
  const repeated = suiteCommand({ runMjs: "r", specs: ["a.spec.ts"], grep: null, jsonDir: "/o", extraArgs: ["--repeat-each", "5"] });
  assert.deepEqual(repeated.args.slice(-2), ["--repeat-each", "5"]);
});

test("a serial spec: A flakes, B (skipped after it) fails on the retry: B counts, the run fails", async () => {
  // First attempt: A fails, so Playwright skips B and C. The retry runs the spec whole: A passes,
  // B fails, C is skipped after it.
  const suite = fakeSuite(
    { A: ["Timeout 30000ms", "pass"], B: ["skip", "expect(b).toBe(1)"], C: ["skip", "skip"] },
    { serial: true },
  );
  const { doc, exit, flaky } = await suite.run();
  assert.equal(exit, EXIT_FAILED, "B never passed in either attempt: a flaky A must not hide it");
  assert.deepEqual(flaky, [`${SPEC} › A`]);
  const b = byTitle(doc, "B");
  assert.equal(b.status, "failed");
  assert.equal(b.failedOnRetry, true);
  assert.match(b.attempts.at(-1).error.message, /^expect\(b\)\.toBe\(1\)/);
  assert.match(b.attempts.at(-1).error.message, /skipped on the first attempt .*failed when re-run on this branch/);
  assert.equal(byTitle(doc, "C").status, "skipped", "still skipped: it never ran");
  assert.deepEqual(doc.run.summary, { selected: 2, passed: 0, failed: 1, flaky: 1 });
  assert.equal(doc.run.results.filter((r) => r.titlePath.at(-1) === "B").length, 1, "B replaces its skip, not listed twice");
  assert.ok(doc.notes.some((n) => n.startsWith("Failed on the retry after a skip")));
  assert.deepEqual(suite.calls.onMain, [["B"]], "B goes on to the main check like any real failure");
});

test("a test that passed on the first attempt and fails on the retry is not counted (it passed once)", async () => {
  const suite = fakeSuite({ A: ["boom", "pass"], B: ["pass", "boom"] }, { serial: true, mainCheck: false });
  const { doc, exit } = await suite.run();
  assert.equal(exit, EXIT_PASSED);
  assert.equal(byTitle(doc, "B").status, "passed");
});

test("the retry's time-up stops its whole tree by pid (no process group of its own)", () => {
  const pairs = parsePs("  10     1\n  11    10\n  12    11\n  13    11\n  20     1\n garbage\n");
  assert.deepEqual(descendantsOf(10, pairs), [12, 13, 11]);
  assert.deepEqual(descendantsOf(20, pairs), []);
});

test("a worker's teardown timeout in a lane where every test passed is a note, not a failure", () => {
  const TEARDOWN = `Worker teardown timeout of 30000ms exceeded.\n\nFailed worker ran 2 tests:\ne2e/${SPEC}:10:1 › ok\ne2e/${SPEC}:20:1 › also ok`;
  const withErrors = (outcomes, errors) => {
    const l = lane(outcomes);
    return { ...l, report: { ...l.report, errors: errors.map((message) => ({ message })) } };
  };
  // Every test passed: noted, not a test failure. Playwright still exits non-zero for it, so the
  // run ends as a harness error (board-e2e.mjs), and the note says so.
  const quiet = toReportDocument([withErrors({ ok: "pass", "also ok": "pass" }, [TEARDOWN])], { notes: ["n"] }).doc;
  assert.equal(quiet.run.summary.failed, 0);
  assert.equal(quiet.run.results.some((r) => r.titlePath[0] === "functional lane error"), false);
  assert.equal(quiet.notes[0], "n");
  assert.match(quiet.notes[1], /^functional lane: Worker teardown timeout of 30000ms exceeded\. Not counted as a test failure: .*ok, also ok/);
  assert.match(quiet.notes[1], /ends as a harness error, not a pass/);
  // A test of the lane failed: the teardown error still counts, never hidden.
  const red = toReportDocument([withErrors({ ok: "pass", broken: "boom" }, [TEARDOWN])]).doc;
  assert.equal(red.run.summary.failed, 2);
  // Any other lane error counts as before.
  const setup = toReportDocument([withErrors({ ok: "pass" }, ["Error in global setup"])]).doc;
  assert.equal(setup.run.summary.failed, 1);
  assert.equal(setup.run.results.at(-1).titlePath[0], "functional lane error");
});

test("the stop lists the tree once; the SIGKILL goes to that same list, gone pids included", async () => {
  // The root comes last, so children are stopped first (`ps` may list nothing in a sandbox).
  assert.equal(treeOf(process.pid).at(-1), process.pid);
  assert.deepEqual(treeOf(null), []);
  // Detached, its group killed in `afterEach`.
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const closed = new Promise((r) => child.once("close", r));
  await new Promise((r) => child.once("spawn", r));
  signalPids([child.pid], "SIGKILL");
  await closed;
  assert.doesNotThrow(() => signalPids([child.pid], "SIGKILL"), "a pid already gone is skipped");
});

test("where ps lists nothing, the tree is walked with pgrep -P, deepest first", () => {
  const children = { 10: "11\n", 11: "12\n13\n", 12: "", 13: "" };
  const asked = [];
  const pgrep = (pid) => {
    asked.push(pid);
    return children[pid] ?? "";
  };
  assert.deepEqual(treeOf(10, { ps: () => "", pgrep }), [12, 13, 11, 10]);
  assert.deepEqual(asked.sort(), [10, 11, 12, 13]);
  // ps lists the pid: its snapshot is used, pgrep is not asked.
  let used = false;
  const tree = treeOf(10, { ps: () => "10 1\n11 10\n", pgrep: () => ((used = true), "") });
  assert.deepEqual(tree, [11, 10]);
  assert.equal(used, false);
  // Neither lists anything: the root alone, still signalled.
  assert.deepEqual(treeOf(10, { ps: () => "", pgrep: () => "" }), [10]);
});

test("a test that failed only on the retry carries no screenshot (the retry's copies are not kept)", () => {
  const first = toReportDocument([lane({ A: "boom", B: "skip" })]).doc;
  const retried = new Map(retriedOutcomes([lane({ A: "pass", B: "expect(b)" })]));
  // B's retry result points at the retry's own copy (index 0), which the first run's results/
  // holds as A's first-attempt screenshot.
  const key = [...retried.keys()].find((k) => k.includes("B"));
  const b = retried.get(key);
  retried.set(key, { ...b, attempts: b.attempts.map((a) => ({ ...a, artifacts: [{ kind: "screenshot", path: "0.png" }] })) });
  const { doc } = markRetried(first, retried, { sha: SHA });
  const r = byTitle(doc, "B");
  assert.equal(r.failedOnRetry, true);
  assert.ok(r.attempts.every((a) => a.artifacts === undefined), "no path into the first run's results/");
  assert.match(r.attempts.at(-1).error.message, /^expect\(b\)/);
});
