import { sandboxSkipsCopy } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { reportCounts, skippedCount } from "./test-counts";

/** Skipped tests are visible: never counted as passes, always said. */

const report = { passed: 3, failed: 1, durationMs: 4_000, failures: [] };

test("a report with no skip says nothing about skips", () => {
  expect(skippedCount(report)).toBe(0);
  expect(reportCounts(report)).toBe("3 passed · 1 failed · 4.0 s");
});

test("skipped tests show in the counts, listed and omitted ones together, apart from the passes", () => {
  const skipped = { ...report, skipped: [{ name: "a", reason: "needs network" }], skippedOmitted: 2 };
  expect(skippedCount(skipped)).toBe(3);
  expect(reportCounts(skipped)).toBe("3 passed · 1 failed · 3 skipped · 4.0 s");
});

test("the card's sandbox line", () => {
  expect(sandboxSkipsCopy(1)).toBe("1 test skipped in the sandbox");
  expect(sandboxSkipsCopy(4)).toBe("4 tests skipped in the sandbox");
});
