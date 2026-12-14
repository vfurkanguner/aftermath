import { readFileSync } from "node:fs";
import { Option } from "effect";
import { expect, test } from "vite-plus/test";
import { decodeReport, reportResults, reportSkips } from "./test-run.js";

/*
 * Aftermath's own e2e adapter (`scripts/board-e2e.mjs`) turns Playwright's JSON report into the
 * board's `report.json`. Its translation of a Playwright fixture is pinned by
 * `scripts/board-e2e/fixtures/report.expected.json` (`node --test scripts/board-e2e/`); this checks
 * that the suite runner reads that very document.
 */

const GOLDEN = new URL("../../../../scripts/board-e2e/fixtures/report.expected.json", import.meta.url);

test("the board adapter's report decodes as a ReportDocument", () => {
  const decoded = decodeReport(readFileSync(GOLDEN, "utf8"));
  expect(Option.isSome(decoded)).toBe(true);
  const doc = Option.getOrThrow(decoded);
  expect(doc.run.summary).toEqual({ selected: 5, passed: 1, failed: 3, flaky: 1 });
  expect(doc.run.results.filter((r) => r.status === "failed" || r.status === "timed-out")).toHaveLength(3);
  expect(doc.run.results.find((r) => r.attempts?.[0]?.artifacts !== undefined)?.attempts?.[0]?.artifacts).toEqual([
    { kind: "screenshot", path: "0.png" },
  ]);
});

test("a negative count makes it unreadable (the runner's own guard still applies)", () => {
  const doc = JSON.parse(readFileSync(GOLDEN, "utf8")) as { run: { summary: { failed: number } } };
  doc.run.summary.failed = -1;
  expect(Option.isNone(decodeReport(JSON.stringify(doc)))).toBe(true);
});

test("skipped tests are listed with their reason, never as passes", () => {
  const doc = Option.getOrThrow(
    decodeReport(
      JSON.stringify({
        schemaVersion: "report-1",
        run: {
          durationMs: 10,
          summary: { selected: 4, passed: 1, failed: 0 },
          results: [
            { titlePath: ["passes"], file: "a.e2e.ts", status: "passed" },
            { titlePath: ["needs a browser"], file: "a.e2e.ts", status: "skipped", annotations: [{ type: "skip", description: "no browser in the sandbox" }] },
            { titlePath: ["later"], status: "skipped", attempts: [{ error: { message: "test.skip()" } }] },
            { titlePath: ["bare"], status: "skipped" },
            { titlePath: ["not selected"], status: "skipped", selected: false },
          ],
        },
      }),
    ),
  );
  expect(reportSkips(doc)).toEqual({
    skipped: [
      { name: "a.e2e.ts › needs a browser", reason: "no browser in the sandbox" },
      { name: "later", reason: "test.skip()" },
      { name: "bare", reason: "skipped (no reason given)" },
    ],
    omitted: 0,
  });
});

test("the Tests tab lists every selected test of the adapter's report, per file, with its time", () => {
  const doc = Option.getOrThrow(decodeReport(readFileSync(GOLDEN, "utf8")));
  const F = "phase-13-agent-tools.spec.ts";
  expect(reportResults(doc)).toEqual({
    results: [
      { file: "", title: "device lane error", status: "failed" },
      { file: F, title: "start toast shows the verb over the title", status: "passed", durationMs: 2100 },
      { file: F, title: "start toast undo drains", status: "failed", durationMs: 4200 },
      { file: F, title: "board e2e › times out", status: "failed", durationMs: 30000 },
      { file: F, title: "board e2e › skipped on this host", status: "skipped" },
      { file: F, title: "board e2e › flaky once", status: "flaky", durationMs: 100 },
    ],
    omitted: 0,
  });
});

test("a pre-existing failure is marked, a bad time is dropped, an unknown status is not listed", () => {
  const doc = Option.getOrThrow(
    decodeReport(
      JSON.stringify({
        schemaVersion: "report-1",
        run: {
          results: [
            { titlePath: ["old"], file: "a.e2e.ts", status: "failed", preExistingOnMain: true, durationMs: 12.6 },
            { titlePath: ["odd"], file: "a.e2e.ts", status: "passed", durationMs: -3 },
            { titlePath: ["what"], file: "a.e2e.ts", status: "interrupted" },
          ],
          summary: { selected: 2, passed: 1, failed: 1 },
        },
      }),
    ),
  );
  expect(reportResults(doc).results).toEqual([
    { file: "a.e2e.ts", title: "old", status: "failed", durationMs: 13, preExisting: true },
    { file: "a.e2e.ts", title: "odd", status: "passed" },
  ]);
});
