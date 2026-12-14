import type { TestFailure, TestReport, TestResultStatus } from "@aftermath/contracts";
import { NAME_SEPARATOR, splitTestName } from "./test-messages";

/*
 * The Tests tab's specs per file (UI v2 `CardDrawer`, tests): every test of the report under its
 * spec file, in the suite's order, a failing one with its error, a flaky one with its first
 * attempt's, a skipped one with its reason. Pure, so it is unit tested.
 */

/** One test row: its title, outcome and time, and what it says when it did not simply pass. */
export interface SpecRow {
  readonly title: string;
  readonly status: TestResultStatus;
  readonly durationMs?: number;
  /** A failure that fails at main's head too (listed, not this change's). */
  readonly preExisting: boolean;
  /** A failure's (or a flaky test's first attempt's) message and screenshot. */
  readonly failure?: TestFailure;
  /** Why a skipped test did not run. */
  readonly reason?: string;
}

export interface SpecFile {
  /** The spec file; empty when the suite did not say. */
  readonly file: string;
  readonly rows: ReadonlyArray<SpecRow>;
}

export interface SpecFiles {
  readonly files: ReadonlyArray<SpecFile>;
  /** Failures (and pre-existing ones) no row names: listed on their own so none is lost. */
  readonly unplaced: ReadonlyArray<{ readonly failure: TestFailure; readonly preExisting: boolean }>;
}

/** The server's cap on a test's name (packages/server test-run.ts `NAME_MAX`), clipped with `…`. */
const NAME_MAX = 500;

/**
 * The name a failure carries for a test (`file › title`), as the server writes it: the whole
 * join clipped to `NAME_MAX`, so a long name still finds its row.
 */
export const testKey = (file: string, title: string): string => {
  const name = [file, title].filter((p) => p !== "").join(NAME_SEPARATOR);
  return name.length <= NAME_MAX ? name : `${name.slice(0, NAME_MAX - 1)}…`;
};

/** First of a list by name, each used once (two tests may share a name). */
const takeBy = <T extends { readonly name: string }>(items: ReadonlyArray<T>) => {
  const left = new Map<string, T[]>();
  for (const item of items) left.set(item.name, [...(left.get(item.name) ?? []), item]);
  return {
    take: (name: string): T | undefined => left.get(name)?.shift(),
    rest: (): T[] => [...left.values()].flat(),
  };
};

/** Rows by file, in first-seen order. */
const grouped = (rows: ReadonlyArray<{ readonly file: string; readonly row: SpecRow }>): SpecFile[] => {
  const files = new Map<string, SpecRow[]>();
  for (const { file, row } of rows) files.set(file, [...(files.get(file) ?? []), row]);
  return [...files].map(([file, list]) => ({ file, rows: list }));
};

/**
 * The report's tests per spec file. A report with `results` lists every test; an older one only
 * the tests it named (failing, pre-existing, flaky, skipped), split from their `spec › test` names.
 */
export function specFiles(report: TestReport): SpecFiles {
  const failures = takeBy(report.failures);
  const preExisting = takeBy(report.preExisting ?? []);
  const flaky = takeBy(report.flaky ?? []);
  const skipped = takeBy(report.skipped ?? []);
  const rows: { file: string; row: SpecRow }[] = [];
  if (report.results !== undefined) {
    for (const r of report.results) {
      const key = testKey(r.file, r.title);
      const pre = r.preExisting === true;
      const failure =
        r.status === "failed" ? (pre ? preExisting : failures).take(key) : r.status === "flaky" ? flaky.take(key) : undefined;
      const reason = r.status === "skipped" ? skipped.take(key)?.reason : undefined;
      rows.push({
        file: r.file,
        row: {
          title: r.title,
          status: r.status,
          ...(r.durationMs !== undefined ? { durationMs: r.durationMs } : {}),
          preExisting: pre,
          ...(failure !== undefined ? { failure } : {}),
          ...(reason !== undefined ? { reason } : {}),
        },
      });
    }
    return {
      files: grouped(rows),
      unplaced: [
        ...failures.rest().map((failure) => ({ failure, preExisting: false })),
        ...preExisting.rest().map((failure) => ({ failure, preExisting: true })),
      ],
    };
  }
  const add = (name: string, row: Omit<SpecRow, "title">) => {
    const { spec, test } = splitTestName(name);
    rows.push({ file: spec ?? "", row: { title: test, ...row } });
  };
  for (const failure of failures.rest()) add(failure.name, { status: "failed", preExisting: false, failure });
  for (const failure of preExisting.rest()) add(failure.name, { status: "failed", preExisting: true, failure });
  for (const failure of flaky.rest()) add(failure.name, { status: "flaky", preExisting: false, failure });
  for (const skip of skipped.rest()) add(skip.name, { status: "skipped", preExisting: false, reason: skip.reason });
  return { files: grouped(rows), unplaced: [] };
}

/** The summary bar's parts: passed (flaky ones apart), flaky, failed, in that order. */
export interface BarPart {
  readonly status: "passed" | "flaky" | "failed";
  readonly count: number;
}

/** How many of the run's tests passed, out of how many ran (a skip did not run; a flaky test passed). */
export const passedOfTotal = (report: TestReport): { readonly passed: number; readonly total: number } => ({
  passed: report.passed,
  total: report.passed + report.failed,
});

export const barParts = (report: TestReport): ReadonlyArray<BarPart> => {
  const flaky = Math.min(report.passed, (report.flaky?.length ?? 0) + (report.flakyOmitted ?? 0));
  return (
    [
      { status: "passed", count: report.passed - flaky },
      { status: "flaky", count: flaky },
      { status: "failed", count: report.failed },
    ] as const
  ).filter((p) => p.count > 0);
};

/** Up to this many tests, the bar draws one segment per test; past it, one per outcome. */
export const BAR_SEGMENTS_MAX = 40;
