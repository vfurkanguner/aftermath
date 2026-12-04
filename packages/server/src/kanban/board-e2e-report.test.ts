import { readFileSync } from "node:fs";
import { Option } from "effect";
import { expect, test } from "vite-plus/test";
import { decodeReport } from "./test-run.js";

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
