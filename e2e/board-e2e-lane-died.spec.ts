/**
 * AFT-624 (harness: "agents report something else in the environment is broken"): AFT-622's
 * pre-review run had a real test failure (phase-13-git-sync), but its Playwright lane died before
 * Playwright's end wrote the JSON report, so the board threw the run away as a harness error
 * ("e2e/run.mjs wrote no Playwright report (exit 1)") and the card never saw that failure.
 *
 * This spec reproduces that with a real Playwright run: a scratch project whose first test fails
 * (and writes its own record, as e2e/helpers/report.ts does) and whose second test kills the
 * Playwright runner with SIGKILL. It checks what the board then relies on:
 * - the killed run writes no JSON report, and spawnSync reports the signal (which e2e/run.mjs now
 *   keeps in lanes.json as `signal`);
 * - the board's report (`scripts/board-e2e/report.mjs`) names the failed test from its record, as
 *   a failure of that test that can be re-run by name, with a message saying the lane was killed
 *   by SIGKILL; not a harness error;
 * - with no failed record, the run is still a harness error, and its message names the signal.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";
import { repoRoot } from "./helpers/target";

type Result = { titlePath: string[]; file?: string; status: string; attempts: Array<{ error?: { message: string } }> };
type RunLanes = { lanes: Record<string, { status: string; exitCode: number | null; signal?: string }> };
type Report = {
  withoutLaneReports: (lanes: unknown[], checks: Result[], runExit: number | null, opts?: { records?: unknown[]; runLanes?: RunLanes | null }) => Result[] | null;
  toReportDocument: (lanes: unknown[], opts: { checks: Result[] }) => { doc: { run: { results: Result[]; summary: { failed: number } } } };
  failedTests: (doc: unknown) => Array<{ file: string; titlePath: string[] }>;
  noLaneReportCopy: (runExit: number | null, runLanes?: RunLanes | null) => string;
};

const loadReport = async (): Promise<Report> =>
  (await import(pathToFileURL(join(repoRoot, "scripts/board-e2e/report.mjs")).href)) as Report;

/** Playwright's own CLI, run with node (no shell shim between it and the signal). */
const playwrightCli = (): string =>
  join(dirname(createRequire(join(repoRoot, "package.json")).resolve("@playwright/test/package.json")), "cli.js");

/** Under the repo (git-ignored) so the scratch spec resolves @playwright/test from the repo's modules. */
const SCRATCH = join(repoRoot, "e2e", "test-results", "board-e2e-lane-died");

const SPEC = `import { appendFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

const RECORDS = process.env.LANE_DIED_RECORDS;

// As e2e/helpers/report.ts: every test writes its own record as it ends.
test.afterEach(async ({}, info) => {
  appendFileSync(RECORDS, JSON.stringify({ test: info.title, status: info.status, durationMs: info.duration, orderFile: "lane-died.spec.mjs", screenshots: [] }) + "\\n");
});

test("lane-died-real-failure", async () => {
  expect("removed", "the link's state").toBe("connecting");
});

test("lane-died-runner-killed", async () => {
  // The worker's parent is the Playwright runner: killed before its end writes the JSON report.
  process.kill(process.ppid, "SIGKILL");
  await new Promise((r) => setTimeout(r, 30_000));
});
`;

const CONFIG = `export default {
  testDir: ".",
  testMatch: "lane-died.spec.mjs",
  workers: 1,
  retries: 0,
  timeout: 60_000,
  outputDir: "./out",
  reporter: [["list"], ["json", { outputFile: process.env.LANE_DIED_JSON }]],
};
`;

test("board-e2e-a-lane-killed-before-its-report-still-reports-its-recorded-failure", async () => {
  test.setTimeout(180_000);
  const report = await loadReport();
  rmSync(SCRATCH, { recursive: true, force: true });
  mkdirSync(SCRATCH, { recursive: true });
  try {
    writeFileSync(join(SCRATCH, "lane-died.spec.mjs"), SPEC);
    writeFileSync(join(SCRATCH, "lane-died.config.mjs"), CONFIG);
    const json = join(SCRATCH, "functional.json");
    const records = join(SCRATCH, "lane-died-records.jsonl");

    const run = spawnSync(process.execPath, [playwrightCli(), "test", "-c", join(SCRATCH, "lane-died.config.mjs")], {
      cwd: SCRATCH,
      encoding: "utf8",
      timeout: 150_000,
      env: { ...process.env, LANE_DIED_JSON: json, LANE_DIED_RECORDS: records, CI: "1" },
    });
    const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;

    // The lane died by the signal before its end: no JSON report, only the tests' own records.
    expect(run.signal, output).toBe("SIGKILL");
    expect(run.status, output).toBeNull();
    expect(existsSync(json), "the killed run wrote no Playwright JSON report").toBe(false);
    const recorded = readFileSync(records, "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as { test: string; status: string; orderFile: string });
    // The killed test's worker still ends it as interrupted: not a failure of the card's.
    expect(recorded.find((r) => r.test === "lane-died-real-failure")?.status).toBe("failed");
    expect(recorded.filter((r) => r.status === "failed" || r.status === "timedOut").map((r) => r.test)).toEqual(["lane-died-real-failure"]);

    // What e2e/run.mjs writes to lanes.json for that lane (its exit, and now its signal).
    const runLanes: RunLanes = {
      lanes: {
        functional: { status: "failed", exitCode: run.status ?? 1, ...(run.signal ? { signal: run.signal } : {}) },
        device: { status: "skipped", exitCode: 0 },
      },
    };

    // The board: the recorded failure is reported as that test's, not a harness error.
    const checks = report.withoutLaneReports([], [], 1, { records: recorded, runLanes });
    expect(checks, "a recorded failure is not thrown away as a harness error").not.toBeNull();
    const { doc } = report.toReportDocument([], { checks: checks ?? [] });
    expect(doc.run.summary.failed).toBe(1);
    expect(doc.run.results.map((r) => [r.file, r.titlePath.join(" › "), r.status])).toEqual([
      ["lane-died.spec.mjs", "lane-died-real-failure", "failed"],
    ]);
    expect(report.failedTests(doc).map((t) => t.titlePath.join(" › "))).toEqual(["lane-died-real-failure"]);
    const message = doc.run.results[0]?.attempts[0]?.error?.message ?? "";
    expect(message).toContain("from the test's own record");
    expect(message).toContain("functional lane killed by SIGKILL");

    // No failed record: still a harness error, now saying how the lane ended.
    expect(report.withoutLaneReports([], [], 1, { records: [], runLanes })).toBeNull();
    expect(report.noLaneReportCopy(1, runLanes)).toBe(
      "e2e/run.mjs wrote no Playwright report (exit 1; functional lane killed by SIGKILL)",
    );
  } finally {
    rmSync(SCRATCH, { recursive: true, force: true });
  }
});
