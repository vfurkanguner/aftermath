// node --test scripts/board-e2e/main-check.test.mjs
//
// "Pre-existing on main" (owner, 2026-12-07, third restart): a whole-suite run's failures that also
// fail at main's head are main's. Here: which failures are re-run, how they are pinned by --grep,
// and how the report marks them without hiding them.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  abandonMainCheck,
  addMainCheckWorktree,
  headOf,
  MAIN_CHECK_MIN_MS,
  mainCheckApplies,
  prepLockPath,
  releasePrepLock,
  rerunPlan,
  staleMainChecks,
  sweepMainChecks,
  takePrepLock,
  tooLateFor,
} from "./main-check.mjs";

// Review 2026-12-14: three card runs failing at once ran three main checks' installs and builds at
// once. They now take one lock per repo, in git's common dir: a second waits, a dead owner's lock
// is taken over, and a lock held too long is passed by.
test("main checks' install and build: one at a time per repo; a dead owner's lock is taken over", async () => {
  const dir = mkdtempSync(join(tmpdir(), "prep-lock-"));
  try {
    const lock = join(dir, "ae2e-main-prep.lock");
    assert.equal(await takePrepLock(lock), true);
    assert.equal(existsSync(join(lock, "pid")), true);
    // Another live run holds it (this pid is ours, so fake a live other owner): a second waits,
    // then passes it by once the wait is over.
    writeFileSync(join(lock, "pid"), "424242");
    let clock = 0;
    const waited = await takePrepLock(lock, { isAlive: () => true, pollMs: 1, waitMs: 5, now: () => (clock += 2) });
    assert.equal(waited, false);
    assert.equal(existsSync(lock), true, "a live owner's lock is never removed");
    // The owner died: its lock is taken over at once.
    assert.equal(await takePrepLock(lock, { isAlive: () => false, pollMs: 1, waitMs: 0 }), true);
    releasePrepLock();
    assert.equal(existsSync(lock), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the prep lock lives in the repo's common git dir, shared by all its worktrees", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "prep-lock-repo-")));
  try {
    spawnSync("git", ["init", "-q", dir]);
    assert.equal(prepLockPath(dir), join(dir, ".git", "ae2e-main-prep.lock"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
import { packagingResult } from "./packaging.mjs";
import {
  annotateFailures,
  failedKeys,
  failedTests,
  passedKeys,
  failureSignature,
  mainCheckNote,
  mainCheckResults,
  markPreExisting,
  noLaneReportCopy,
  toHtml,
  toReportDocument,
  withoutLaneReports,
} from "./report.mjs";

test("harness 2026-12-14: an affected card run checks its failures at main too (main's baseline is fed); never the nightly or a probe", () => {
  // The card runs are affected-only: a main check kept for the whole suite never ran, and main's
  // baseline stayed empty (every failure red on main cost the card a round).
  assert.equal(mainCheckApplies({ wholeSuite: false, enabled: true, nightly: false, probe: false }), true);
  assert.equal(mainCheckApplies({ wholeSuite: false, enabled: true, nightly: true, probe: false }), false);
  assert.equal(mainCheckApplies({ wholeSuite: false, enabled: true, nightly: false, probe: true }), false);
  assert.equal(mainCheckApplies({ wholeSuite: false, enabled: false, nightly: false, probe: false }), false);
  assert.equal(mainCheckApplies({ wholeSuite: true, enabled: true, nightly: false, probe: false }), true);
});

const doc = () => ({
  schemaVersion: "report-1",
  notes: ["Ran the whole suite: e2e/run.mjs changed."],
  run: {
    durationMs: 1,
    results: [
      { titlePath: ["badge-tests-failed"], file: "phase-13-drawer-tests.spec.ts", status: "failed", attempts: [{ error: { message: "lamp" } }] },
      { titlePath: ["mcp-app-read-only"], file: "phase-15-mcp-apps.spec.ts", status: "timed-out", attempts: [{ error: { message: "x" } }] },
      { titlePath: ["mine"], file: "phase-13-test-runs.spec.ts", status: "failed", attempts: [{ error: { message: "y" } }] },
      { titlePath: ["fine"], file: "phase-1.spec.ts", status: "passed", attempts: [{}] },
      { titlePath: ["functional lane error"], status: "failed", attempts: [{ error: { message: "teardown" } }] },
      { titlePath: ["not run: perf"], file: "phase-6-perf.spec.ts", selected: false, status: "skipped", attempts: [] },
    ],
    summary: { selected: 5, passed: 1, failed: 4, flaky: 0 },
  },
});

/** A one-lane Playwright JSON report with these tests' outcomes (a failure's message: `message`). */
const lane = (tests) => ({
  lane: "functional",
  report: {
    stats: { duration: 1 },
    suites: tests.map(([file, title, ok, message]) => ({
      title: file,
      file,
      specs: [
        {
          title,
          file,
          tests: [
            {
              status: ok ? "expected" : "unexpected",
              results: [{ status: ok ? "passed" : "failed", ...(message === undefined ? {} : { error: { message } }) }],
            },
          ],
        },
      ],
    })),
  },
});

test("only failures that can be re-run by name are checked: not lane errors, skips or passes", () => {
  assert.deepEqual(
    failedTests(doc()).map((t) => [t.file, t.titlePath.join(" › ")]),
    [
      ["phase-13-drawer-tests.spec.ts", "badge-tests-failed"],
      ["phase-15-mcp-apps.spec.ts", "mcp-app-read-only"],
      ["phase-13-test-runs.spec.ts", "mine"],
    ],
  );
});

test("the re-run at main pins each failed test by --grep, and leaves out specs main does not have", () => {
  const plan = rerunPlan(failedTests(doc()), (file) => file !== "phase-13-test-runs.spec.ts");
  assert.deepEqual(plan.specs, ["phase-13-drawer-tests.spec.ts", "phase-15-mcp-apps.spec.ts"]);
  assert.match("chromium phase-13-drawer-tests.spec.ts badge-tests-failed", new RegExp(plan.grep));
  assert.doesNotMatch("chromium phase-13-drawer-tests.spec.ts badge-passes", new RegExp(plan.grep));
  assert.equal(rerunPlan(failedTests(doc()), () => false).grep, null);
});

test("failures that also fail at main's head are marked pre-existing, listed, and no longer count", () => {
  // At main: the drawer and MCP failures fail too; the card's own one is not run there or passes.
  const onMain = failedKeys([
    lane([
      ["phase-13-drawer-tests.spec.ts", "badge-tests-failed", false, "lamp"],
      ["phase-15-mcp-apps.spec.ts", "mcp-app-read-only", false, "x"],
      ["phase-13-test-runs.spec.ts", "mine", true],
    ]),
  ]);
  const { doc: marked, marked: names } = markPreExisting(doc(), onMain, "7dbaccd7865ed0ab");
  assert.deepEqual(names, ["phase-13-drawer-tests.spec.ts › badge-tests-failed", "phase-15-mcp-apps.spec.ts › mcp-app-read-only"]);
  // Still listed as failed, marked; the card's own failure and the lane error still count.
  assert.deepEqual(
    marked.run.results.filter((r) => r.preExistingOnMain === true).map((r) => r.status),
    ["failed", "timed-out"],
  );
  assert.equal(marked.run.summary.failed, 2);
  assert.equal(marked.run.summary.preExistingOnMain, 2);
  assert.match(marked.notes[0], /^Pre-existing on main \(7dbaccd786\): 2 failure\(s\) also fail at main's head/);
  const html = toHtml(marked);
  assert.match(html, /2 failed · 2 pre-existing on main/);
  assert.match(html, /<h2>Pre-existing on main/);
});

test("main's baseline (harness 2026-12-13): what the check saw at main's sha, by the board's test names", () => {
  // At main: the drawer failure fails the same way, the MCP one differently, the card's own passes.
  const lanes = [
    lane([
      ["phase-13-drawer-tests.spec.ts", "badge-tests-failed", false, "lamp"],
      ["phase-15-mcp-apps.spec.ts", "mcp-app-read-only", false, "something else"],
      ["phase-13-test-runs.spec.ts", "mine", true],
    ]),
  ];
  assert.deepEqual(mainCheckResults(doc(), failedKeys(lanes), "7dbaccd7865ed0ab", passedKeys(lanes)), {
    sha: "7dbaccd7865ed0ab",
    passed: ["phase-13-test-runs.spec.ts › mine"],
    failed: ["phase-13-drawer-tests.spec.ts › badge-tests-failed"],
  });
});

test("main's baseline: a failure that never ran at main (a spec main lacks, a torn report) is in neither list", () => {
  // Review f7ba5cd18: recorded as passed, it overwrote the nightly's red-on-main row, and every
  // later card failing it got an "own" verdict for a test red on main.
  // Main lacks phase-13-test-runs.spec.ts (rerunPlan drops it); the MCP spec's lane report is torn.
  const lanes = [lane([["phase-13-drawer-tests.spec.ts", "badge-tests-failed", false, "lamp"]])];
  assert.deepEqual(mainCheckResults(doc(), failedKeys(lanes), "7dbaccd7865ed0ab", passedKeys(lanes)), {
    sha: "7dbaccd7865ed0ab",
    passed: [],
    failed: ["phase-13-drawer-tests.spec.ts › badge-tests-failed"],
  });
  // No spec left to run at main: nothing at all is recorded.
  assert.deepEqual(mainCheckResults(doc(), new Map(), "7dbaccd7865ed0ab", new Set()), { sha: "7dbaccd7865ed0ab", passed: [], failed: [] });
});

test("nothing fails at main: the report is unchanged", () => {
  const before = doc();
  const { doc: after, marked } = markPreExisting(before, new Map(), "abc");
  assert.equal(after, before);
  assert.deepEqual(marked, []);
});

test("main's head is read from the base ref, else origin/<base>; an unknown base is null", () => {
  const repo = mkdtempSync(join(tmpdir(), "main-check-"));
  try {
    // AFT-545: never walk up into an enclosing checkout even if TMPDIR points inside one.
    const env = { ...process.env, GIT_CEILING_DIRECTORIES: dirname(repo) };
    const g = (...args) =>
      spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8", env });
    assert.equal(g("init", "-q", "-b", "main").status, 0);
    writeFileSync(join(repo, "a.txt"), "a\n");
    assert.equal(g("add", ".").status, 0);
    assert.equal(g("commit", "-qm", "a").status, 0);
    const sha = g("rev-parse", "HEAD").stdout.trim();
    assert.equal(headOf(repo, "main"), sha);
    assert.equal(headOf(repo, "nope"), null);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("each failure that still counts says what the main check found, in its own message", () => {
  const onMain = failedKeys([lane([["phase-13-drawer-tests.spec.ts", "badge-tests-failed", false, "lamp"]])]);
  const { doc: marked } = markPreExisting(doc(), onMain, "7dbaccd7865ed0ab");
  const out = annotateFailures(marked, "checked against main 7dbaccd786: passes there, so this change's");
  const byTitle = Object.fromEntries(out.run.results.map((r) => [r.titlePath[0], r.attempts.at(-1)?.error?.message]));
  // Main's own failure keeps its message; the card's and the lane error say what the check found.
  assert.equal(byTitle["badge-tests-failed"], "lamp");
  assert.equal(byTitle.mine, "y\n\n[checked against main 7dbaccd786: passes there, so this change's]");
  assert.equal(byTitle["functional lane error"], "teardown");
  assert.equal(byTitle.fine, undefined);
});

test("the check is skipped when too little of the run's time is left, and says how much", () => {
  assert.equal(tooLateFor(null), null);
  assert.equal(tooLateFor(MAIN_CHECK_MIN_MS + 1), null);
  assert.match(tooLateFor(5 * 60_000) ?? "", /^only 5 min of the run's time left \(it needs 15\)$/);
});

test("a serial spec's failure is re-run with its whole spec, never its one test alone", () => {
  // Follow-ups B: its tests build on the ones before; one alone at main fails for that reason.
  const tests = [
    { file: "phase-14-pairing.spec.ts", titlePath: ["fifth step"] },
    { file: "phase-14-pairing.spec.ts", titlePath: ["sixth step"] },
    { file: "phase-13-drawer-tests.spec.ts", titlePath: ["badge-tests-failed"] },
  ];
  const plan = rerunPlan(tests, () => true, (file) => file === "phase-14-pairing.spec.ts");
  assert.deepEqual(plan.specs, ["phase-14-pairing.spec.ts", "phase-13-drawer-tests.spec.ts"]);
  const grep = new RegExp(plan.grep);
  assert.match("chromium phase-14-pairing.spec.ts first step", grep);
  assert.match("chromium phase-13-drawer-tests.spec.ts badge-tests-failed", grep);
  assert.doesNotMatch("chromium phase-13-drawer-tests.spec.ts badge-passes", grep);
  // Only serial specs: no --grep at all (each runs whole).
  assert.equal(rerunPlan(tests.slice(0, 1), () => true, () => true).grep, null);
  assert.deepEqual(rerunPlan(tests.slice(0, 1), () => true, () => true).specs, ["phase-14-pairing.spec.ts"]);
});

test("a failure counts as main's only when main fails it the same way", () => {
  // Follow-ups B: a timeout under load at main says nothing about the card's failed assertion.
  const card = {
    schemaVersion: "report-1",
    notes: [],
    run: {
      durationMs: 1,
      results: [
        {
          titlePath: ["same"],
          file: "a.spec.ts",
          status: "failed",
          attempts: [{ error: { message: "Error: Timed out 5000ms waiting for expect(locator).toBeVisible()\nLocator: getByTestId('x')\n\nCall log: …" } }],
        },
        {
          titlePath: ["different"],
          file: "a.spec.ts",
          status: "failed",
          attempts: [{ error: { message: "Error: expect(received).toBe(expected)\nExpected: 3\nReceived: 2" } }],
        },
      ],
      summary: { selected: 2, passed: 0, failed: 2, flaky: 0 },
    },
  };
  const onMain = failedKeys([
    lane([
      // Another timing, the same assertion on the same locator: the same failure.
      ["a.spec.ts", "same", false, "Error: Timed out 7000ms waiting for expect(locator).toBeVisible()\nLocator: getByTestId('x')"],
      ["a.spec.ts", "different", false, "Test timeout of 30000ms exceeded."],
    ]),
  ]);
  const { doc: out, marked } = markPreExisting(card, onMain, "7dbaccd7865ed0ab");
  assert.deepEqual(marked, ["a.spec.ts › same"]);
  assert.equal(out.run.summary.failed, 1);
  const different = out.run.results.find((r) => r.titlePath[0] === "different");
  assert.equal(different.preExistingOnMain, undefined);
  assert.match(different.attempts[0].error.message, /\[fails at main 7dbaccd786 too, but differently \(Test timeout of #ms exceeded\.\), so this change's\]$/);
  // The generic main-check line is not added on top.
  const annotated = annotateFailures(out, "checked against main 7dbaccd786: passes there, so this change's");
  assert.doesNotMatch(annotated.run.results.find((r) => r.titlePath[0] === "different").attempts[0].error.message, /passes there/);
  // Another locator is another failure.
  assert.notEqual(
    failureSignature("Error: Timed out 5000ms waiting for expect(locator).toBeVisible()\nLocator: getByTestId('x')"),
    failureSignature("Error: Timed out 5000ms waiting for expect(locator).toBeVisible()\nLocator: getByTestId('y')"),
  );
});

test("the main check's note tells 'passes at main' from 'fails there differently' (follow-ups E)", () => {
  const result = (title, message) => ({ titlePath: [title], file: "a.spec.ts", status: "failed", attempts: [{ error: { message } }] });
  const card = (...results) => ({
    schemaVersion: "report-1",
    notes: [],
    run: { durationMs: 1, results, summary: { selected: results.length, passed: 0, failed: results.length, flaky: 0 } },
  });
  const assertion = "Error: expect(received).toBe(expected)";
  // Every failure fails at main, but differently: never "none of the failures fails there".
  const allDifferent = markPreExisting(card(result("t1", assertion)), failedKeys([lane([["a.spec.ts", "t1", false, "Test timeout of 30000ms exceeded."]])]), "7dbaccd7865ed0ab");
  assert.deepEqual(allDifferent.marked, []);
  const note1 = mainCheckNote(allDifferent.doc, "main", "7dbaccd786");
  assert.doesNotMatch(note1, /none of the failures fails there/);
  assert.match(note1, /every failure fails there too, but differently/);
  // One passes at main, one fails there differently.
  const mixed = markPreExisting(
    card(result("t1", assertion), result("t2", assertion)),
    failedKeys([lane([["a.spec.ts", "t1", false, "Test timeout of 30000ms exceeded."]])]),
    "7dbaccd7865ed0ab",
  );
  assert.match(mainCheckNote(mixed.doc, "main", "7dbaccd786"), /1 failure\(s\) pass there; 1 fail there too, but differently/);
  // None fails at main.
  assert.match(mainCheckNote(card(result("t1", assertion)), "main", "7dbaccd786"), /none of the failures fails there/);
  // Review: one fails there differently, the other never ran there (its spec is not on main): it
  // is not said to pass there.
  const atMain = [lane([["a.spec.ts", "t1", false, "Test timeout of 30000ms exceeded."]])];
  const unrun = markPreExisting(card(result("t1", assertion), result("t2", assertion)), failedKeys(atMain), "7dbaccd7865ed0ab");
  const note2 = mainCheckNote(unrun.doc, "main", "7dbaccd786", passedKeys(atMain));
  assert.match(note2, /: 1 fail there too, but differently; 1 did not run there\. All count against this change\.$/);
  assert.doesNotMatch(note2, /pass there/);
  // Nothing ran there: never "none of the failures fails there".
  const note3 = mainCheckNote(card(result("t1", assertion)), "main", "7dbaccd786", new Set());
  assert.match(note3, /: 1 did not run there\. All count against this change\.$/);
  // One passes, one never ran.
  const passedT1 = [lane([["a.spec.ts", "t1", true]])];
  assert.match(
    mainCheckNote(card(result("t1", assertion), result("t2", assertion)), "main", "7dbaccd786", passedKeys(passedT1)),
    /: 1 failure\(s\) pass there; 1 did not run there\./,
  );
});

test("a failure's signature ignores worktree paths and ids that differ between the card's run and main's (follow-ups E)", () => {
  assert.equal(
    failureSignature("Error: ENOENT: no such file or directory, open '/Volumes/dev/app/.aftermath/worktrees/card-x/e2e/out/a.json'"),
    failureSignature("Error: ENOENT: no such file or directory, open '/private/var/folders/T/ae2e-main-4242-xyz/e2e/out/a.json'"),
  );
  assert.equal(
    failureSignature("Error: card 3f2a9c1e-4b5d-4e6f-8a7b-9c0d1e2f3a4b not found"),
    failureSignature("Error: card 0a1b2c3d-1111-4222-8333-944455556666 not found"),
  );
  assert.equal(failureSignature("Error: no commit 840ffa22 on main"), failureSignature("Error: no commit a0f13c5e on main"));
  // Different text is still a different failure; a URL's host and port are not a path.
  assert.notEqual(failureSignature("Error: ENOENT: open '/a/b/c.json'"), failureSignature("Error: EACCES: open '/a/b/c.json'"));
  assert.match(failureSignature("Error: page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:5173/board"), /localhost:#/);
});

test("a serial spec marked whole stays whole even when a later test of it is not seen as serial (follow-ups E)", () => {
  let calls = 0;
  const flaky = () => (calls += 1) === 1;
  const plan = rerunPlan(
    [
      { file: "s.spec.ts", titlePath: ["one"] },
      { file: "s.spec.ts", titlePath: ["two"] },
    ],
    () => true,
    flaky,
  );
  assert.deepEqual(plan.specs, ["s.spec.ts"]);
  assert.equal(plan.grep, null);
});

test("the packaging check is never re-run at main or annotated by the main check", () => {
  const check = packagingResult({ exit: 1, output: "FAIL" });
  const { doc: report } = toReportDocument([], { checks: [check] });
  assert.deepEqual(failedTests(report), []);
  const out = annotateFailures(report, "checked against main abc: passes there, so this change's");
  assert.doesNotMatch(out.run.results[0].attempts[0].error.message, /checked against main/);
});

test("no lane report: a harness error, unless a check failed, whose result the report then keeps", () => {
  // Follow-ups B: a lane crashing at startup must not hide a failed packaging externals check.
  const failed = packagingResult({ exit: 1, output: "[check-externals] FAIL" });
  const passed = packagingResult({ exit: 0, output: "" });
  assert.equal(withoutLaneReports([], [], 1), null);
  assert.equal(withoutLaneReports([], [passed], 1), null);
  const kept = withoutLaneReports([], [failed], 1);
  assert.deepEqual(kept?.map((c) => c.titlePath[0]), ["packaging externals check", "e2e/run.mjs"]);
  const { doc: report } = toReportDocument([], { checks: kept ?? [] });
  assert.equal(report.run.summary.failed, 2);
  assert.equal(report.run.results[1].attempts[0].error.message, noLaneReportCopy(1));
  // With lane reports the checks are as they were.
  const lanes = [lane([["a.spec.ts", "t", true]])];
  assert.deepEqual(withoutLaneReports(lanes, [failed], 0), [failed]);
});

test("AFT-624: no lane report, but a test's own record says it failed: reported as that test's failure", () => {
  // AFT-622's run: the functional lane ran and phase-13-git-sync failed, yet Playwright's JSON report
  // was never written, so the board called it a harness error ("wrote no Playwright report").
  const records = [
    { test: "git-sync-ok", status: "passed", durationMs: 100, orderFile: "phase-13-git-sync.spec.ts", screenshots: [] },
    { test: "git-sync-stale-base", status: "failed", durationMs: 36838, orderFile: "phase-13-git-sync.spec.ts", screenshots: [] },
    { test: "slow", status: "timedOut", durationMs: 90000, orderFile: "phase-14-git-panel.spec.ts", screenshots: [] },
  ];
  const runLanes = {
    lanes: {
      functional: { status: "failed", exitCode: 1, signal: "SIGKILL" },
      device: { status: "skipped", exitCode: 0 },
    },
  };
  const kept = withoutLaneReports([], [], 1, { records, runLanes });
  assert.notEqual(kept, null);
  const { doc: report } = toReportDocument([], { checks: kept ?? [] });
  assert.equal(report.run.summary.failed, 2);
  assert.deepEqual(
    report.run.results.map((r) => [r.file, r.titlePath.join(" › "), r.status]),
    [
      ["phase-13-git-sync.spec.ts", "git-sync-stale-base", "failed"],
      ["phase-14-git-panel.spec.ts", "slow", "timed-out"],
    ],
  );
  // Re-runnable by name (the flaky retry and the main check judge it like any failure).
  assert.deepEqual(failedTests(report).length, 2);
  assert.match(report.run.results[0].attempts[0].error.message, /functional lane killed by SIGKILL/);
  // No recorded failure: still a harness error, now naming how the lanes ended.
  assert.equal(withoutLaneReports([], [], 1, { records: records.slice(0, 1), runLanes }), null);
  assert.equal(noLaneReportCopy(1, runLanes), "e2e/run.mjs wrote no Playwright report (exit 1; functional lane killed by SIGKILL)");
  assert.equal(
    noLaneReportCopy(1, { lanes: { functional: { status: "failed", exitCode: 1 } } }),
    "e2e/run.mjs wrote no Playwright report (exit 1; functional lane exit 1)",
  );
  assert.equal(noLaneReportCopy(1), "e2e/run.mjs wrote no Playwright report (exit 1)");
});

const gitRepo = () => {
  const repo = mkdtempSync(join(tmpdir(), "main-check-repo-"));
  // AFT-545: isolate fixture git repos from any enclosing checkout when TMPDIR is inside it.
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: dirname(repo) };
  const g = (...args) =>
    spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8", env });
  assert.equal(g("init", "-q", "-b", "main").status, 0);
  writeFileSync(join(repo, "a.txt"), "a\n");
  assert.equal(g("add", ".").status, 0);
  assert.equal(g("commit", "-qm", "a").status, 0);
  return { repo, g, sha: g("rev-parse", "HEAD").stdout.trim() };
};
const listed = (g) => g("worktree", "list", "--porcelain").stdout;

test("a stopped main check's worktree is unregistered and deleted", () => {
  const { repo, g, sha } = gitRepo();
  try {
    const dir = addMainCheckWorktree(repo, sha);
    assert.notEqual(dir, null);
    assert.match(dir, new RegExp(`ae2e-main-${process.pid}-`));
    assert.ok(listed(g).includes(dir));
    abandonMainCheck();
    assert.equal(existsSync(dir), false);
    assert.equal(existsSync(`${dir}-trash`), false);
    assert.equal(listed(g).includes(dir), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a killed run's leftover main check is swept by the next run; a live run's is kept", () => {
  // Follow-ups B: SIGKILL mid-delete left a registered worktree and a partly deleted tree.
  const { repo, g, sha } = gitRepo();
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "main-check-tmp-")));
  try {
    const dead = join(tmp, "ae2e-main-4000001-abc");
    const live = join(tmp, "ae2e-main-4000002-def");
    const trash = join(tmp, "ae2e-main-4000001-ghi-trash");
    g("worktree", "add", "--detach", dead, sha);
    g("worktree", "add", "--detach", live, sha);
    mkdirSync(join(trash, "node_modules"), { recursive: true });
    const isAlive = (pid) => pid === 4000002;
    assert.deepEqual(staleMainChecks([dead, live, trash, join(tmp, "other")], isAlive), [dead, trash]);
    const swept = sweepMainChecks(repo, { dir: tmp, isAlive });
    assert.deepEqual([...swept].sort(), [dead, trash].sort());
    assert.equal(existsSync(dead), false);
    assert.equal(existsSync(trash), false);
    assert.equal(existsSync(live), true);
    assert.equal(listed(g).includes(dead), false);
    assert.ok(listed(g).includes(live));
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(tmp, { recursive: true, force: true });
  }
});
