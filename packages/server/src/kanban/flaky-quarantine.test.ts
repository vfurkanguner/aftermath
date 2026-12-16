import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOARD_FLAKY_REPEAT_KEY_PREFIX, BOARD_QUARANTINE_RELEASE_KEY_PREFIX, FLAKY_FIX_CARD_PREFIX, type TestReport } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import * as CardActivity from "../db/card-activity.js";
import * as CardRuns from "../db/card-runs.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import { projectKey } from "./e2e-config.js";
import type { TestFlake } from "../db/test-flakes.js";
import * as TestQuarantine from "../db/test-quarantine.js";
import { SuiteRuns } from "../test-support/fake-suite.js";
import {
  autoQuarantineJson,
  branchCandidates,
  branchesReason,
  FIX_CARD_OPENED_LINE,
  fixCardDescription,
  fixKey,
  flakyFixMergedWrite,
  flakyFixProofLine,
  flakyFixProofWrite,
  flakyFixProven,
  flakyFixTests,
  MAIN_REASON,
  mainCandidates,
  mainQuarantineWrite,
  quarantineName,
  releaseStep,
  splitName,
  STILL_FAILING_REASON,
  stillFailingLine,
  withoutFixedBy,
} from "./flaky-quarantine.js";
import { flakyLedgerWrite } from "./flaky-tests.js";
import { runSuite } from "./test-run.js";

/*
 * Automatic quarantine (owner 2026-12-13): a test flaky on 2 branches within 24 h, or failing on
 * main then passing on its re-run, is quarantined with the reason and the run ids; it gets one
 * "Flaky: <spec › test>" fix card (low priority, affected tests only), never two; it leaves the
 * quarantine after N passes on main in a row.
 */

const dirs: string[] = [];
const runs = new SuiteRuns();
afterEach(async () => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  expect(await runs.cleanup()).toEqual([]);
}, 30_000);

const WOBBLY = "phase-5-review.spec.ts › drag › drops the card";
const Q_WOBBLY = "phase-5-review.spec.ts › drops the card";
const at = (h: number) => new Date(Date.UTC(2026, 11, 13, h, 0, 0));
const flake = (cardId: string | null, runId: string, h: number, name = WOBBLY): TestFlake => ({
  projectId: "p",
  cardId,
  cardTitle: `Card ${cardId}`,
  runId,
  name,
  message: "timeout",
  sha: null,
  at: at(h).toISOString(),
});

describe("the rules", () => {
  test("a ledger name becomes the quarantine's spec › title; a clipped or non-spec name is none", () => {
    expect(splitName(WOBBLY)).toEqual({ spec: "phase-5-review.spec.ts", title: "drops the card" });
    expect(splitName("e2e/phase-6.spec.ts › x")).toEqual({ spec: "phase-6.spec.ts", title: "x" });
    expect(quarantineName(WOBBLY)).toBe(Q_WOBBLY);
    expect(splitName("unit.test.ts › x")).toBeNull();
    expect(splitName("phase-6.spec.ts › clipped…")).toBeNull();
    expect(splitName("phase-6.spec.ts")).toBeNull();
  });

  test("flaky on 2 different branches within 24 h: a candidate with the run ids; one branch twice, or 2 branches 25 h apart, is not", () => {
    expect(branchCandidates([flake("card-1", "r1", 1), flake("card-1", "r2", 2)], at(3))).toEqual([]);
    expect(branchCandidates([flake("card-1", "r1", 0), flake("card-2", "r2", 1)], new Date(at(0).getTime() + 25 * 3_600_000))).toEqual([]);
    expect(branchCandidates([flake("card-1", "r1", 1), flake("card-2", "r2", 5)], at(6))).toEqual([
      { name: Q_WOBBLY, reason: branchesReason(2), source: "branches", runIds: ["r1", "r2"] },
    ]);
    expect(branchesReason(2)).toBe("failed, then passed on retry, on 2 branches within 24 h");
  });

  test("failed on main, passed when re-run: each flaky test of the nightly is a candidate, once", () => {
    expect(mainCandidates([{ name: WOBBLY }, { name: WOBBLY }, { name: "not a spec" }], "night-1")).toEqual([
      { name: Q_WOBBLY, reason: MAIN_REASON, source: "main", runIds: ["night-1"] },
    ]);
  });

  test("release: a pass on main counts one more, a failure or a flaky pass starts again, a night without it keeps the count", () => {
    const rows = [
      { name: "a", cleanOnMain: 4 },
      { name: "b", cleanOnMain: 3 },
      { name: "c", cleanOnMain: 3 },
      { name: "d", cleanOnMain: 2 },
    ];
    const status = new Map([
      ["a", "passed"],
      ["b", "failed"],
      ["c", "flaky"],
    ] as const);
    expect(releaseStep(rows, status, 5)).toEqual({
      counts: [
        { name: "b", clean: 0 },
        { name: "c", clean: 0 },
        { name: "d", clean: 2 },
      ],
      released: ["a"],
    });
    expect(releaseStep([{ name: "a", cleanOnMain: 0 }], new Map([["a", "passed"]] as const), 1).released).toEqual(["a"]);
  });

  test("a fix card's own runs count its test: the list less the tests its flaky-fix keys name", () => {
    const rows = [{ name: Q_WOBBLY }, { name: "phase-6.spec.ts › x" }];
    expect(withoutFixedBy(rows, [fixKey(Q_WOBBLY)])).toEqual([{ name: "phase-6.spec.ts › x" }]);
    expect(withoutFixedBy(rows, ["flaky:other"])).toEqual(rows);
    expect(fixCardDescription({ name: Q_WOBBLY, reason: MAIN_REASON, source: "main", runIds: [] })).toContain("this card's own test runs the test is not quarantined");
  });

  test("the suite's list: spec, title, reason, date, run ids", () => {
    const json = autoQuarantineJson([
      { projectId: "p", name: Q_WOBBLY, reason: MAIN_REASON, source: "main", runIds: ["n1"], since: at(1).toISOString(), cleanOnMain: 0 },
    ]);
    expect(JSON.parse(json)).toEqual([{ spec: "phase-5-review.spec.ts", title: "drops the card", reason: MAIN_REASON, since: "2026-12-13", runIds: ["n1"] }]);
  });

  test("harness 2026-12-15: a fix card's own tests come from its flaky-fix keys; its run proves the fix only when every repeat passed", () => {
    expect(flakyFixTests([fixKey(Q_WOBBLY), "flaky:x", fixKey(Q_WOBBLY)])).toEqual([Q_WOBBLY]);
    expect(flakyFixTests(["flaky:x"])).toEqual([]);
    const own = (runs: number, passed = runs) => ({ failed: 0, repeated: [{ name: Q_WOBBLY, runs, passed }] });
    // Its own test ran 20 times, all passing on their first attempt: proven.
    expect(flakyFixProven(own(20), [Q_WOBBLY], 20)).toBe(true);
    // One repeat failed (first attempt), or too few runs, or something else failed or was flaky: not proven.
    expect(flakyFixProven(own(20, 19), [Q_WOBBLY], 20)).toBe(false);
    expect(flakyFixProven(own(5), [Q_WOBBLY], 20)).toBe(false);
    expect(flakyFixProven({ ...own(20), failed: 1 }, [Q_WOBBLY], 20)).toBe(false);
    expect(flakyFixProven({ ...own(20), flaky: [{}] }, [Q_WOBBLY], 20)).toBe(false);
    // Review: 25 other tests passed but the flaky test never ran (renamed, or not runnable here).
    expect(flakyFixProven({ failed: 0, repeated: [{ name: Q_WOBBLY, runs: 0, passed: 0 }] }, [Q_WOBBLY], 20)).toBe(false);
    expect(flakyFixProven({ failed: 0 }, [Q_WOBBLY], 20)).toBe(false);
    expect(flakyFixProven(own(20), [], 20)).toBe(false);
  });

  test("the fix card asks for the affected tests only, never the whole suite", () => {
    const text = fixCardDescription({ name: Q_WOBBLY, reason: MAIN_REASON, source: "main", runIds: ["n1"] });
    expect(text).toContain("Run only the affected tests");
    expect(text).toContain("Never ask for the whole suite");
    expect(text).toContain("`e2e/phase-5-review.spec.ts`");
    expect(text).toContain("n1");
  });
});

// ---------------------------------------------------------------- the database

let projectId = "";
const boot = <A>(body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "flaky-quarantine-"));
  dirs.push(dir);
  return Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      projectId = project.id;
      for (const [i, id] of ["card-1", "card-2", "card-3"].entries()) {
        yield* Cards.insert({
          id,
          projectId: project.id,
          column: "test",
          rank: `a${i}`,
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

const card = (id: string) => Cards.get(id).pipe(Effect.map(Option.getOrThrow));
const fixCards = () =>
  Cards.listByProject(projectId).pipe(Effect.map((rows) => rows.filter((r) => r.title.startsWith(FLAKY_FIX_CARD_PREFIX))));
const report = (...names: string[]): TestReport => ({
  passed: names.length,
  failed: 0,
  durationMs: 1,
  failures: [],
  flaky: names.map((name) => ({ name, message: "timeout" })),
});
const template = { agent: "claude" as const, model: "m", permissionMode: "auto" as const, accountId: "claude-default" };

describe("quarantine and fix cards", () => {
  test("harness 2026-12-15: a merged fix card whose run passed every repeat leaves its test one clean main run short of release", async () => {
    await boot(
      Effect.gen(function* () {
        const opened = yield* mainQuarantineWrite({ projectId, runId: "n1", flaky: [{ name: WOBBLY }], quarantine: [], releaseAfter: 3, template });
        const fix = yield* card(opened.opened[0] ?? "");
        const ran = (runs: number, passed: number) => ({ failed: runs - passed, repeated: [{ name: Q_WOBBLY, runs, passed }] });
        // A run with a failed repeat counts nothing; nor one where the test never ran.
        expect(yield* flakyFixProofWrite(fix, ran(20, 19), { each: 20, releaseAfter: 3 })).toEqual([]);
        expect(yield* flakyFixProofWrite(fix, ran(0, 0), { each: 20, releaseAfter: 3 })).toEqual([]);
        expect((yield* TestQuarantine.list(projectId)).map((r) => r.cleanOnMain)).toEqual([0]);
        // Every repeat passed: 2 of 3 clean runs counted, with a line on the card.
        expect(yield* flakyFixProofWrite(fix, ran(20, 20), { each: 20, releaseAfter: 3 })).toEqual([Q_WOBBLY]);
        expect((yield* TestQuarantine.list(projectId)).map((r) => r.cleanOnMain)).toEqual([2]);
        expect((yield* CardActivity.list(fix.id, 5)).map((a) => a.text)).toContain(flakyFixProofLine([Q_WOBBLY], 20));
        // The next clean run on main (the fix merged) releases it.
        const night = yield* mainQuarantineWrite({
          projectId,
          runId: "n2",
          flaky: [],
          quarantine: [{ name: Q_WOBBLY, reason: MAIN_REASON, status: "passed" }],
          releaseAfter: 3,
          template,
        });
        expect(night.released).toEqual([Q_WOBBLY]);
        expect(yield* TestQuarantine.list(projectId)).toEqual([]);
        // Another card (no flaky-fix key) never feeds it.
        expect(yield* flakyFixProofWrite(yield* card("card-1"), ran(20, 20), { each: 20, releaseAfter: 3 })).toEqual([]);
      }),
    );
  });

  test("harness 2026-12-15 (review): at the merge, the card's stored newest test report and the project's settings feed the proof", async () => {
    await boot(
      Effect.gen(function* () {
        yield* Settings.set(projectKey(BOARD_QUARANTINE_RELEASE_KEY_PREFIX, projectId), "4");
        yield* Settings.set(projectKey(BOARD_FLAKY_REPEAT_KEY_PREFIX, projectId), "10");
        const opened = yield* mainQuarantineWrite({ projectId, runId: "n1", flaky: [{ name: WOBBLY }], quarantine: [], releaseAfter: 4, template });
        const fixId = opened.opened[0] ?? "";
        const testRun = (runId: string, runs: number, passed: number) =>
          Effect.gen(function* () {
            yield* CardRuns.insert({ id: runId, cardId: fixId, kind: "test", state: "completed", fromColumn: "test", fromRank: null, titleSnapshot: "t", descriptionSnapshot: "", contentRev: 0 });
            yield* CardRuns.setTestReport(runId, { passed, failed: runs - passed, durationMs: 1, failures: [], repeated: [{ name: Q_WOBBLY, runs, passed }] });
          });
        const cleanOnMain = () => TestQuarantine.list(projectId).pipe(Effect.map((rows) => rows.map((r) => r.cleanOnMain)));
        // No test run yet: nothing counted.
        expect(yield* flakyFixMergedWrite(fixId)).toEqual([]);
        // The newest run (a repeat failed) decides, not an older passing one.
        yield* testRun("t1", 10, 10);
        yield* testRun("t2", 10, 9);
        expect(yield* flakyFixMergedWrite(fixId)).toEqual([]);
        expect(yield* cleanOnMain()).toEqual([0]);
        // Fewer repeats than the project's setting (10) prove nothing.
        yield* testRun("t3", 5, 5);
        expect(yield* flakyFixMergedWrite(fixId)).toEqual([]);
        // The newest run repeated it 10 times, all passing: one clean main run short of the project's release (4).
        yield* testRun("t4", 10, 10);
        expect(yield* flakyFixMergedWrite(fixId)).toEqual([Q_WOBBLY]);
        expect(yield* cleanOnMain()).toEqual([3]);
        // A card with no flaky-fix key, and an unknown card, count nothing.
        expect(yield* flakyFixMergedWrite("card-1")).toEqual([]);
        expect(yield* flakyFixMergedWrite("missing")).toEqual([]);
      }),
    );
  });

  test("flaky on a second branch within 24 h: quarantined with the reason and the run ids, one low-priority fix card; more flakes open no second", async () => {
    await boot(
      Effect.gen(function* () {
        expect(yield* flakyLedgerWrite(yield* card("card-1"), "r1", report(WOBBLY), at(1))).toBeNull();
        expect(yield* TestQuarantine.list(projectId)).toEqual([]);
        const id = yield* flakyLedgerWrite(yield* card("card-2"), "r2", report(WOBBLY), at(3));
        expect(id).not.toBeNull();
        const rows = yield* TestQuarantine.list(projectId);
        expect(rows.map((r) => [r.name, r.reason, r.source, r.runIds])).toEqual([[Q_WOBBLY, branchesReason(2), "branches", ["r1", "r2"]]]);
        let cards = yield* fixCards();
        expect(cards).toHaveLength(1);
        expect(cards[0]?.id).toBe(id);
        expect(cards[0]?.title).toBe(`Flaky: ${Q_WOBBLY}`);
        expect(cards[0]?.column).toBe("todo");
        expect(cards[0]?.priority).toBe("low");
        expect(cards[0]?.followUpKeys).toEqual([fixKey(Q_WOBBLY)]);
        expect((yield* CardActivity.list(id ?? "", 5)).map((a) => a.text)).toContain(FIX_CARD_OPENED_LINE);

        // A third branch, then the nightly: still one fix card, still one quarantine row.
        yield* flakyLedgerWrite(yield* card("card-3"), "r3", report(WOBBLY), at(4));
        yield* mainQuarantineWrite({ projectId, runId: "n1", flaky: [{ name: WOBBLY }], quarantine: [], releaseAfter: 5, template });
        cards = yield* fixCards();
        expect(cards).toHaveLength(1);
        expect(yield* TestQuarantine.list(projectId)).toHaveLength(1);
        // The "Flaky tests" policy card leaves a quarantined test to its fix card.
        expect((yield* Cards.listByProject(projectId)).filter((c) => c.title.startsWith("Flaky tests: "))).toEqual([]);
      }),
    );
  });

  test("failed on main, passed when re-run: quarantined at once with its fix card; leaves after N passes on main in a row", async () => {
    await boot(
      Effect.gen(function* () {
        const first = yield* mainQuarantineWrite({ projectId, runId: "n1", flaky: [{ name: WOBBLY }], quarantine: [], releaseAfter: 3, template });
        expect(first.quarantined).toEqual([Q_WOBBLY]);
        expect(first.opened).toHaveLength(1);
        expect((yield* TestQuarantine.list(projectId)).map((r) => [r.reason, r.runIds])).toEqual([[MAIN_REASON, ["n1"]]]);
        const night = (runId: string, status: "passed" | "failed") =>
          mainQuarantineWrite({ projectId, runId, flaky: [], quarantine: [{ name: Q_WOBBLY, reason: MAIN_REASON, status }], releaseAfter: 3, template });
        yield* night("n2", "passed");
        yield* night("n3", "passed");
        yield* night("n4", "failed");
        expect((yield* TestQuarantine.list(projectId))[0]?.cleanOnMain).toBe(0);
        yield* night("n5", "passed");
        yield* night("n6", "passed");
        const last = yield* night("n7", "passed");
        expect(last.released).toEqual([Q_WOBBLY]);
        expect(yield* TestQuarantine.list(projectId)).toEqual([]);
        expect(yield* fixCards()).toHaveLength(1);
      }),
    );
  });

  test("still failing on main after its fix card was done: a new fix card; while one is open, it is only told", async () => {
    await boot(
      Effect.gen(function* () {
        const first = yield* mainQuarantineWrite({ projectId, runId: "n1", flaky: [{ name: WOBBLY }], quarantine: [], releaseAfter: 5, template });
        const failedNight = (runId: string) =>
          mainQuarantineWrite({ projectId, runId, flaky: [], quarantine: [{ name: Q_WOBBLY, reason: MAIN_REASON, status: "failed" }], releaseAfter: 5, template });
        // Open fix card: no second card, a line on the open one.
        expect((yield* failedNight("n2")).opened).toEqual([]);
        expect((yield* CardActivity.list(first.opened[0] ?? "", 10)).map((a) => a.text)).toContain(stillFailingLine(Q_WOBBLY, "n2"));
        // Its card went Done, yet main still fails it: a new owner.
        yield* Cards.move(first.opened[0] ?? "", "done", "a0");
        const again = yield* failedNight("n3");
        expect(again.opened).toHaveLength(1);
        const cards = yield* fixCards();
        expect(cards).toHaveLength(2);
        expect(cards.find((c) => c.id === again.opened[0])?.description).toContain(STILL_FAILING_REASON);
        expect(yield* TestQuarantine.list(projectId)).toHaveLength(1);
      }),
    );
  });

  test("quarantined with no fix card (the board was full): the next branch flake opens it; a done one is not reopened", async () => {
    await boot(
      Effect.gen(function* () {
        // The row was written but its card could not be opened (BOARD_CARDS_MAX, or the insert failed).
        yield* TestQuarantine.add({ projectId, name: Q_WOBBLY, reason: branchesReason(2), source: "branches", runIds: ["r0"], since: at(0).toISOString() });
        yield* flakyLedgerWrite(yield* card("card-1"), "r1", report(WOBBLY), at(1));
        const id = yield* flakyLedgerWrite(yield* card("card-2"), "r2", report(WOBBLY), at(2));
        expect(id).not.toBeNull();
        let cards = yield* fixCards();
        expect(cards.map((c) => [c.id, c.followUpKeys])).toEqual([[id, [fixKey(Q_WOBBLY)]]]);
        // More branch flakes while it is open: no second card, and the open one is not spammed.
        const lines = (yield* CardActivity.list(id ?? "", 20)).length;
        yield* flakyLedgerWrite(yield* card("card-3"), "r3", report(WOBBLY), at(3));
        expect(yield* fixCards()).toHaveLength(1);
        expect((yield* CardActivity.list(id ?? "", 20)).length).toBe(lines);
        // Done, yet the 24 h window still holds the old flakes: no new card from them (main's
        // still-failing path opens one if it really still fails).
        yield* Cards.move(id ?? "", "done", "a0");
        yield* flakyLedgerWrite(yield* card("card-1"), "r4", report(WOBBLY), at(4));
        cards = yield* fixCards();
        expect(cards).toHaveLength(1);
      }),
    );
  });

  test("quarantined again with no fix card (the board was full): a Done card from an earlier quarantine does not stop the next flake opening one", async () => {
    await boot(
      Effect.gen(function* () {
        // The first quarantine's fix card, Done, created before this quarantine's row.
        const old = yield* mainQuarantineWrite({ projectId, runId: "n1", flaky: [{ name: WOBBLY }], quarantine: [], releaseAfter: 1, template });
        yield* Cards.move(old.opened[0] ?? "", "done", "a0");
        yield* TestQuarantine.remove(projectId, Q_WOBBLY);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE cards SET created_at = ${at(-48).toISOString()} WHERE id = ${old.opened[0] ?? ""}`;
        // Quarantined again, but its card could not be opened.
        yield* TestQuarantine.add({ projectId, name: Q_WOBBLY, reason: branchesReason(2), source: "branches", runIds: ["r0"], since: at(0).toISOString() });
        yield* flakyLedgerWrite(yield* card("card-1"), "r1", report(WOBBLY), at(1));
        const id = yield* flakyLedgerWrite(yield* card("card-2"), "r2", report(WOBBLY), at(2));
        expect(id).not.toBeNull();
        expect(id).not.toBe(old.opened[0]);
        expect((yield* fixCards()).filter((c) => c.column !== "done").map((c) => c.id)).toEqual([id]);
      }),
    );
  });

  test("a done fix card does not stop a new one when the test is quarantined again", async () => {
    await boot(
      Effect.gen(function* () {
        const first = yield* mainQuarantineWrite({ projectId, runId: "n1", flaky: [{ name: WOBBLY }], quarantine: [], releaseAfter: 1, template });
        yield* Cards.move(first.opened[0] ?? "", "done", "a0");
        yield* mainQuarantineWrite({ projectId, runId: "n2", flaky: [], quarantine: [{ name: Q_WOBBLY, reason: "x", status: "passed" }], releaseAfter: 1, template });
        expect(yield* TestQuarantine.list(projectId)).toEqual([]);
        const again = yield* mainQuarantineWrite({ projectId, runId: "n3", flaky: [{ name: WOBBLY }], quarantine: [], releaseAfter: 1, template });
        expect(again.opened).toHaveLength(1);
        expect(yield* fixCards()).toHaveLength(2);
      }),
    );
  });
});

// ---------------------------------------------------------------- the report

/** Runs a fake suite that writes `doc` as its report and exits 0. */
const suiteWith = async (doc: unknown) => {
  const root = runs.root("quarantine-report-");
  const worktree = join(root, "wt");
  mkdirSync(worktree, { recursive: true });
  const script = join(root, "suite.cjs");
  writeFileSync(
    script,
    `${runs.guard()}
const fs = require("node:fs"); const path = require("node:path");
const out = process.argv[process.argv.indexOf("--output") + 1];
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "report.json"), ${JSON.stringify(JSON.stringify(doc))});
process.exit(0);`,
  );
  return runs.run(
    runSuite({
      cwd: worktree,
      command: `'${process.execPath}' '${script}'`,
      outputRel: ".aftermath/e2e/run",
      reportDir: join(root, "kept"),
      timeoutMs: 30_000,
      app: null,
      sandbox: null,
    }),
  );
};

describe("the report", () => {
  test("a run whose every selected test is quarantined (a fix card's own run) has a result, not 'no tests'", async () => {
    const quarantinedOnly = (status: "passed" | "failed") => ({
      schemaVersion: "report-1",
      quarantine: [{ name: Q_WOBBLY, reason: MAIN_REASON, source: "auto", status }],
      run: {
        durationMs: 1,
        results: [{ titlePath: ["drag", "drops the card"], file: "phase-5-review.spec.ts", status, selected: false, quarantined: true }],
        summary: { selected: 0, passed: 0, failed: 0, flaky: 0 },
      },
    });
    for (const status of ["passed", "failed"] as const) {
      const outcome = await suiteWith(quarantinedOnly(status));
      expect(outcome.kind).toBe("passed");
      if (outcome.kind === "error") return;
      expect(outcome.report.quarantine?.map((q) => q.status)).toEqual([status]);
    }
    // Nothing ran at all (the quarantined test was not run either): still "no tests".
    const none = await suiteWith({
      schemaVersion: "report-1",
      quarantine: [{ name: Q_WOBBLY, reason: MAIN_REASON, status: "not-run" }],
      run: { durationMs: 1, results: [], summary: { selected: 0, passed: 0, failed: 0, flaky: 0 } },
    });
    expect(none.kind).toBe("error");
  });

  test("the run's quarantine list, with reasons and how each did, is kept in the report; a quarantined failure is not a failure", async () => {
    const root = runs.root("quarantine-report-");
    const worktree = join(root, "wt");
    mkdirSync(worktree, { recursive: true });
    const doc = {
      schemaVersion: "report-1",
      quarantine: [
        { name: Q_WOBBLY, reason: MAIN_REASON, since: "2026-12-13", source: "auto", runIds: ["n1"], status: "failed" },
        { name: "phase-6.spec.ts › x", reason: "flaky in card runs", source: "file", status: "not-run" },
        { name: "bad", reason: "x", status: "weird" },
      ],
      run: {
        durationMs: 1,
        results: [
          { titlePath: ["drag", "drops the card"], file: "phase-5-review.spec.ts", status: "failed", selected: false, quarantined: true },
          { titlePath: ["ok"], file: "phase-1.spec.ts", status: "passed" },
        ],
        summary: { selected: 1, passed: 1, failed: 0, flaky: 0 },
      },
    };
    const script = join(root, "suite.cjs");
    writeFileSync(
      script,
      `${runs.guard()}
const fs = require("node:fs"); const path = require("node:path");
const out = process.argv[process.argv.indexOf("--output") + 1];
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "report.json"), ${JSON.stringify(JSON.stringify(doc))});
process.exit(0);`,
    );
    const outcome = await runs.run(
      runSuite({
        cwd: worktree,
        command: `'${process.execPath}' '${script}'`,
        outputRel: ".aftermath/e2e/run",
        reportDir: join(root, "kept"),
        timeoutMs: 30_000,
        app: null,
        sandbox: null,
      }),
    );
    expect(outcome.kind).toBe("passed");
    if (outcome.kind === "error") return;
    expect(outcome.report.failed).toBe(0);
    expect(outcome.report.failures).toEqual([]);
    expect(outcome.report.quarantine).toEqual([
      { name: Q_WOBBLY, reason: MAIN_REASON, since: "2026-12-13", source: "auto", runIds: ["n1"], status: "failed" },
      { name: "phase-6.spec.ts › x", reason: "flaky in card runs", source: "file", status: "not-run" },
    ]);
  });
});
