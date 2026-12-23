import type { TestFailure, TestReport } from "@aftermath/contracts";
import type { SuiteOutcome } from "./test-run.js";

/*
 * Harness 2026-12-13 (card "compare test failures with main's baseline and re-run only the failed
 * tests"). Board metrics 12-11 → 12-13: 293 test runs for 64 merges, and the stall `main-catch-up`
 * ×18. A card whose suite failed while main had moved was tested again from scratch, once per main
 * commit, even when its failure was its own (a test that passes on main) or main's (a test that
 * fails on main too). The machine picker card ran its suite 5 times with the same 2 failures.
 *
 * Main's baseline: the latest result of each test on main, with the sha it ran at
 * (db/main-test-results.ts; from the nightly's whole suite and the adapter's main check). A card's
 * failure is then:
 * - `red-on-main`: the test's latest result on main failed, at the card's merge base with main or a
 *   later main (review 2026-12-13: a failure on an older main may have been fixed since, and the
 *   card may have brought it back). Not the card's: listed in the report ("pre-existing on main",
 *   with main's sha), never counted, never blocking the merge.
 * - `own`: it passed on main at a commit the card's branch already has. The card's own: a fix round
 *   at once, never an "old main" retest.
 * - `unknown`: no result on main, it passed only on a main the branch lacks (main may have fixed
 *   it since), or it failed only on a main older than the card's merge base. Main moved: catch up and re-run only the failed tests (plus the specs main's new
 *   commits affect); else a fix round as before.
 */

export const BASELINE_SOURCES = ["nightly", "main-check", "merge-check"] as const;
export type BaselineSource = (typeof BASELINE_SOURCES)[number];

/** One test's latest result on main. */
export interface MainTestResult {
  readonly name: string;
  readonly failed: boolean;
  /** Main's commit it ran at. */
  readonly sha: string;
  readonly source: BaselineSource;
  /** When (ISO). */
  readonly at: string;
  /** Harness 2026-12-23: a failure's first line, when the run said why. */
  readonly message?: string;
}

export type FailureVerdict =
  | { readonly kind: "red-on-main"; readonly name: string; readonly mainSha: string }
  | { readonly kind: "own"; readonly name: string; readonly mainSha: string }
  | { readonly kind: "unknown"; readonly name: string };

/** Where a main commit stands against the card's branch (git, read by the engine). */
export interface BranchVsMain {
  /** The branch contains that main commit (its merge base is it or a later one). */
  readonly holds: (sha: string) => boolean;
  /** That main commit is the branch's merge base with main, or a later main (it descends from it). */
  readonly atOrAfterBase: (sha: string) => boolean;
}

/** Nothing known about the branch: every failure unknown, unless main passed it at a held commit (never). */
export const NO_BRANCH_INFO: BranchVsMain = { holds: () => false, atOrAfterBase: () => false };

/**
 * A failure message reduced to what stays the same between runs: its first line, lowercased, with
 * numbers, hex ids, quoted strings and paths taken out (timeouts, pids, ports and temp paths vary).
 */
export const failureSignature = (message: string): string =>
  (message.split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "")
    .toLowerCase()
    .replace(/(["'`]).*?\1/g, "<s>")
    .replace(/(?:\/[\w.@-]+)+/g, "<path>")
    .replace(/\b0x[0-9a-f]+\b|\b[0-9a-f]{7,}\b/g, "<id>")
    .replace(/\d+(?:\.\d+)?/g, "<n>")
    .replace(/\s+/g, " ")
    .slice(0, 160);

/** Both messages known and their signatures differ: the card fails the test another way than main. */
const failsDifferently = (onMain: MainTestResult, cardMessage: string | undefined): boolean =>
  onMain.message !== undefined && cardMessage !== undefined && failureSignature(onMain.message) !== failureSignature(cardMessage);

/**
 * One failure against main's baseline.
 *
 * Harness 2026-12-23 (never judge against a stale main): a failure is main's (`red-on-main`, not
 * counted) only when main failed it at a commit the card's branch holds: its merge base (`atBase`,
 * from the history: how the test fared at exactly the main the card is built on) or the latest
 * result when the branch holds that commit. A failure recorded only on a newer main the branch
 * lacks is `unknown`: the card catches up with main and re-runs it there, so it is judged on the
 * same code main failed on. And it is main's only when it fails the same way: a card that breaks a
 * test already red on main in another way (another message) gets no pass for it.
 */
export const failureVerdict = (
  name: string,
  onMain: MainTestResult | undefined,
  branch: BranchVsMain,
  at: { readonly atBase?: MainTestResult | undefined; readonly cardMessage?: string | undefined } = {},
): FailureVerdict => {
  const base = at.atBase;
  if (base !== undefined && branch.holds(base.sha)) {
    if (!base.failed) return { kind: "own", name, mainSha: base.sha };
    return failsDifferently(base, at.cardMessage) ? { kind: "unknown", name } : { kind: "red-on-main", name, mainSha: base.sha };
  }
  if (onMain === undefined) return { kind: "unknown", name };
  if (onMain.failed) {
    const held = branch.holds(onMain.sha) && branch.atOrAfterBase(onMain.sha);
    return held && !failsDifferently(onMain, at.cardMessage) ? { kind: "red-on-main", name, mainSha: onMain.sha } : { kind: "unknown", name };
  }
  return branch.holds(onMain.sha) ? { kind: "own", name, mainSha: onMain.sha } : { kind: "unknown", name };
};

/** What a failed suite does, once its failures were compared with main. */
export type BaselineStep =
  /** Every failure is red on main: the card passes (they are listed, not counted). */
  | { readonly kind: "pass" }
  /** At least one failure passes on main: the card's own, a fix round now (no catch-up). */
  | { readonly kind: "fix" }
  /** Main moved and nothing says the failures are the card's: merge main, re-run only the failed tests. */
  | { readonly kind: "catch-up"; readonly rerun: ReadonlyArray<string> }
  /** As before the baseline: a fix round. */
  | { readonly kind: "fail" };

/**
 * The decision table. `omitted`: failures the report only counted (unnamed, so unknown).
 * `catchUp`: whether the old catch-up rule would retest (`testCatchUpStep`: the pipeline on, main
 * moved, not yet tried for that main commit).
 */
export const baselineStep = (p: {
  readonly verdicts: ReadonlyArray<FailureVerdict>;
  readonly omitted: number;
  readonly catchUp: boolean;
}): BaselineStep => {
  const blocking = p.verdicts.filter((v) => v.kind !== "red-on-main");
  if (blocking.length === 0 && p.omitted === 0 && p.verdicts.length > 0) return { kind: "pass" };
  if (blocking.some((v) => v.kind === "own")) return { kind: "fix" };
  if (p.catchUp) return { kind: "catch-up", rerun: blocking.map((v) => v.name) };
  return { kind: "fail" };
};

const short = (sha: string) => sha.slice(0, 7);

/** Card activity of a failure red on main (exact copy). */
export const redOnMainLine = (name: string, mainSha: string): string =>
  `Red on main: “${name}” also fails on main at ${short(mainSha)} → not blocking, listed in the test report`;

/** Card activity of the card's own failure (exact copy). */
export const ownFailureLine = (name: string, mainSha: string): string =>
  `Own failure: “${name}” passes on main at ${short(mainSha)} → back to the agent as a fix round`;

/** Card activity of a catch-up that re-runs only the failed tests (exact copy). */
export const rerunFailedLine = (count: number, main: string): string =>
  `Re-running only the ${count} failed ${count === 1 ? "test" : "tests"} and the specs ${main}'s new commits affect`;

/** At most this many per-test lines a run writes (the rest are in the report). */
export const BASELINE_LINES_MAX = 10;

/** The report's message of a failure red on main (it names main's sha). */
export const redOnMainMessage = (mainSha: string, message: string): string => `Also fails on main at ${short(mainSha)}. ${message}`;
/** The report's message of the card's own failure (it names main's sha). */
export const ownFailureMessage = (mainSha: string, message: string): string => `Passes on main at ${short(mainSha)}. ${message}`;

/**
 * The report with the baseline applied: failures red on main move to `preExisting` (not counted),
 * own ones say main's sha. Every failure red on main (none omitted): the report has no failure left.
 */
export const reportWithBaseline = (report: TestReport, verdicts: ReadonlyArray<FailureVerdict>): TestReport => {
  const byName = new Map(verdicts.map((v) => [v.name, v]));
  const failures: Array<TestFailure> = [];
  const red: Array<TestFailure> = [];
  for (const f of report.failures) {
    const v = byName.get(f.name);
    if (v?.kind === "red-on-main") red.push({ name: f.name, message: redOnMainMessage(v.mainSha, f.message) });
    else if (v?.kind === "own") failures.push({ ...f, message: ownFailureMessage(v.mainSha, f.message) });
    else failures.push(f);
  }
  if (red.length === 0 && failures.every((f, i) => f === report.failures[i])) return report;
  return {
    ...report,
    failed: Math.max(0, report.failed - red.length),
    failures,
    ...(red.length > 0 ? { preExisting: [...(report.preExisting ?? []), ...red] } : {}),
  };
};

/**
 * What the Test stage does with a failed suite (the engine's `testEndWrite`): the old-main retest
 * (no round), re-running only the failed tests when it can name them, or a fix round. `catchUp`:
 * `testCatchUpStep`'s answer. `lines`: the card activity it adds (after the catch-up line, for a
 * retest).
 */
export type FailedSuiteStep =
  | { readonly kind: "retest"; readonly rerun: RerunSpec | null; readonly lines: ReadonlyArray<string> }
  | { readonly kind: "fix"; readonly lines: ReadonlyArray<string> };

export const failedSuiteStep = (p: {
  readonly verdicts: ReadonlyArray<FailureVerdict>;
  readonly omitted: number;
  readonly catchUp: boolean;
  readonly main: string;
  /** The branch's merge base with main when the tests failed (null: unknown). */
  readonly mergeBase: string | null;
}): FailedSuiteStep => {
  const step = baselineStep(p);
  if (step.kind === "catch-up") {
    // A clipped name (`…`) would select nothing: then the whole selection runs again.
    const narrow =
      step.rerun.length > 0 && step.rerun.length <= RERUN_TESTS_MAX && p.omitted === 0 && step.rerun.every((t) => !t.endsWith("…"));
    return narrow
      ? { kind: "retest", rerun: { tests: step.rerun, sinceSha: p.mergeBase }, lines: [rerunFailedLine(step.rerun.length, p.main)] }
      : { kind: "retest", rerun: null, lines: [] };
  }
  const lines: Array<string> = [];
  for (const v of p.verdicts) if (v.kind === "own" && lines.length < BASELINE_LINES_MAX) lines.push(ownFailureLine(v.name, v.mainSha));
  return { kind: "fix", lines };
};

/**
 * A failed suite with the baseline applied: every failure red on main (none only counted) is a
 * pass (`baselineStep` → `pass`); else still failed, its report as `reportWithBaseline`.
 */
export const outcomeWithBaseline = (outcome: SuiteOutcome, verdicts: ReadonlyArray<FailureVerdict>): SuiteOutcome => {
  if (outcome.kind !== "failed") return outcome;
  const report = reportWithBaseline(outcome.report, verdicts);
  if (report === outcome.report) return outcome;
  const step = baselineStep({ verdicts, omitted: outcome.report.failuresOmitted ?? 0, catchUp: false });
  return step.kind === "pass" && report.failures.length === 0
    ? { ...outcome, kind: "passed", report: { ...report, failed: 0 } }
    : { ...outcome, report };
};

/**
 * Harness 2026-12-14 (step 3): a run's failures that are main's, each with main's sha: those the
 * baseline found red on main, and those the adapter's main check marked pre-existing (a run whose
 * every failure was main's passed: they are only in `preExisting`).
 */
export const redOnMainFailures = (
  outcome: Extract<SuiteOutcome, { readonly kind: "passed" | "failed" }>,
  verdicts: ReadonlyArray<FailureVerdict>,
): ReadonlyArray<{ readonly failure: TestFailure; readonly mainSha: string }> => {
  const out = new Map<string, { readonly failure: TestFailure; readonly mainSha: string }>();
  for (const v of verdicts) {
    if (v.kind !== "red-on-main") continue;
    const failure = outcome.report.failures.find((f) => f.name === v.name);
    if (failure !== undefined) out.set(v.name, { failure, mainSha: v.mainSha });
  }
  const checked = outcome.mainCheck;
  if (checked !== undefined) {
    const failedOnMain = new Set(checked.failed);
    for (const f of outcome.report.preExisting ?? []) {
      if (failedOnMain.has(f.name) && !out.has(f.name)) out.set(f.name, { failure: f, mainSha: checked.sha });
    }
  }
  return [...out.values()];
};

/** The adapter's re-run instruction (`E2E_RERUN_ENV`): the failed tests, and the merge base they failed on. */
export const E2E_RERUN_ENV = "E2E_RERUN";
export interface RerunSpec {
  readonly tests: ReadonlyArray<string>;
  /** The card branch's merge base with main when they failed (null: unknown). */
  readonly sinceSha: string | null;
}
/** At most this many tests a re-run names (more: the whole selection runs again). */
export const RERUN_TESTS_MAX = 50;
