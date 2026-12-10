import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { SuiteRuns } from "../test-support/fake-suite.js";
import { runSuite, type SuiteOutcome } from "./test-run.js";

/*
 * "Pre-existing on main" (owner, 2026-12-07, third restart): the board's adapter re-runs a
 * whole-suite run's failures at main's head and marks those that fail there too. The runner keeps
 * them in the report but never counts them as the card's failures.
 */

const runs = new SuiteRuns();
// Passed, failed or timed out: no fake suite outlives its test (hotfix 2026-12-09).
afterEach(async () => {
  expect(await runs.cleanup()).toEqual([]);
}, 30_000);

const result = (title: string, status: string, preExistingOnMain?: boolean) => ({
  titlePath: [title],
  file: "phase-13-drawer-tests.spec.ts",
  status,
  attempts: [status === "passed" ? {} : { error: { message: `${title} failed` } }],
  ...(preExistingOnMain === undefined ? {} : { preExistingOnMain }),
});

/** Runs a fake suite that writes `doc` as its report and exits `code`. */
const suiteWith = (doc: unknown, code: number): Promise<SuiteOutcome> => {
  const root = runs.root("preexisting-");
  const worktree = join(root, "wt");
  mkdirSync(worktree, { recursive: true });
  const script = join(root, "suite.cjs");
  writeFileSync(
    script,
    `${runs.guard()}
const fs = require("node:fs"); const path = require("node:path");
const out = process.argv[process.argv.indexOf("--output") + 1];
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "report.json"), ${JSON.stringify(JSON.stringify(doc))});
process.exit(${code});`,
  );
  return runs.run(
    runSuite({
      cwd: worktree,
      command: `'${process.execPath}' '${script}'`,
      outputRel: ".aftermath/e2e/run",
      reportDir: join(root, "kept"),
      timeoutMs: 30_000,
      app: null,
      sandbox: null,
    }),
  );
};

test("every failure pre-existing on main: the card passes, and they are not listed as its failures", async () => {
  const outcome = await suiteWith(
    {
      schemaVersion: "report-1",
      run: {
        results: [result("ok", "passed"), result("badge-tests-failed", "failed", true), result("mcp", "timed-out", true)],
        summary: { selected: 3, passed: 1, failed: 0, flaky: 0, preExistingOnMain: 2 },
      },
    },
    0,
  );
  expect(outcome.kind).toBe("passed");
  if (outcome.kind === "passed") {
    expect(outcome.report.failed).toBe(0);
    expect(outcome.report.failures).toEqual([]);
    // UI 5: listed apart, for the drawer's "pre-existing on main" badge.
    expect(outcome.report.preExisting?.map((f) => f.name)).toEqual([
      "phase-13-drawer-tests.spec.ts › badge-tests-failed",
      "phase-13-drawer-tests.spec.ts › mcp",
    ]);
    expect(outcome.report.preExisting?.[0]?.message).toBe("badge-tests-failed failed");
  }
});

test("a failure of the card's own beside main's: failed, listing only the card's", async () => {
  const outcome = await suiteWith(
    {
      schemaVersion: "report-1",
      run: {
        results: [result("mine", "failed"), result("badge-tests-failed", "failed", true)],
        summary: { selected: 2, passed: 0, failed: 1, flaky: 0, preExistingOnMain: 1 },
      },
    },
    1,
  );
  expect(outcome.kind).toBe("failed");
  if (outcome.kind === "failed") {
    expect(outcome.report.failed).toBe(1);
    expect(outcome.report.failures.map((f) => f.name)).toEqual(["phase-13-drawer-tests.spec.ts › mine"]);
    expect(outcome.report.preExisting?.map((f) => f.name)).toEqual(["phase-13-drawer-tests.spec.ts › badge-tests-failed"]);
  }
});
