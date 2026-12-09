import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { SuiteRuns } from "../test-support/fake-suite.js";
import { parsePlan, runSuite, type SuiteGrant, type SuiteOutcome, type SuitePlan } from "./test-run.js";
import {
  grantWaitingWholeSuite,
  LONE_RUN_WORKERS,
  RESERVE_MAX_MS,
  suiteBudgetMs,
  suiteWorkers,
  TestSlots,
  WholeSuiteSlot,
  workerBudget,
} from "./test-slots.js";

/*
 * Owner 2026-12-08: at most one whole-suite e2e run at a time (an exclusive slot beside its test
 * slot); affected-test runs keep sharing the 3 test slots; fewer workers beside a whole-suite run;
 * the time limit scales with the selection and starts at the go (queue time never counts); the
 * report records the slot, the workers and the wait.
 */

type Run = { readonly id: string };
const run = (id: string): Run => ({ id });

/**
 * The engine's slot logic in miniature: a suite's plan asks (`requestSuiteSlot`), a waiting
 * whole-suite run gives its test slot back, a run's end releases both and lets the next go first.
 */
const board = (max = 3) => {
  const tests = new TestSlots<Run>(max);
  const whole = new WholeSuiteSlot<Run>();
  const going = new Set<Run>();
  const grant = () => {
    for (let r = grantWaitingWholeSuite(tests, whole); r !== null; r = grantWaitingWholeSuite(tests, whole)) going.add(r);
  };
  return {
    tests,
    whole,
    going,
    /** A claim (a test slot), then the suite's plan. */
    start(r: Run, wholeSuite: boolean): boolean {
      grant();
      if (!tests.take(r)) return false;
      if (!wholeSuite || whole.request(r)) going.add(r);
      else tests.release(r);
      return true;
    },
    end(r: Run) {
      going.delete(r);
      tests.release(r);
      whole.release(r);
      grant();
    },
  };
};

describe("the whole-suite slot", () => {
  test("two whole-suite runs serialize: the second goes only when the first ends", () => {
    const b = board();
    const [w1, w2] = [run("w1"), run("w2")];
    expect(b.start(w1, true)).toBe(true);
    expect(b.start(w2, true)).toBe(true);
    expect([...b.going]).toEqual([w1]);
    expect(b.whole.waiting(w2)).toBe(true);
    expect(b.whole.running).toBe(1);
    b.end(w1);
    expect([...b.going]).toEqual([w2]);
    expect(b.whole.holds(w2)).toBe(true);
    expect(b.whole.running).toBe(1);
  });

  test("affected runs overlap with one whole-suite run: 2 beside it, even while another whole-suite run waits", () => {
    const b = board(3);
    const [w1, w2, a1, a2, a3] = ["w1", "w2", "a1", "a2", "a3"].map(run) as [Run, Run, Run, Run, Run];
    b.start(w1, true);
    // The waiting whole-suite run gives its test slot back: it never blocks affected runs.
    b.start(w2, true);
    expect(b.start(a1, false)).toBe(true);
    expect(b.start(a2, false)).toBe(true);
    expect([...b.going]).toEqual([w1, a1, a2]);
    // Every test slot taken: a third affected run waits for one.
    expect(b.start(a3, false)).toBe(false);
    // The whole-suite run ends: the waiting one goes first, before any new claim.
    b.end(w1);
    expect(b.going.has(w2)).toBe(true);
    expect(b.start(a3, false)).toBe(false);
    b.end(a1);
    expect(b.start(a3, false)).toBe(true);
  });

  test("a waiting whole-suite run is first in line for a freed test slot", () => {
    const b = board(2);
    const [w1, w2, a1, a2] = ["w1", "w2", "a1", "a2"].map(run) as [Run, Run, Run, Run];
    b.start(w1, true);
    b.start(w2, true);
    b.start(a1, false);
    b.end(w1);
    // w1's test slot went to w2 with the whole-suite slot: a2 finds none.
    expect(b.going.has(w2)).toBe(true);
    expect(b.start(a2, false)).toBe(false);
  });

  test("first come, first served; a stopped waiter leaves the line", () => {
    const whole = new WholeSuiteSlot<Run>();
    const [w1, w2, w3] = ["w1", "w2", "w3"].map(run) as [Run, Run, Run];
    expect(whole.request(w1)).toBe(true);
    expect(whole.request(w2)).toBe(false);
    expect(whole.request(w3)).toBe(false);
    whole.release(w2);
    expect(whole.next()).toBeNull();
    whole.release(w1);
    expect(whole.next()).toBe(w3);
  });
});

describe("workers under load", () => {
  test("a lone run keeps a lone run's workers; the budget comes from the machine", () => {
    expect(workerBudget(16)).toBe(8);
    expect(workerBudget(1)).toBe(1);
    expect(suiteWorkers({ cpus: 16, othersWorkers: 0, wholeSuiteLive: false, whole: true })).toBe(LONE_RUN_WORKERS);
    expect(suiteWorkers({ cpus: 16, othersWorkers: 0, wholeSuiteLive: false, whole: false })).toBe(LONE_RUN_WORKERS);
    // A small machine: never more than it has.
    expect(suiteWorkers({ cpus: 4, othersWorkers: 0, wholeSuiteLive: false, whole: true })).toBe(2);
  });

  test("beside a whole-suite run, an affected run takes at most half of a lone run's", () => {
    expect(suiteWorkers({ cpus: 32, othersWorkers: 4, wholeSuiteLive: true, whole: false })).toBe(2);
    expect(suiteWorkers({ cpus: 16, othersWorkers: 4, wholeSuiteLive: true, whole: false })).toBe(2);
    // What the budget has left, at least 1.
    expect(suiteWorkers({ cpus: 10, othersWorkers: 4, wholeSuiteLive: true, whole: false })).toBe(1);
    expect(suiteWorkers({ cpus: 10, othersWorkers: 9, wholeSuiteLive: true, whole: false })).toBe(1);
  });

  test("a whole-suite run starting beside busy affected runs keeps at least half", () => {
    expect(suiteWorkers({ cpus: 10, othersWorkers: 8, wholeSuiteLive: false, whole: true })).toBe(2);
  });
});

describe("the time budget", () => {
  const base = 40 * 60_000;
  test("never below the owner's timeout; grows with the selection and with fewer workers", () => {
    expect(suiteBudgetMs({ baseMs: base, workers: 4, tests: 300, suiteTests: 300, reserveMs: 0 })).toBe(base);
    expect(suiteBudgetMs({ baseMs: base, workers: 1, tests: 10, suiteTests: 300, reserveMs: 0 })).toBe(base);
    const whole2 = suiteBudgetMs({ baseMs: base, workers: 2, tests: 300, suiteTests: 300, reserveMs: 0 });
    const half2 = suiteBudgetMs({ baseMs: base, workers: 2, tests: 150, suiteTests: 300, reserveMs: 0 });
    expect(whole2).toBe(base * 1.75);
    expect(half2).toBe(base);
    expect(suiteBudgetMs({ baseMs: base, workers: 1, tests: 300, suiteTests: 300, reserveMs: 0 })).toBe(base * 3.25);
    // Size unknown: the whole suite's.
    expect(suiteBudgetMs({ baseMs: base, workers: 2, tests: null, suiteTests: null, reserveMs: 0 })).toBe(whole2);
  });

  test("the main check's budget is reserved up front, capped", () => {
    expect(suiteBudgetMs({ baseMs: base, workers: 4, tests: 1, suiteTests: 1, reserveMs: 15 * 60_000 })).toBe(base + 15 * 60_000);
    expect(suiteBudgetMs({ baseMs: base, workers: 4, tests: 1, suiteTests: 1, reserveMs: 10 * RESERVE_MAX_MS })).toBe(
      base + RESERVE_MAX_MS,
    );
  });

  test("a plan's values are read strictly; anything else is an affected run of unknown size", () => {
    expect(parsePlan('{"wholeSuite":true,"tests":12,"suiteTests":300,"reserveMs":900000}')).toEqual({
      wholeSuite: true,
      tests: 12,
      suiteTests: 300,
      reserveMs: 900_000,
    });
    expect(parsePlan('{"wholeSuite":"yes","tests":-1,"suiteTests":1.5,"reserveMs":"x"}')).toEqual({
      wholeSuite: false,
      tests: null,
      suiteTests: null,
      reserveMs: 0,
    });
    expect(parsePlan("not json")).toEqual({ wholeSuite: false, tests: null, suiteTests: null, reserveMs: 0 });
  });
});

describe("the plan handshake (runSuite)", () => {
  const runs = new SuiteRuns();
  // Passed, failed or timed out: no fake suite outlives its test (hotfix 2026-12-09).
  afterEach(async () => {
    expect(await runs.cleanup()).toEqual([]);
  }, 30_000);

  const REPORT = {
    schemaVersion: "report-1",
    run: { results: [{ titlePath: ["ok"], status: "passed" }], summary: { selected: 1, passed: 1, failed: 0 } },
  };

  /**
   * A fake suite: writes `plan` to the board's plan file, waits for the go, records it beside the
   * report, then runs for `runMs` and passes.
   */
  const planned = (plan: SuitePlan, answer: (plan: SuitePlan) => Promise<SuiteGrant>, timeoutMs: number, runMs: number) => {
    const root = runs.root("whole-suite-");
    const worktree = join(root, "wt");
    mkdirSync(worktree, { recursive: true });
    const script = join(root, "suite.cjs");
    const seen = join(root, "go-seen.json");
    writeFileSync(
      script,
      `${runs.guard()}
const fs = require("node:fs"); const path = require("node:path");
const out = process.argv[process.argv.indexOf("--output") + 1];
const planFile = process.env.E2E_PLAN_FILE, goFile = process.env.E2E_GO_FILE;
if (!planFile || !goFile) process.exit(3);
fs.mkdirSync(path.dirname(planFile), { recursive: true });
fs.writeFileSync(planFile + ".tmp", ${JSON.stringify(JSON.stringify(plan))});
fs.renameSync(planFile + ".tmp", planFile);
const wait = () => {
  if (!fs.existsSync(goFile)) return setTimeout(wait, 50);
  fs.writeFileSync(${JSON.stringify(seen)}, fs.readFileSync(goFile));
  setTimeout(() => {
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, "report.json"), ${JSON.stringify(JSON.stringify(REPORT))});
    process.exit(0);
  }, ${runMs});
};
wait();`,
    );
    const outcome = runs.run(
      runSuite({
        cwd: worktree,
        command: `'${process.execPath}' '${script}'`,
        outputRel: ".aftermath/e2e/run",
        reportDir: join(root, "kept"),
        timeoutMs,
        app: null,
        sandbox: null,
        plan: answer,
      }),
    );
    return { outcome, seen: () => JSON.parse(readFileSync(seen, "utf8")) as Record<string, unknown> };
  };

  test("queue time is not counted against the timeout; the report records slot, workers and wait", async () => {
    const plan: SuitePlan = { wholeSuite: true, tests: 5, suiteTests: 5, reserveMs: 0 };
    // The slot is granted after 2.5 s, longer than the run's whole 2 s limit.
    const answer = () =>
      new Promise<SuiteGrant>((resolve) => setTimeout(() => resolve({ slot: "whole-suite", workers: 2, timeoutMs: 2_000 }), 2_500));
    const run = planned(plan, answer, 2_000, 300);
    const outcome: SuiteOutcome = await run.outcome;
    expect(outcome.kind).toBe("passed");
    if (outcome.kind !== "passed") return;
    expect(outcome.report.slot).toBe("whole-suite");
    expect(outcome.report.workers).toBe(2);
    expect(outcome.report.queuedMs).toBeGreaterThanOrEqual(2_000);
    const go = run.seen();
    expect(go["workers"]).toBe(2);
    expect(go["slot"]).toBe("whole-suite");
    // The deadline the suite is told starts at the go.
    expect(Number(go["deadlineMs"])).toBeGreaterThan(Date.now() - 5_000);
  }, 15_000);

  test("the grant's limit still ends a suite that runs too long after its go", async () => {
    const plan: SuitePlan = { wholeSuite: false, tests: 1, suiteTests: 5, reserveMs: 0 };
    const run = planned(plan, () => Promise.resolve({ slot: "test", workers: 1, timeoutMs: 500 }), 60_000, 5_000);
    const outcome = await run.outcome;
    expect(outcome).toEqual({ kind: "error", message: "The test run timed out after 1 s." });
  }, 15_000);
});
