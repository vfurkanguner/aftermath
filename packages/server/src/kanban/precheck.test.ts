import {
  type CardRunKind,
  PRECHECK_BUG_RUNS_PER_ROUND,
  PRECHECK_ERRORED_RUNS_PER_ROUND,
  PRECHECK_RUNS_PER_ROUND,
  type TestReport,
} from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { deriveCardMetrics, type MetricsInput } from "./metrics.js";
import {
  PRECHECK_BUSY,
  PRECHECK_FAILURES_SHOWN,
  PRECHECK_GATES_UNREAD,
  PRECHECK_MIN_RUN_MS,
  PRECHECK_NOT_A_CARD_RUN,
  PRECHECK_SANDBOXED,
  PRECHECK_STOPPED,
  PRECHECK_TURN_MARGIN_MS,
  precheckActivityLine,
  precheckRunLabelOf,
  precheckWaitingLine,
  precheckCapCopy,
  precheckCapOf,
  precheckDeadlineMs,
  precheckErroredCapCopy,
  precheckNoTimeCopy,
  precheckTimedOutCopy,
  precheckTimedOutResult,
  precheckGateCopy,
  precheckGateRefusal,
  precheckRefusal,
  precheckResultOf,
  precheckRowOf,
  precheckRunsLeft,
  precheckTurnLeftMs,
} from "./precheck.js";

/*
 * Pre-review e2e runs (`board_run_e2e`, 2026-12-11): who may ask, the per-round cap, the gates,
 * the result the agent reads, and their place in the card's test time.
 */

const running = (kind: CardRunKind) => ({ kind, phase: "running" });
const ok = { busy: false, used: 0, unsandboxed: true } as const;

describe("precheckRefusal", () => {
  test("an implement or fix turn of a running card run may ask", () => {
    for (const kind of ["first", "continue", "resume", "reply", "fix"] as const) {
      expect(precheckRefusal({ run: running(kind), ...ok })).toBeNull();
    }
  });

  test("a chat, a review, the Test stage's own turn, an e2e set-up, or a run not running is refused", () => {
    expect(precheckRefusal({ run: null, ...ok })).toBe(PRECHECK_NOT_A_CARD_RUN);
    for (const kind of ["review", "test", "setup"] as const) {
      expect(precheckRefusal({ run: running(kind), ...ok })).toBe(PRECHECK_NOT_A_CARD_RUN);
    }
    expect(precheckRefusal({ run: { kind: "first", phase: "suite" }, ...ok })).toBe(PRECHECK_NOT_A_CARD_RUN);
  });

  test("one at a time per card", () => {
    expect(precheckRefusal({ run: running("first"), ...ok, busy: true })).toBe(PRECHECK_BUSY);
  });

  test("capped per round: the default cap, and a given one", () => {
    expect(PRECHECK_RUNS_PER_ROUND).toBe(2);
    expect(precheckRefusal({ run: running("fix"), ...ok, used: PRECHECK_RUNS_PER_ROUND - 1 })).toBeNull();
    expect(precheckRefusal({ run: running("fix"), ...ok, used: PRECHECK_RUNS_PER_ROUND })).toBe(precheckCapCopy(PRECHECK_RUNS_PER_ROUND));
    expect(precheckRefusal({ run: running("fix"), ...ok, used: 1, cap: 1 })).toBe(precheckCapCopy(1));
    expect(precheckCapCopy(1)).toContain("1 time,");
    expect(precheckCapCopy(2)).toContain("2 times,");
  });

  test("only with the project's suite outside the sandbox (the owner's setting); the cap is said first", () => {
    expect(precheckRefusal({ run: running("first"), ...ok, unsandboxed: false })).toBe(PRECHECK_SANDBOXED);
    expect(precheckRefusal({ run: running("first"), ...ok, unsandboxed: false, used: 2 })).toBe(precheckCapCopy(2));
  });
});

describe("harness 2026-12-14: the turn's deadline and a bug card's cap", () => {
  test("a bug card's round gets one more run than the others", () => {
    expect(precheckCapOf("bug")).toBe(PRECHECK_BUG_RUNS_PER_ROUND);
    expect(PRECHECK_BUG_RUNS_PER_ROUND).toBe(PRECHECK_RUNS_PER_ROUND + 1);
    for (const t of ["feature", "chore", null] as const) expect(precheckCapOf(t)).toBe(PRECHECK_RUNS_PER_ROUND);
    expect(precheckRefusal({ run: running("fix"), ...ok, used: 2, cap: precheckCapOf("bug") })).toBeNull();
    expect(precheckRefusal({ run: running("fix"), ...ok, used: 3, cap: precheckCapOf("bug") })).toBe(precheckCapCopy(3));
  });

  test("the deadline is the turn's time left less the margin; no limit, no deadline", () => {
    expect(precheckDeadlineMs(null)).toBeNull();
    expect(precheckDeadlineMs(60 * 60_000)).toBe(60 * 60_000 - PRECHECK_TURN_MARGIN_MS);
    expect(precheckDeadlineMs(60_000)).toBe(0);
    expect(precheckDeadlineMs(1_000, 200)).toBe(800);
  });

  test("too little time left is refused up front (after the cap), with how much is left", () => {
    expect(precheckRefusal({ run: running("first"), ...ok, deadlineMs: PRECHECK_MIN_RUN_MS })).toBeNull();
    expect(precheckRefusal({ run: running("first"), ...ok, deadlineMs: null })).toBeNull();
    expect(precheckRefusal({ run: running("first"), ...ok, deadlineMs: PRECHECK_MIN_RUN_MS - 1 })).toBe(
      precheckNoTimeCopy(PRECHECK_MIN_RUN_MS - 1),
    );
    expect(precheckNoTimeCopy(7 * 60_000)).toContain("7 min before it must end; a run needs at least 10");
    expect(precheckRefusal({ run: running("first"), ...ok, used: 2, deadlineMs: 0 })).toBe(precheckCapCopy(2));
    expect(precheckRefusal({ run: running("first"), ...ok, deadlineMs: 100, minRunMs: 50 })).toBeNull();
  });

  test("a run stopped at its deadline says so, and that it did not use up a run", () => {
    const r = precheckTimedOutResult(25 * 60_000, 2);
    expect(r).toMatchObject({ result: "timed-out", runsLeftThisRound: 2 });
    expect(r.summary).toBe(precheckTimedOutCopy(25 * 60_000));
    expect(r.summary).toContain("within the 25 min");
    expect(r.summary).toContain("does not count");
  });
});

describe("follow-ups 2026-12-14: errored runs have their own cap; the turn's time left never silently vanishes", () => {
  test("errored runs are not in the round's cap, but a round gets at most PRECHECK_ERRORED_RUNS_PER_ROUND of them", () => {
    expect(PRECHECK_ERRORED_RUNS_PER_ROUND).toBe(3);
    expect(precheckRefusal({ run: running("first"), ...ok, errored: 2 })).toBeNull();
    expect(precheckRefusal({ run: running("first"), ...ok, errored: 3 })).toBe(precheckErroredCapCopy(3));
    expect(precheckRefusal({ run: running("first"), ...ok, errored: 1, erroredCap: 1 })).toBe(precheckErroredCapCopy(1));
    // The round's own cap is said first.
    expect(precheckRefusal({ run: running("first"), ...ok, used: 2, errored: 3 })).toBe(precheckCapCopy(PRECHECK_RUNS_PER_ROUND));
    expect(precheckErroredCapCopy(3)).toContain("errored 3 times");
    expect(precheckErroredCapCopy(3)).toContain("board_report_problem");
  });

  test("the runs left: the round's cap less the counted runs, none once the errored ones reached theirs", () => {
    expect(precheckRunsLeft({ used: 0, errored: 0, cap: 2 })).toBe(2);
    expect(precheckRunsLeft({ used: 1, errored: 2, cap: 2 })).toBe(1);
    expect(precheckRunsLeft({ used: 0, errored: 3, cap: 2 })).toBe(0);
    expect(precheckRunsLeft({ used: 3, errored: 0, cap: 2 })).toBe(0);
    expect(precheckRunsLeft({ used: 0, errored: 1, cap: 3, erroredCap: 1 })).toBe(0);
  });

  test("the turn's time left: counted from its start; the whole limit when the turn lookup misses; null only with no limit", () => {
    const turn = { turnId: "t1", startedAtMs: 1_000 };
    expect(precheckTurnLeftMs({ limitMs: 60_000, turn, turnId: "t1", nowMs: 21_000 })).toBe(40_000);
    // The chat has no activity for the thread, or another turn's: never null (it used to be, and
    // the run then waited for a busy slot until the watchdog cut the turn).
    expect(precheckTurnLeftMs({ limitMs: 60_000, turn: null, turnId: "t1", nowMs: 21_000 })).toBe(60_000);
    expect(precheckTurnLeftMs({ limitMs: 60_000, turn: { ...turn, turnId: "t0" }, turnId: "t1", nowMs: 21_000 })).toBe(60_000);
    // No limit for the kind (an owner's reply) or the watchdog off: no deadline.
    expect(precheckTurnLeftMs({ limitMs: null, turn, turnId: "t1", nowMs: 21_000 })).toBeNull();
  });
});

describe("precheckGateRefusal", () => {
  test("a clean change runs; a secret, a rule file or generated output does not; an unread gate fails closed", () => {
    expect(precheckGateRefusal({ kind: "clean" })).toBeNull();
    expect(precheckGateRefusal({ kind: "rule-file", message: "CLAUDE.md changed." })).toBe(precheckGateCopy("CLAUDE.md changed."));
    expect(
      precheckGateRefusal({
        kind: "harness",
        message: "generated",
        failure: { origin: "harness", where: "secret gate", reason: "gate-on-generated-output", detail: "generated", retried: false },
      }),
    ).toBe(precheckGateCopy("generated"));
    expect(precheckGateRefusal({ unread: "no worktree" })).toBe(PRECHECK_GATES_UNREAD);
  });
});

const report = (over: Partial<TestReport> = {}): TestReport => ({
  passed: 3,
  failed: 0,
  durationMs: 1_000,
  failures: [],
  slot: "test",
  runMs: 90_000,
  reportPath: "/wt/.aftermath/e2e-precheck/report.html",
  ...over,
});

describe("precheckResultOf", () => {
  test("a pass: counts, scope, the report's place, the runs left, and that the Test stage still runs", () => {
    const r = precheckResultOf({ kind: "passed", report: report() }, 1);
    expect(r).toMatchObject({
      result: "passed",
      summary: "Passed: 3 tests (affected tests).",
      passed: 3,
      failed: 0,
      scope: "affected tests",
      reportPath: "/wt/.aftermath/e2e-precheck/report.html",
      runsLeftThisRound: 1,
    });
    expect(r.note).toContain("Test stage still runs");
    expect(r.failures).toBeUndefined();
  });

  test("a failure lists the failing tests with their messages (at most 20, the rest counted), flaky and main's own apart", () => {
    const failures = Array.from({ length: 25 }, (_, i) => ({ name: `e2e/a.spec.ts › t${i}`, message: `boom ${i}` }));
    const r = precheckResultOf(
      {
        kind: "failed",
        report: report({
          passed: 1,
          failed: 25,
          slot: "whole-suite",
          failures,
          flaky: [{ name: "e2e/b.spec.ts › f", message: "x" }],
          preExisting: [{ name: "e2e/c.spec.ts › p", message: "y" }],
        }),
      },
      0,
    );
    expect(r.result).toBe("failed");
    expect(r.summary).toBe("Failed: 25 of 26 tests (whole suite).");
    expect(r.failures).toHaveLength(PRECHECK_FAILURES_SHOWN);
    expect(r.failures?.[0]).toEqual({ name: "e2e/a.spec.ts › t0", message: "boom 0" });
    expect(r.failuresNotShown).toBe(5);
    expect(r.flaky).toEqual(["e2e/b.spec.ts › f"]);
    expect(r.preExistingOnMain).toEqual(["e2e/c.spec.ts › p"]);
    expect(r.runsLeftThisRound).toBe(0);
  });

  test("an incomplete run says why; an error gives the harness's reason; a stopped run says every process was closed", () => {
    expect(precheckResultOf({ kind: "incomplete", report: report(), message: "Incomplete: time budget." }, 1).summary).toBe(
      "Incomplete: time budget.",
    );
    const err = precheckResultOf({ kind: "error", message: "The e2e command was not found." }, 1);
    expect(err).toMatchObject({ result: "error", summary: "The e2e run could not judge the change: The e2e command was not found." });
    expect(precheckResultOf({ kind: "error", message: "m", harness: "a dependency is missing" }, 1).summary).toContain(
      "a dependency is missing",
    );
    expect(precheckResultOf(null, -1)).toMatchObject({ result: "stopped", summary: PRECHECK_STOPPED, runsLeftThisRound: 0 });
  });

  test("the activity line names the agent and the summary", () => {
    expect(precheckActivityLine("Claude", precheckResultOf({ kind: "passed", report: report({ passed: 1 }) }, 1))).toBe(
      "Ran its affected e2e tests before review (asked by Claude): Passed: 1 test (affected tests).",
    );
  });

  test("AFT-595: every run says what it was (control without the fix, the card's run, a rerun)", () => {
    const passed = precheckResultOf({ kind: "passed", report: report({ passed: 1 }) }, 1);
    expect(precheckActivityLine("Claude", passed, "without-fix")).toBe(
      "Control run without the fix: ran its affected e2e tests before review (asked by Claude): Passed: 1 test (affected tests).",
    );
    expect(precheckActivityLine("Claude", passed, "with-fix")).toMatch(/^Card's run: ran /);
    expect(precheckActivityLine("Claude", passed, "rerun")).toMatch(/^Rerun: ran /);
    expect(precheckActivityLine("Claude", passed, "unsaid")).toMatch(/^Run not labelled \(with or without the fix not said\): ran /);
    expect(precheckWaitingLine("Claude", "why", 60_000, "without-fix")).toMatch(/^Control run without the fix: board_run_e2e /);
    // The agent's word wins; unsaid: first the card's run, then reruns; a bug card's says it is unlabelled.
    expect(precheckRunLabelOf("without-fix", { used: 0, bug: true })).toBe("without-fix");
    expect(precheckRunLabelOf(" Rerun ", { used: 0, bug: false })).toBe("rerun");
    expect(precheckRunLabelOf(undefined, { used: 0, bug: false })).toBe("with-fix");
    expect(precheckRunLabelOf(undefined, { used: 1, bug: false })).toBe("rerun");
    expect(precheckRunLabelOf("nonsense", { used: 0, bug: true })).toBe("unsaid");
  });
});

describe("precheckRowOf", () => {
  test("the stored end: outcome, slot, own time and failures", () => {
    expect(precheckRowOf({ kind: "failed", report: report({ failed: 2 }) })).toEqual({ outcome: "failed", slot: "test", runMs: 90_000, failed: 2 });
    expect(precheckRowOf({ kind: "error", message: "x" })).toEqual({ outcome: "error", slot: null, runMs: null, failed: null });
    expect(precheckRowOf(null)).toEqual({ outcome: "stopped", slot: null, runMs: null, failed: null });
  });
});

describe("metrics", () => {
  const input = (prechecks: MetricsInput["prechecks"]): MetricsInput => ({
    card: { id: "c", title: "t", column: "in_progress", createdAt: "2026-12-11T10:00:00.000Z", mergeState: null },
    transitions: [],
    runs: [],
    ownerLines: [],
    ...(prechecks === undefined ? {} : { prechecks }),
  });

  test("a card's pre-review runs count toward its test time, marked as such; one still going does not yet", () => {
    const m = deriveCardMetrics(
      input([
        { id: "p1", startedAt: "2026-12-11T10:00:00.000Z", endedAt: "2026-12-11T10:05:00.000Z", outcome: "failed", slot: "test", runMs: 240_000, failed: 1 },
        { id: "p2", startedAt: "2026-12-11T10:10:00.000Z", endedAt: "2026-12-11T10:12:00.000Z", outcome: "stopped", slot: null, runMs: null, failed: null },
        { id: "p3", startedAt: "2026-12-11T10:20:00.000Z", endedAt: null, outcome: "running", slot: null, runMs: null, failed: null },
      ]),
      Date.parse("2026-12-11T11:00:00.000Z"),
    );
    expect(m.testRuns).toEqual([
      { runId: "p1", durationMs: 240_000, scope: "affected", passed: false, precheck: true },
      { runId: "p2", durationMs: 120_000, scope: null, passed: null, precheck: true },
    ]);
    // Never a Test stage run of the card.
    expect(m.runs.test).toBe(0);
  });

  test("no pre-review runs: nothing changes", () => {
    expect(deriveCardMetrics(input(undefined), Date.now()).testRuns).toEqual([]);
  });
});
