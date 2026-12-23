import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestReport } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import * as CardRuns from "../db/card-runs.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import { harnessFailureWrite } from "./harness-write.js";
import { suiteSettleColumn } from "./pipeline.js";
import { hungCopy, incompleteTimeBudgetCopy, SUITE_HARNESS_WHERE } from "./test-run.js";
import { SUITE_HISTORY_RUNS, suiteBudgetMs, suiteRunSampleOf } from "./test-slots.js";

/*
 * Board tests, 2026-12-08: the whole-suite time limit comes from the project's measured runs (their
 * `runMs`, stored with each report), and a run stopped on its time budget is the harness's: its
 * report is kept, the card stays in Test with `harness-error`, and no automatic round is spent.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ids = { project: "", other: "" };
const boot = <A>(body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "suite-time-budget-"));
  dirs.push(dir);
  return Effect.runPromise(
    Effect.gen(function* () {
      ids.project = (yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") })).id;
      ids.other = (yield* Projects.insertOrGet({ name: "q", path: join(dir, "other") })).id;
      for (const [id, projectId] of [
        ["card-1", ids.project],
        ["card-2", ids.project],
        ["card-x", ids.other],
      ] as const) {
        yield* Cards.insert({
          id,
          projectId,
          column: "test",
          rank: id,
          title: `Card ${id}`,
          description: "",
          agent: "claude",
          model: "m",
          permissionMode: "auto",
          accountId: "claude-default",
        });
      }
      return yield* body;
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};

const MIN = 60_000;
const report = (over: Partial<TestReport>): TestReport => ({ passed: 1, failed: 0, durationMs: 1_000, failures: [], ...over });

let seq = 0;
/** A finished test run of `cardId` with `r` as its stored report, ended at minute `endedMin`. */
const storedRun = (cardId: string, r: TestReport, endedMin: number) =>
  Effect.gen(function* () {
    const id = `run-${++seq}`;
    yield* CardRuns.insert({
      id,
      cardId,
      kind: "test",
      state: "running",
      fromColumn: "test",
      fromRank: null,
      titleSnapshot: "t",
      descriptionSnapshot: "",
      contentRev: 0,
    });
    yield* CardRuns.setState(id, "running", "completed", { endedAt: new Date(Date.UTC(2026, 11, 8, 0, endedMin)).toISOString() });
    yield* CardRuns.setTestReport(id, r);
  });

test("history: the project's whole-suite runs, newest first, with their run time; affected runs and other projects left out", async () => {
  const reports = await boot(
    Effect.gen(function* () {
      yield* storedRun("card-1", report({ slot: "whole-suite", workers: 4, runMs: 40 * MIN }), 1);
      yield* storedRun("card-2", report({ slot: "whole-suite", workers: 4, runMs: 50 * MIN, mainCheckMs: 8 * MIN }), 3);
      // Stopped on its budget: a lower bound, still a sample.
      yield* storedRun("card-1", report({ slot: "whole-suite", workers: 4, runMs: 41 * MIN, incomplete: "time-budget" }), 2);
      yield* storedRun("card-1", report({ slot: "test", workers: 2, runMs: 5 * MIN }), 4);
      // An older report (before `runMs`): no sample.
      yield* storedRun("card-2", report({ slot: "whole-suite", workers: 4 }), 5);
      yield* storedRun("card-x", report({ slot: "whole-suite", workers: 4, runMs: 99 * MIN }), 6);
      return yield* CardRuns.wholeSuiteReports(ids.project, SUITE_HISTORY_RUNS * 2);
    }),
  );
  expect(reports.map((r) => r.runMs)).toEqual([50 * MIN, 41 * MIN, 40 * MIN]);
  const history = reports.flatMap((r) => suiteRunSampleOf(r) ?? []);
  expect(history).toEqual([
    { workers: 4, ms: 42 * MIN },
    { workers: 4, ms: 41 * MIN, incomplete: true },
    { workers: 4, ms: 40 * MIN },
  ]);
  // The limit from it: p90 42 min × 1.3 + the main check's 15 min (was a flat 45 min).
  const limit = suiteBudgetMs({
    baseMs: 30 * MIN,
    workers: 4,
    wholeSuite: true,
    tests: 617,
    suiteTests: 617,
    reserveMs: 15 * MIN,
    history,
  });
  expect(limit).toBe(Math.round(42 * MIN * 1.3 + 15 * MIN));
});

test("a budget stop spends no round: the card stays in Test with harness-error and the reason", async () => {
  const after = await boot(
    Effect.gen(function* () {
      yield* Cards.setAutoRounds("card-1", 2);
      const card = Option.getOrThrow(yield* Cards.get("card-1"));
      // Where the engine puts an incomplete run's card (it is then written as below).
      expect(suiteSettleColumn({ outcome: "incomplete", gateStop: false, productFinding: null })).toBe("test");
      const out = yield* harnessFailureWrite(card, {
        origin: "harness",
        where: SUITE_HARNESS_WHERE,
        reason: "time-budget",
        detail: incompleteTimeBudgetCopy(12),
        retried: false,
      });
      expect(out.stopped).toBe(false);
      return Option.getOrThrow(yield* Cards.get("card-1"));
    }),
  );
  expect(after.autoRounds).toBe(2);
  expect(after.column).toBe("test");
  expect(after.attention).toBe("harness-error");
  expect(after.lastError).toContain("ran out of its time budget");
  expect(after.lastError).toContain("12 tests not run");
  expect(after.lastError).toContain("no automatic round spent");
  expect(after.harnessReason).toBe("Test run: time-budget");
});

test("harness 2026-12-23: a budget stop is tried once more (a larger budget), then the card stops for the owner", async () => {
  const [first, second] = await boot(
    Effect.gen(function* () {
      yield* Cards.setAutoRounds("card-1", 1);
      // The engine writes a first stop as retried (it starts the retest) and the retest's own as a repeat.
      const stop = (retried: boolean) => ({
        origin: "harness" as const,
        where: SUITE_HARNESS_WHERE,
        reason: "time-budget" as const,
        detail: incompleteTimeBudgetCopy(12),
        retried,
      });
      const first = yield* harnessFailureWrite(Option.getOrThrow(yield* Cards.get("card-1")), stop(true));
      const afterFirst = Option.getOrThrow(yield* Cards.get("card-1"));
      const second = yield* harnessFailureWrite(afterFirst, stop(true));
      return [
        { out: first, card: afterFirst },
        { out: second, card: Option.getOrThrow(yield* Cards.get("card-1")) },
      ] as const;
    }),
  );
  expect(first.out.stopped).toBe(false);
  expect(first.card.autoRounds).toBe(1);
  expect(first.card.column).toBe("test");
  expect(second.out.stopped).toBe(true);
  expect(second.card.attention).toBe("harness-error");
  // The stopped run is a lower bound of the suite's time: the retest's budget grows from it.
  expect(suiteRunSampleOf({ slot: "whole-suite", workers: 4, runMs: 30 * MIN, incomplete: "time-budget" })).toEqual({
    workers: 4,
    ms: 30 * MIN,
    incomplete: true,
  });
});

test("harness 2026-12-13: a hung runner is tried once more, then the card stops with its Harness card for the owner", async () => {
  const [first, second] = await boot(
    Effect.gen(function* () {
      yield* Cards.setAutoRounds("card-1", 1);
      const hung = {
        origin: "harness" as const,
        where: SUITE_HARNESS_WHERE,
        reason: "hung" as const,
        detail: hungCopy(10 * MIN),
        retried: true,
      };
      const first = yield* harnessFailureWrite(Option.getOrThrow(yield* Cards.get("card-1")), hung);
      const afterFirst = Option.getOrThrow(yield* Cards.get("card-1"));
      // The retest run hangs too.
      const second = yield* harnessFailureWrite(afterFirst, hung);
      return [
        { out: first, card: afterFirst },
        { out: second, card: Option.getOrThrow(yield* Cards.get("card-1")) },
      ] as const;
    }),
  );
  // First hang: not stopped (the engine starts the retest), no round spent.
  expect(first.out.stopped).toBe(false);
  expect(first.card.autoRounds).toBe(1);
  expect(first.card.column).toBe("test");
  expect(first.card.lastError).toContain("the test runner hung");
  expect(first.card.lastError).toContain("no output and no CPU use for 10 min");
  // Second hang in a row: stopped, a "Harness: …" card opened for the owner.
  expect(second.out.stopped).toBe(true);
  expect(second.out.harnessCardId).not.toBeNull();
  expect(second.card.attention).toBe("harness-error");
  expect(second.card.autoRounds).toBe(1);
  // A hung run's time is no whole-suite sample; a budget stop's is.
  expect(suiteRunSampleOf({ slot: "whole-suite", workers: 4, runMs: 30 * MIN, incomplete: "hung" })).toBeNull();
  expect(suiteRunSampleOf({ slot: "whole-suite", workers: 4, runMs: 30 * MIN, incomplete: "time-budget" })).toEqual({
    workers: 4,
    ms: 30 * MIN,
    incomplete: true,
  });
});
