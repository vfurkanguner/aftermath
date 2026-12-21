import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { SuiteRuns } from "../test-support/fake-suite.js";
import { fromJunitXml, runnerErrorLine } from "./project-report.js";
import { REPORT_UNREADABLE_COPY, runSuite, type SuiteOutcome } from "./test-run.js";

/*
 * AFT-591: a project whose suite is not e2e (Rovenue: Playwright with its own reporters) is judged
 * from its own report, or from its exit code when it writes none the board reads; and the reason an
 * error shows is the runner's own, never the API's ERROR log the runner printed beside it.
 */

const runs = new SuiteRuns();
afterEach(async () => {
  expect(await runs.cleanup()).toEqual([]);
}, 30_000);

/** What Rovenue's stack prints through Playwright's `webServer` (stdout: "pipe") during a run. */
const API_LOGS = [
  "[WebServer] [12:00:01.123] ERROR (api): webhook job failed",
  '[WebServer] {"level":"ERROR","msg":"store credential missing for app"}',
  "2026-12-19T12:00:02.000Z ERROR store credential lookup failed",
];

const playwrightJson = (tests: ReadonlyArray<{ title: string; status: string; error?: string }>) => ({
  config: { version: "1.63.0" },
  suites: [
    {
      title: "billing.spec.ts",
      file: "billing.spec.ts",
      specs: [],
      suites: [
        {
          title: "checkout",
          file: "billing.spec.ts",
          specs: tests.map((t) => ({
            title: t.title,
            file: "billing.spec.ts",
            ok: t.status !== "unexpected",
            tests: [
              {
                projectName: "chromium",
                status: t.status,
                annotations: [],
                results: [
                  {
                    status: t.status === "unexpected" ? "failed" : "passed",
                    duration: 1200,
                    ...(t.error === undefined ? {} : { error: { message: `\u001b[31m${t.error}\u001b[39m` } }),
                  },
                ],
              },
            ],
          })),
        },
      ],
    },
  ],
  stats: { duration: 4321, expected: 0, unexpected: 0, flaky: 0, skipped: 0 },
});

/**
 * A fake runner: prints `lines`, writes `files` (name → text; `$JSON` names Playwright's
 * `PLAYWRIGHT_JSON_OUTPUT_FILE`) into its output folder, and exits `code`.
 */
const suite = (lines: ReadonlyArray<string>, files: Record<string, string>, code: number): Promise<SuiteOutcome> => {
  const root = runs.root("project-report-");
  const worktree = join(root, "wt");
  mkdirSync(worktree, { recursive: true });
  const script = join(root, "suite.cjs");
  writeFileSync(
    script,
    `${runs.guard()}
const fs = require("node:fs"); const path = require("node:path");
const out = process.argv[process.argv.indexOf("--output") + 1];
fs.mkdirSync(out, { recursive: true });
for (const line of ${JSON.stringify(lines)}) console.log(line);
const files = ${JSON.stringify(files)};
for (const [name, text] of Object.entries(files)) {
  fs.writeFileSync(name === "$JSON" ? process.env.PLAYWRIGHT_JSON_OUTPUT_FILE : path.join(out, name), text);
}
process.exit(${code});`,
  );
  return runs.run(
    runSuite({
      cwd: worktree,
      command: `'${process.execPath}' '${script}'`,
      outputRel: "test-results",
      reportDir: join(root, "kept"),
      timeoutMs: 30_000,
      app: null,
      sandbox: null,
    }),
  );
};

test("Rovenue's shape: exit 0, a Playwright JSON report and the API's ERROR logs: passed, its tests listed", async () => {
  const doc = playwrightJson([
    { title: "pays with a card", status: "expected" },
    { title: "refunds", status: "flaky" },
  ]);
  const outcome = await suite([...API_LOGS, "  1 flaky", "  1 passed (4.3s)"], { $JSON: JSON.stringify(doc) }, 0);
  expect(outcome.kind).toBe("passed");
  if (outcome.kind !== "passed") return;
  expect(outcome.report.failed).toBe(0);
  expect(outcome.report.passed).toBe(2);
  expect(outcome.report.results?.map((r) => `${r.file} › ${r.title} ${r.status}`)).toEqual([
    "billing.spec.ts › checkout › pays with a card passed",
    "billing.spec.ts › checkout › refunds flaky",
  ]);
  // Main's baseline gets the same names as from e2e's report-1.
  expect(outcome.passedAll).toEqual(["billing.spec.ts › checkout › pays with a card", "billing.spec.ts › checkout › refunds"]);
});

test("a failing Playwright suite (exit 1, its JSON report): failed, with the test and its message", async () => {
  const doc = playwrightJson([
    { title: "pays with a card", status: "expected" },
    { title: "refunds", status: "unexpected", error: "expect(received).toBe(expected)" },
  ]);
  const outcome = await suite([...API_LOGS, "  1 failed", "  1 passed (4.3s)"], { "playwright-report.json": JSON.stringify(doc) }, 1);
  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  expect(outcome.report.failed).toBe(1);
  expect(outcome.report.failures).toEqual([{ name: "billing.spec.ts › checkout › refunds", message: "expect(received).toBe(expected)" }]);
  expect(outcome.passedAll).toEqual(["billing.spec.ts › checkout › pays with a card"]);
});

test("Rovenue's shape with no report the board reads (list + HTML reporters): exit 0 passed, not an error with an API log line", async () => {
  const outcome = await suite([...API_LOGS, "  ✓  1 [chromium] › billing.spec.ts:3:1 › pays (1.2s)", "  12 passed (1.1m)"], {}, 0);
  expect(outcome.kind).toBe("passed");
  if (outcome.kind !== "passed") return;
  expect(outcome.report.passed).toBe(12);
  expect(outcome.report.failed).toBe(0);
});

test("a run the board cannot judge shows the runner's own error, never the API's ERROR log", async () => {
  const outcome = await suite([...API_LOGS, "Error: Timed out waiting 240000ms from config.webServer."], {}, 1);
  expect(outcome.kind).toBe("error");
  if (outcome.kind !== "error") return;
  expect(outcome.message).toBe("e2e could not run the suite (exit 1): Error: Timed out waiting 240000ms from config.webServer.");
  expect(outcome.message).not.toMatch(/webhook|credential/);
});

test("AFT-613: a report.json the board cannot decode is an error, never a pass by exit 0 nor replaced by another report", async () => {
  const doc = playwrightJson([{ title: "pays with a card", status: "expected" }]);
  const drifted = JSON.stringify({ schemaVersion: "report-2", run: { what: "changed" } });
  const outcome = await suite(["  1 passed (1.0s)"], { "report.json": drifted, "playwright-report.json": JSON.stringify(doc) }, 0);
  expect(outcome.kind).toBe("error");
  if (outcome.kind !== "error") return;
  expect(outcome.message).toBe(REPORT_UNREADABLE_COPY);
  // A project's own reporter writing report.json (no e2e schema) is still read as its report.
  const own = await suite(["  1 passed (1.0s)"], { "report.json": JSON.stringify(doc) }, 0);
  expect(own.kind).toBe("passed");
});

test("JUnit XML in the output folder: judged from it", async () => {
  const xml = `<?xml version="1.0"?>
<testsuites tests="2" failures="1">
  <testsuite name="api" tests="2">
    <testcase name="creates a key" classname="keys.test.ts" time="0.5"/>
    <testcase name="rotates a key" classname="keys.test.ts" time="1.25"><failure message="expected 200 &amp; got 500">stack</failure></testcase>
  </testsuite>
</testsuites>`;
  const outcome = await suite(API_LOGS, { "junit.xml": xml }, 1);
  expect(outcome.kind).toBe("failed");
  if (outcome.kind !== "failed") return;
  expect(outcome.report.failures).toEqual([{ name: "keys.test.ts › rotates a key", message: "expected 200 & got 500" }]);
  expect(outcome.passedAll).toEqual(["keys.test.ts › creates a key"]);
});

test("runnerErrorLine keeps e2e's own code lines and skips app log records", () => {
  expect(runnerErrorLine([...API_LOGS, "ERROR board-e2e: the build failed"].join("\n"))).toBe("ERROR board-e2e: the build failed");
  expect(runnerErrorLine(["CONFIG_INVALID: no targets"].join("\n"))).toBe("CONFIG_INVALID: no targets");
  expect(runnerErrorLine(API_LOGS.join("\n"))).toBeNull();
});

test("fromJunitXml: a document with no test suites is not a report", () => {
  expect(fromJunitXml("<html></html>")).toBeNull();
});
