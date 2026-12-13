import type { TestReport } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { barParts, passedOfTotal, specFiles, testKey } from "./test-files";

const base: TestReport = { passed: 0, failed: 0, durationMs: 1_000, failures: [] };

describe("specFiles", () => {
  test("every test under its file, in the suite's order, a failure with its error", () => {
    const report: TestReport = {
      ...base,
      passed: 2,
      failed: 1,
      failures: [{ name: "a.spec.ts › drop › is refused", message: "TimeoutError" }],
      results: [
        { file: "a.spec.ts", title: "keeps the filter", status: "passed", durationMs: 12_400 },
        { file: "b.spec.ts", title: "chip shows", status: "passed" },
        { file: "a.spec.ts", title: "drop › is refused", status: "failed", durationMs: 30_000 },
      ],
    };
    const { files, unplaced } = specFiles(report);
    expect(files.map((f) => [f.file, f.rows.map((r) => r.title)])).toEqual([
      ["a.spec.ts", ["keeps the filter", "drop › is refused"]],
      ["b.spec.ts", ["chip shows"]],
    ]);
    expect(files[0]!.rows[1]!.failure?.message).toBe("TimeoutError");
    expect(files[0]!.rows[0]!.durationMs).toBe(12_400);
    expect(unplaced).toEqual([]);
  });

  test("pre-existing, flaky and skipped rows carry their own text", () => {
    const report: TestReport = {
      ...base,
      passed: 1,
      failures: [],
      preExisting: [{ name: "a.spec.ts › old", message: "fails on main" }],
      flaky: [{ name: "a.spec.ts › wobbly", message: "first try" }],
      skipped: [{ name: "a.spec.ts › later", reason: "no browser" }],
      results: [
        { file: "a.spec.ts", title: "old", status: "failed", preExisting: true },
        { file: "a.spec.ts", title: "wobbly", status: "flaky" },
        { file: "a.spec.ts", title: "later", status: "skipped" },
      ],
    };
    const rows = specFiles(report).files[0]!.rows;
    expect(rows[0]).toMatchObject({ preExisting: true, failure: { message: "fails on main" } });
    expect(rows[1]?.failure?.message).toBe("first try");
    expect(rows[2]?.reason).toBe("no browser");
  });

  test("a failure no row names (a clipped name) is still listed", () => {
    const report: TestReport = {
      ...base,
      failed: 1,
      failures: [{ name: "a.spec.ts › long…", message: "boom" }],
      results: [{ file: "a.spec.ts", title: "long name", status: "failed" }],
    };
    const { files, unplaced } = specFiles(report);
    expect(files[0]!.rows[0]!.failure).toBeUndefined();
    expect(unplaced).toEqual([{ failure: { name: "a.spec.ts › long…", message: "boom" }, preExisting: false }]);
  });

  test("an older report without results lists the tests it named, by spec", () => {
    const report: TestReport = {
      ...base,
      passed: 3,
      failed: 1,
      failures: [{ name: "a.spec.ts › breaks", message: "boom" }],
      skipped: [{ name: "not run: packaged", reason: "needs the packaged app" }],
    };
    const { files } = specFiles(report);
    expect(files.map((f) => [f.file, f.rows.map((r) => [r.title, r.status])])).toEqual([
      ["a.spec.ts", [["breaks", "failed"]]],
      ["", [["not run: packaged", "skipped"]]],
    ]);
  });
});

test("testKey joins file and title as the server names a failure", () => {
  expect(testKey("a.spec.ts", "d › t")).toBe("a.spec.ts › d › t");
  expect(testKey("", "lane error")).toBe("lane error");
});

test("passed of total counts flaky tests as passed and skips not at all", () => {
  const report: TestReport = { ...base, passed: 6, failed: 1, flaky: [{ name: "x", message: "m" }], skipped: [{ name: "s", reason: "r" }] };
  expect(passedOfTotal(report)).toEqual({ passed: 6, total: 7 });
  expect(barParts(report)).toEqual([
    { status: "passed", count: 5 },
    { status: "flaky", count: 1 },
    { status: "failed", count: 1 },
  ]);
  expect(barParts({ ...base, passed: 2 })).toEqual([{ status: "passed", count: 2 }]);
});

test("a name over the server's cap still finds its row: the key is the clipped join", () => {
  const title = "x".repeat(600);
  const key = testKey("a.spec.ts", title);
  expect(key).toHaveLength(500);
  expect(key.endsWith("…")).toBe(true);
  const report: TestReport = {
    ...base,
    failed: 1,
    failures: [{ name: key, message: "boom" }],
    results: [{ file: "a.spec.ts", title: title.slice(0, 499) + "…", status: "failed" }],
  };
  // The server clips the title alone too; the row's key clips the join again, to the failure's name.
  const { files, unplaced } = specFiles(report);
  expect(files[0]!.rows[0]!.failure?.message).toBe("boom");
  expect(unplaced).toEqual([]);
});
