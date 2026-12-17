import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { SuiteRuns } from "../test-support/fake-suite.js";
import {
  incompleteTimeBudgetCopy,
  parsePlan,
  runSuite,
  type SuiteGrant,
  type SuiteOutcome,
  type SuitePlan,
  wholeSuitePlanLine,
} from "./test-run.js";
import {
  grantBudget,
  grantWaitingWholeSuite,
  historyWholeSuiteMs,
  LONE_RUN_WORKERS,
  percentile,
  RESERVE_MAX_MS,
  SUITE_CEILING_MS,
  suiteBudgetMs,
  suiteRunSampleOf,
  type SuiteRunSample,
  suitesSharing,
  suiteWorkers,
  WHOLE_SUITE_FLOOR_MS,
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

  test("follow-ups G: the line's length is known, so an affected run going while a whole-suite run waits is capped too", () => {
    const whole = new WholeSuiteSlot<Run>();
    const [w1, w2] = ["w1", "w2"].map(run) as [Run, Run];
    expect(whole.queued).toBe(0);
    whole.request(w1);
    whole.request(w2);
    expect(whole.queued).toBe(1);
    whole.release(w1);
    // The slot is free but w2 still waits (no test slot for it yet): an affected run is still capped.
    expect(whole.running).toBe(0);
    expect(whole.queued).toBe(1);
    expect(suiteWorkers({ cpus: 16, othersWorkers: 0, wholeSuiteLive: whole.running > 0 || whole.queued > 0, whole: false })).toBe(2);
  });

  test("follow-ups G: a suite waiting for the whole-suite slot does not count among the suites sharing the machine", () => {
    const whole = new WholeSuiteSlot<Run>();
    const [w1, w2, a1] = ["w1", "w2", "a1"].map(run) as [Run, Run, Run];
    whole.request(w1);
    whole.request(w2);
    expect(suitesSharing([w1, w2, a1], (r) => whole.waiting(r))).toBe(2);
    expect(suitesSharing([], (r: Run) => whole.waiting(r))).toBe(0);
  });
});

describe("the time budget", () => {
  const MIN = 60_000;
  const base = 40 * MIN;
  const RESERVE = 15 * MIN;
  const affected = (p: { workers: number; tests: number | null; suiteTests: number | null; history?: SuiteRunSample[] }) =>
    suiteBudgetMs({ baseMs: base, wholeSuite: false, reserveMs: 0, history: [], ...p });
  const whole = (p: { workers: number; history: SuiteRunSample[]; reserveMs?: number; baseMs?: number }) =>
    suiteBudgetMs({ baseMs: base, wholeSuite: true, tests: 600, suiteTests: 600, reserveMs: RESERVE, ...p });
  /** The 2026-12-08 run: ~42 min on 4 workers, three times. */
  const measured42 = [42, 40, 41].map((m) => ({ workers: 4, ms: m * MIN }));

  test("an affected run without history: never below the owner's timeout; grows with the selection and fewer workers", () => {
    expect(affected({ workers: 4, tests: 300, suiteTests: 300 })).toBe(base);
    expect(affected({ workers: 1, tests: 10, suiteTests: 300 })).toBe(base);
    const whole2 = affected({ workers: 2, tests: 300, suiteTests: 300 });
    expect(whole2).toBe(base * 1.75);
    expect(affected({ workers: 2, tests: 150, suiteTests: 300 })).toBe(base);
    // 1 worker: 3.25× the owner's 40 min is 130 min, over the 120 min ceiling.
    expect(affected({ workers: 1, tests: 300, suiteTests: 300 })).toBe(SUITE_CEILING_MS);
    expect(suiteBudgetMs({ baseMs: 20 * MIN, wholeSuite: false, workers: 1, tests: 1, suiteTests: 1, reserveMs: 0, history: [] })).toBe(
      20 * MIN * 3.25,
    );
    // Size unknown: the whole suite's.
    expect(affected({ workers: 2, tests: null, suiteTests: null })).toBe(whole2);
  });

  test("the whole suite's limit comes from history: p90 of the runs at the same workers × 1.3, plus the main check's reserve", () => {
    // p90 of [40, 41, 42] is 42: 42 × 1.3 = 54.6 min, + 15 = 69.6 min (was 45 on 2026-12-08).
    expect(whole({ workers: 4, history: measured42 })).toBe(Math.round(42 * 1.3 * MIN + RESERVE));
    // The p90 of ten runs ignores one outlier; only the newest `SUITE_HISTORY_RUNS` count.
    const ten = [30, 30, 30, 30, 30, 30, 30, 30, 30, 90].map((m) => ({ workers: 4, ms: m * MIN }));
    expect(historyWholeSuiteMs(ten, 4)).toBeCloseTo(30 * 1.3 * MIN, 0);
    expect(historyWholeSuiteMs([...ten, ...measured42], 4)).toBeCloseTo(30 * 1.3 * MIN, 0);
    // Too few runs at these workers: every run, scaled to them (4 → 2 workers: the tests take twice
    // as long, the set-up quarter the same): 42 × (0.25 + 0.75 × 2) = 73.5 min.
    expect(historyWholeSuiteMs(measured42, 2)).toBeCloseTo(42 * 1.75 * 1.3 * MIN, 0);
    // And 2 → 4 workers never halves the set-up: 40 × (0.25 + 0.75 / 2) = 25 min, not 20.
    const two40 = [40, 40, 40].map((m) => ({ workers: 2, ms: m * MIN }));
    expect(historyWholeSuiteMs(two40, 4)).toBeCloseTo(25 * 1.3 * MIN, 0);
    // Runs at the same workers win over the scaled others.
    const mixed = [...[50, 50, 50].map((m) => ({ workers: 2, ms: m * MIN })), ...measured42];
    expect(historyWholeSuiteMs(mixed, 2)).toBeCloseTo(50 * 1.3 * MIN, 0);
    // Too few runs at all: no history.
    expect(historyWholeSuiteMs(measured42.slice(0, 2), 4)).toBeNull();
    expect(percentile([], 0.9)).toBeNull();
  });

  test("a budget stop newer than every finished run is a lower bound the p90 cannot ignore", () => {
    const forty = Array.from({ length: 10 }, () => ({ workers: 4, ms: 40 * MIN }));
    const stopped = { workers: 4, ms: 52 * MIN, incomplete: true as const };
    // Ten 40-min runs, then the suite grows and a run stops on its budget at 52 min: as the max of
    // ten samples the p90 would drop it and keep the limit at 40 × 1.3; it is at least 52 × 1.3.
    expect(historyWholeSuiteMs([stopped, ...forty.slice(0, 9)], 4)).toBeCloseTo(52 * 1.3 * MIN, 0);
    // A finished run newer than the stop: the suite fits again, the p90 alone.
    expect(historyWholeSuiteMs([{ workers: 4, ms: 41 * MIN }, stopped, ...forty.slice(0, 8)], 4)).toBeCloseTo(41 * 1.3 * MIN, 0);
  });

  test("floor and ceiling: a whole-suite run gets between 60 and 120 min", () => {
    const fast = [10, 10, 10].map((m) => ({ workers: 4, ms: m * MIN }));
    expect(whole({ workers: 4, history: fast })).toBe(WHOLE_SUITE_FLOOR_MS);
    const slow = [100, 100, 100].map((m) => ({ workers: 4, ms: m * MIN }));
    expect(whole({ workers: 4, history: slow })).toBe(SUITE_CEILING_MS);
    // Nothing measured yet: the ceiling, so the run is measured whole.
    expect(whole({ workers: 4, history: [] })).toBe(SUITE_CEILING_MS);
    // The ceiling never cuts below the owner's own timeout.
    expect(whole({ workers: 4, history: slow, baseMs: 150 * MIN })).toBe(150 * MIN);
  });

  test("the main check's reserve is honoured on top of history, capped", () => {
    const mid = [50, 50, 50].map((m) => ({ workers: 4, ms: m * MIN }));
    const without = whole({ workers: 4, history: mid, reserveMs: 0 });
    expect(whole({ workers: 4, history: mid, reserveMs: RESERVE }) - without).toBe(RESERVE);
    expect(whole({ workers: 4, history: mid, reserveMs: RESERVE })).toBe(Math.round(50 * 1.3 * MIN + RESERVE));
    expect(
      suiteBudgetMs({ baseMs: base, wholeSuite: false, workers: 4, tests: 1, suiteTests: 1, reserveMs: 10 * RESERVE_MAX_MS, history: [] }),
    ).toBe(Math.min(SUITE_CEILING_MS, base + RESERVE_MAX_MS));
  });

  test("affected runs scale the history by their share of the suite's tests", () => {
    const long = [80, 80, 80].map((m) => ({ workers: 4, ms: m * MIN }));
    // 80 × 1.3 = 104 min for the whole suite; half the tests: the setup quarter + half of the rest.
    expect(affected({ workers: 4, tests: 300, suiteTests: 600, history: long })).toBe(Math.round(104 * MIN * (0.25 + 0.75 * 0.5)));
    // A small selection never drops below the owner's timeout.
    expect(affected({ workers: 4, tests: 5, suiteTests: 600, history: long })).toBe(base);
  });

  test("history samples: whole-suite reports with their run time, less the main check; a budget stop counts as a lower bound", () => {
    expect(suiteRunSampleOf({ slot: "whole-suite", workers: 4, runMs: 50 * MIN, mainCheckMs: 8 * MIN })).toEqual({ workers: 4, ms: 42 * MIN });
    expect(suiteRunSampleOf({ slot: "whole-suite", workers: 4, runMs: 42 * MIN })).toEqual({ workers: 4, ms: 42 * MIN });
    // Review: the checks a card's sandbox blocks (the iPhone build, the Docker smoke) are the change's time, not the suite's.
    expect(suiteRunSampleOf({ slot: "whole-suite", workers: 4, runMs: 107 * MIN, mainCheckMs: 8 * MIN, outsideChecksMs: 57 * MIN })).toEqual({
      workers: 4,
      ms: 42 * MIN,
    });
    expect(suiteRunSampleOf({ slot: "whole-suite", workers: 4, runMs: 42 * MIN, incomplete: "time-budget" })).toEqual({
      workers: 4,
      ms: 42 * MIN,
      incomplete: true,
    });
    expect(suiteRunSampleOf({ slot: "test", workers: 4, runMs: 42 * MIN })).toBeNull();
    expect(suiteRunSampleOf({ slot: "whole-suite", runMs: 42 * MIN })).toBeNull();
    expect(suiteRunSampleOf({ slot: "whole-suite", workers: 4 })).toBeNull();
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

  test("2026-12-13: a whole-suite plan's reasons (the changed file) reach the card's activity line", () => {
    const plan = parsePlan(
      JSON.stringify({
        wholeSuite: true,
        tests: 870,
        suiteTests: 870,
        reserveMs: 0,
        reasons: ["packages/server/src/boot.ts changed: the server boot, the app's boot path (lines of it removed or rewritten)", 7, "", "x".repeat(1000)],
      }),
    );
    expect(plan.reasons?.length).toBe(2);
    expect(plan.reasons?.[1]?.length).toBe(400);
    expect(wholeSuitePlanLine(plan)).toMatch(
      /^Test \(e2e\): takes the whole-suite slot: packages\/server\/src\/boot\.ts changed: the server boot/,
    );
    // An affected-tests plan says nothing; a whole-suite plan without reasons says so.
    expect(wholeSuitePlanLine(parsePlan('{"wholeSuite":false,"reasons":["x"]}'))).toBeNull();
    expect(wholeSuitePlanLine(parsePlan('{"wholeSuite":true}'))).toBe(
      "Test (e2e): takes the whole-suite slot (the suite gave no reason)",
    );
  });
});

describe("the grant's budget (grantBudget)", () => {
  const plan = { baseMs: 45 * 60_000, workers: 4, wholeSuite: true, tests: null, suiteTests: null, reserveMs: 0 };
  const measured: ReadonlyArray<SuiteRunSample> = Array.from({ length: 3 }, () => ({ workers: 4, ms: 30 * 60_000 }));

  test("measured history sets the limit; too little says it got the ceiling", async () => {
    const got = await grantBudget(async () => measured, plan);
    expect(got).toEqual({ timeoutMs: suiteBudgetMs({ ...plan, history: measured }), unmeasured: false });
    expect(await grantBudget(async () => [], plan)).toEqual({ timeoutMs: SUITE_CEILING_MS, unmeasured: true });
  });

  test("a failed read or a history the budget cannot use still settles, as no history", async () => {
    expect(await grantBudget(() => Promise.reject(new Error("db closed")), plan)).toEqual({ timeoutMs: SUITE_CEILING_MS, unmeasured: true });
    // A sample whose shape makes the budget throw (review of batch 4: the go must still resolve).
    const bad = [{ get workers(): number { throw new Error("bad row"); }, ms: 1 }] as unknown as ReadonlyArray<SuiteRunSample>;
    expect(await grantBudget(async () => bad, plan)).toEqual({ timeoutMs: SUITE_CEILING_MS, unmeasured: true });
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
  const planned = (
    plan: SuitePlan,
    answer: (plan: SuitePlan, queued: () => void) => Promise<SuiteGrant>,
    timeoutMs: number,
    runMs: number,
    end: { readonly report: unknown; readonly exit: number } = { report: REPORT, exit: 0 },
    before?: (outputDir: string) => void,
  ) => {
    const root = runs.root("whole-suite-");
    const worktree = join(root, "wt");
    mkdirSync(worktree, { recursive: true });
    before?.(join(worktree, ".aftermath/e2e/run"));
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
    fs.writeFileSync(path.join(out, "report.json"), ${JSON.stringify(JSON.stringify(end.report))});
    process.exit(${end.exit});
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
    // The slot is granted after 2.5 s, longer than the run's whole 2 s limit. Harness 2026-12-13:
    // the board says the suite is queued (`requestSuiteSlot`); only then does its limit stop.
    const answer = (_: SuitePlan, queued: () => void) => {
      queued();
      return new Promise<SuiteGrant>((resolve) => setTimeout(() => resolve({ slot: "whole-suite", workers: 2, timeoutMs: 2_000 }), 2_500));
    };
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
    // The run's own time is recorded, from the go: its 300 ms run, not the 2.5 s wait.
    expect(outcome.report.runMs).toBeGreaterThanOrEqual(250);
    expect(outcome.report.runMs).toBeLessThan(2_400);
  }, 15_000);

  test("a plan and go left by a crashed run are removed before the suite starts: it waits for its own go", async () => {
    const plan: SuitePlan = { wholeSuite: true, tests: 5, suiteTests: 5, reserveMs: 0 };
    const asked: SuitePlan[] = [];
    const answer = (p: SuitePlan) => {
      asked.push(p);
      return new Promise<SuiteGrant>((resolve) => setTimeout(() => resolve({ slot: "whole-suite", workers: 2, timeoutMs: 5_000 }), 500));
    };
    const run = planned(plan, answer, 5_000, 50, undefined, (out) => {
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "board-plan.json"), JSON.stringify({ wholeSuite: false, tests: 1, suiteTests: 9, reserveMs: 0 }));
      writeFileSync(join(out, "board-go.json"), JSON.stringify({ slot: "test", workers: 4, deadlineMs: 1, queuedMs: 0 }));
    });
    const outcome: SuiteOutcome = await run.outcome;
    expect(outcome.kind).toBe("passed");
    // The board answered this suite's plan, and the suite ran on that answer, not the old go.
    expect(asked).toEqual([plan]);
    expect(run.seen()["slot"]).toBe("whole-suite");
    expect(run.seen()["workers"]).toBe(2);
  }, 15_000);

  test("a run stopped on its time budget keeps its report as incomplete, failures included", async () => {
    const plan: SuitePlan = { wholeSuite: true, tests: 3, suiteTests: 3, reserveMs: 0 };
    const report = {
      schemaVersion: "report-1",
      notes: ["Incomplete: time budget."],
      run: {
        durationMs: 1_000,
        mainCheckMs: 0,
        incomplete: { reason: "time-budget", notRun: 2 },
        results: [
          { titlePath: ["ran and failed"], file: "a.spec.ts", status: "failed", attempts: [{ error: { message: "boom" } }] },
          { titlePath: ["not run"], file: "a.spec.ts", status: "skipped", attempts: [{}] },
        ],
        summary: { selected: 1, passed: 0, failed: 1 },
      },
    };
    // The adapter exits 2 (an older board shows a test error); this one reads the report.
    const run = planned(plan, () => Promise.resolve({ slot: "whole-suite", workers: 4, timeoutMs: 60_000 }), 60_000, 50, {
      report,
      exit: 2,
    });
    const outcome = await run.outcome;
    expect(outcome.kind).toBe("incomplete");
    if (outcome.kind !== "incomplete") return;
    expect(outcome.message).toBe(incompleteTimeBudgetCopy(2));
    expect(outcome.message).toContain("2 tests not run");
    expect(outcome.report).toMatchObject({ incomplete: "time-budget", slot: "whole-suite", workers: 4, failed: 1, mainCheckMs: 0 });
    expect(outcome.report.runMs).toBeGreaterThanOrEqual(0);
  }, 15_000);

  test("AFT-559: a run stopped on its time budget names the step that used the time", async () => {
    const plan: SuitePlan = { wholeSuite: false, tests: 20, suiteTests: 900, reserveMs: 0 };
    const report = {
      schemaVersion: "report-1",
      run: {
        incomplete: {
          reason: "time-budget",
          notRun: 17,
          steps: [
            { step: "install and build", ms: 240_000 },
            { step: "phase-10-audit.spec.ts › ui-audit ×20", ms: 4_620_000 },
            { step: 3, ms: "bad" },
          ],
        },
        results: [{ titlePath: ["ui-audit"], file: "phase-10-audit.spec.ts", status: "failed", attempts: [{ error: { message: "boom" } }] }],
        summary: { selected: 1, passed: 0, failed: 1 },
      },
    };
    const run = planned(plan, () => Promise.resolve({ slot: "test", workers: 4, timeoutMs: 60_000 }), 60_000, 50, { report, exit: 2 });
    const outcome = await run.outcome;
    expect(outcome.kind).toBe("incomplete");
    if (outcome.kind !== "incomplete") return;
    expect(outcome.message).toBe(
      "Incomplete: time budget. The test run stopped starting tests near its time limit (17 tests not run) and ended with the report it had. Most of the time went to phase-10-audit.spec.ts › ui-audit ×20 (77 min).",
    );
  }, 15_000);

  test("exit 2 without an incomplete report is still an error", async () => {
    const plan: SuitePlan = { wholeSuite: false, tests: 1, suiteTests: 1, reserveMs: 0 };
    const run = planned(plan, () => Promise.resolve({ slot: "test", workers: 4, timeoutMs: 60_000 }), 60_000, 50, {
      report: REPORT,
      exit: 2,
    });
    expect((await run.outcome).kind).toBe("error");
  }, 15_000);

  test("the grant's limit still ends a suite that runs too long after its go", async () => {
    const plan: SuitePlan = { wholeSuite: false, tests: 1, suiteTests: 5, reserveMs: 0 };
    const run = planned(plan, () => Promise.resolve({ slot: "test", workers: 1, timeoutMs: 500 }), 60_000, 5_000);
    const outcome = await run.outcome;
    expect(outcome).toEqual({ kind: "error", message: "The test run timed out after 1 s.", stop: "time-budget" });
  }, 15_000);
});
