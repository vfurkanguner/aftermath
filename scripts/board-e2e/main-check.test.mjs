// node --test scripts/board-e2e/main-check.test.mjs
//
// "Pre-existing on main" (owner, 2026-12-07, third restart): a whole-suite run's failures that also
// fail at main's head are main's. Here: which failures are re-run, how they are pinned by --grep,
// and how the report marks them without hiding them.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { headOf, MAIN_CHECK_MIN_MS, rerunPlan, tooLateFor } from "./main-check.mjs";
import { annotateFailures, failedKeys, failedTests, markPreExisting, toHtml } from "./report.mjs";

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

/** A one-lane Playwright JSON report with these tests' outcomes. */
const lane = (tests) => ({
  lane: "functional",
  report: {
    stats: { duration: 1 },
    suites: tests.map(([file, title, ok]) => ({
      title: file,
      file,
      specs: [{ title, file, tests: [{ status: ok ? "expected" : "unexpected", results: [{ status: ok ? "passed" : "failed" }] }] }],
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
      ["phase-13-drawer-tests.spec.ts", "badge-tests-failed", false],
      ["phase-15-mcp-apps.spec.ts", "mcp-app-read-only", false],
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

test("nothing fails at main: the report is unchanged", () => {
  const before = doc();
  const { doc: after, marked } = markPreExisting(before, new Set(), "abc");
  assert.equal(after, before);
  assert.deepEqual(marked, []);
});

test("main's head is read from the base ref, else origin/<base>; an unknown base is null", () => {
  const repo = mkdtempSync(join(tmpdir(), "main-check-"));
  try {
    const g = (...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" });
    g("init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "a\n");
    g("add", ".");
    g("commit", "-qm", "a");
    const sha = g("rev-parse", "HEAD").stdout.trim();
    assert.equal(headOf(repo, "main"), sha);
    assert.equal(headOf(repo, "nope"), null);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("each failure that still counts says what the main check found, in its own message", () => {
  const onMain = failedKeys([lane([["phase-13-drawer-tests.spec.ts", "badge-tests-failed", false]])]);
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
