import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { budgetStopped, markIncomplete, notRunOf, STOP_AT_ENV } from "./budget.mjs";
import { toReportDocument } from "./report.mjs";

/*
 * The time budget through real Playwright (review of 2026-12-09): the stop time in
 * `AFTERMATH_E2E_STOP_AT`, turned into `globalTimeout` by e2e/helpers/stop-at.mjs (as
 * e2e/playwright.config.ts does), ends a run that would outlast it; its JSON report is what the
 * adapter marks incomplete; and a `--list` past the stop time still answers (run.mjs asks it before
 * each lane: a failed listing sent the perf lane to its load gate until the board killed the run).
 * Skipped where Playwright is not installed.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const playwright = join(root, "node_modules", ".bin", "playwright");
const installed = existsSync(playwright);

/** A tiny Playwright project whose config reads the stop time the way e2e/playwright.config.ts does. */
function project() {
  const dir = mkdtempSync(join(tmpdir(), "budget-pw-"));
  // The package's ES module entry (its `index.js` is CommonJS: no named `test` export to import).
  const entry = createRequire(join(root, "e2e", "playwright.config.ts")).resolve("@playwright/test");
  const testUrl = pathToFileURL(join(dirname(entry), "index.mjs")).href;
  const stopAtUrl = pathToFileURL(join(root, "e2e", "helpers", "stop-at.mjs")).href;
  const report = join(dir, "out", "functional.json");
  mkdirSync(dirname(report), { recursive: true });
  writeFileSync(
    join(dir, "budget.config.mjs"),
    `import { globalTimeoutOf, stopAtFromEnv } from ${JSON.stringify(stopAtUrl)};
const globalTimeout = globalTimeoutOf(stopAtFromEnv(process.env), Date.now(), process.argv);
export default {
  testDir: ".",
  testMatch: "*.spec.mjs",
  workers: 1,
  retries: 0,
  timeout: 120000,
  ...(globalTimeout === undefined ? {} : { globalTimeout }),
  reporter: [["json", { outputFile: ${JSON.stringify(report)} }]],
};
`,
  );
  writeFileSync(
    join(dir, "a.spec.mjs"),
    `import { test } from ${JSON.stringify(testUrl)};
test("quick", async () => {});
test("outlasts the stop time", async () => { await new Promise((r) => setTimeout(r, 90000)); });
test("never started", async () => {});
`,
  );
  return { dir, config: join(dir, "budget.config.mjs"), report };
}

const pw = (args, env) =>
  spawnSync(playwright, ["test", ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 100_000,
    env: { ...process.env, ...env },
  });

test("a real run past its stop time ends early with a report the adapter marks incomplete", { skip: !installed }, () => {
  const p = project();
  try {
    const started = Date.now();
    const r = pw(["-c", p.config], { [STOP_AT_ENV]: String(Date.now() + 8_000) });
    // Ended by the stop time, not by the 90 s test (nor the spawn's 100 s limit).
    assert.notEqual(r.status, 0, r.stdout + r.stderr);
    assert.ok(Date.now() - started < 60_000, `took ${Date.now() - started} ms`);
    const lanes = [{ lane: "functional", report: JSON.parse(readFileSync(p.report, "utf8")) }];
    assert.equal(budgetStopped(lanes), true);
    assert.ok(notRunOf(lanes) >= 2, `not run: ${notRunOf(lanes)}`);
    const marked = markIncomplete(toReportDocument(lanes).doc, lanes);
    // The budget's error and the interrupted test are no failures of the card's.
    assert.equal(marked.run.summary.failed, 0);
    assert.equal(marked.run.incomplete.reason, "time-budget");
    assert.ok(marked.run.incomplete.notRun >= 2);
  } finally {
    rmSync(p.dir, { recursive: true, force: true });
  }
});

test("a --list past the stop time still answers how many tests it selects", { skip: !installed }, () => {
  const p = project();
  try {
    const r = pw(["-c", p.config, "--list"], { [STOP_AT_ENV]: String(Date.now() - 60_000) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Total: 3 tests/);
  } finally {
    rmSync(p.dir, { recursive: true, force: true });
  }
});
