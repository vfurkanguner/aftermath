import type { TestReport } from "@aftermath/contracts";
import { Deferred, Effect, Fiber, Semaphore } from "effect";
import { expect, test } from "vite-plus/test";
import { type BranchVsMain, failureVerdict, type MainTestResult, outcomeWithBaseline } from "./main-baseline.js";
import { type BoardMainCheckDeps, judgeAgainstMain, type MainRunResult, mainRunResults, needsBoardMainCheck } from "./main-check.js";
import type { SuiteOutcome } from "./test-run.js";

/*
 * AFT-592: ROV-2 (a project with its own e2e command) stopped on 5 tests it did not break. Its
 * command gives no adapter main check and no nightly ran, so main's baseline was empty and every
 * failure stopped the card. The board now runs main's suite at the card's merge base itself.
 */

const BASE = "c".repeat(40);
const RED = ["login.spec.ts › signs in", "paywall.spec.ts › shows offers"];

const report = (over: Partial<TestReport>): TestReport => ({ passed: 0, failed: 0, durationMs: 1, failures: [], ...over });
const failed = (names: ReadonlyArray<string>, passedAll: ReadonlyArray<string> = []): Extract<SuiteOutcome, { kind: "failed" }> => ({
  kind: "failed",
  report: report({ passed: passedAll.length, failed: names.length, failures: names.map((name) => ({ name, message: `${name} broke` })) }),
  passedAll,
});

/** The engine's seams over an in-memory baseline: main's results, the branch based on `BASE`. */
const world = (card: Extract<SuiteOutcome, { kind: "failed" }>, onMain: SuiteOutcome) => {
  const store = new Map<string, MainTestResult>();
  const branch: BranchVsMain = { holds: (sha) => sha === BASE, atOrAfterBase: (sha) => sha === BASE };
  const ran: Array<{ sha: string; tests: ReadonlyArray<string> }> = [];
  const notes: Array<string> = [];
  const checked = new Map<string, Set<string>>();
  const lock = Semaphore.makeUnsafe(1);
  const deps: BoardMainCheckDeps = {
    judge: () =>
      Effect.succeed({
        verdicts: card.report.failures.map((f) => failureVerdict(f.name, store.get(f.name), branch)),
        mergeBase: BASE,
      }),
    runOnMain: (sha, tests) =>
      Effect.sync(() => {
        ran.push({ sha, tests });
        return onMain;
      }),
    record: (sha, results: ReadonlyArray<MainRunResult>) =>
      Effect.sync(() => {
        for (const r of results) store.set(r.name, { ...r, sha, source: "main-check", at: "2026-12-19T00:00:00.000Z" });
      }),
    serialize: (_sha, effect) => Semaphore.withPermit(lock, effect),
    checked: (sha) => checked.get(sha) ?? new Set(),
    markChecked: (sha, tests) => {
      const names = checked.get(sha) ?? new Set<string>();
      for (const t of tests) names.add(t);
      checked.set(sha, names);
    },
    note: (line) => Effect.sync(() => void notes.push(line)),
  };
  return { deps, ran, notes, store };
};

const judged = (card: Extract<SuiteOutcome, { kind: "failed" }>, w: ReturnType<typeof world>, unsandboxed = true) =>
  Effect.runSync(
    judgeAgainstMain(w.deps, { adapterChecked: false, unsandboxed }).pipe(Effect.map((b) => outcomeWithBaseline(card, b.verdicts))),
  );

test("AFT-592: a card of a project with its own e2e command whose only failures are red on main moves on, those listed", () => {
  const card = failed(RED, ["home.spec.ts › loads"]);
  const w = world(card, failed(RED, ["home.spec.ts › loads"]));
  const out = judged(card, w);
  expect(out.kind).toBe("passed");
  expect(out.kind !== "error" && out.report.failures).toEqual([]);
  expect(out.kind !== "error" && out.report.preExisting?.map((f) => f.name)).toEqual(RED);
  // Main's suite ran once, at the card's merge base, told the failed tests; its results recorded.
  expect(w.ran).toEqual([{ sha: BASE, tests: RED }]);
  expect(w.store.get(RED[0]!)?.failed).toBe(true);
  expect(w.store.get("home.spec.ts › loads")?.failed).toBe(false);
  expect(w.notes).toHaveLength(1);
});

test("AFT-592: only new failures stop the card: one that passes on main is the card's own", () => {
  const own = "checkout.spec.ts › pays";
  const card = failed([...RED, own]);
  const w = world(card, failed(RED, [own]));
  const out = judged(card, w);
  expect(out.kind).toBe("failed");
  expect(out.kind !== "error" && out.report.failures.map((f) => f.name)).toEqual([own]);
  expect(out.kind !== "error" && out.report.preExisting?.map((f) => f.name)).toEqual(RED);
});

test("AFT-592: main's suite runs once per main commit, never for a sandboxed suite or an adapter that checked main", () => {
  const card = failed(RED);
  // Main's run finished but told nothing (its tree failed everything): not run again.
  const w = world(card, failed([...RED, "home.spec.ts › loads", "nav.spec.ts › opens"]));
  expect(judged(card, w).kind).toBe("failed");
  expect(judged(card, w).kind).toBe("failed");
  expect(w.ran).toHaveLength(1);
  const sandboxed = world(card, failed(RED));
  expect(judged(card, sandboxed, false).kind).toBe("failed");
  expect(sandboxed.ran).toHaveLength(0);
  const unknown = [{ kind: "unknown" as const, name: RED[0]! }];
  expect(needsBoardMainCheck({ verdicts: unknown, mergeBase: BASE, adapterChecked: true, unsandboxed: true })).toBe(false);
  expect(needsBoardMainCheck({ verdicts: unknown, mergeBase: null, adapterChecked: false, unsandboxed: true })).toBe(false);
  expect(needsBoardMainCheck({ verdicts: unknown, mergeBase: BASE, adapterChecked: false, unsandboxed: true })).toBe(true);
});

test("AFT-613: a main run that did not finish (an error, a timeout) marks nothing: the next card checks again", () => {
  const card = failed(RED);
  const w = world(card, { kind: "error", message: "no deps" });
  expect(judged(card, w).kind).toBe("failed");
  expect(judged(card, w).kind).toBe("failed");
  expect(w.ran).toHaveLength(2);
});

test("AFT-613: a run narrowed to one card's failures says nothing of another card's: those are checked", () => {
  const other = "checkout.spec.ts › pays";
  const a = failed([RED[0]!], ["home.spec.ts › loads"]);
  const w = world(a, failed([RED[0]!], ["home.spec.ts › loads"]));
  expect(judged(a, w).kind).toBe("passed");
  // Card B on the same base fails another test that main's narrowed run never ran.
  const b = failed([other]);
  const wb = world(b, failed([other], ["home.spec.ts › loads"]));
  const shared = { ...wb.deps, checked: w.deps.checked, markChecked: w.deps.markChecked, serialize: w.deps.serialize };
  const out = Effect.runSync(
    judgeAgainstMain(shared, { adapterChecked: false, unsandboxed: true }).pipe(Effect.map((v) => outcomeWithBaseline(b, v.verdicts))),
  );
  expect(wb.ran).toEqual([{ sha: BASE, tests: [other] }]);
  expect(out.kind).toBe("passed");
});

test("AFT-613: two cards on one base failing together: the second waits for main's run and reads its results", async () => {
  const card = failed(RED, ["home.spec.ts › loads"]);
  const w = world(card, failed(RED, ["home.spec.ts › loads"]));
  const gate = Effect.runSync(Deferred.make<void>());
  const slow: BoardMainCheckDeps = {
    ...w.deps,
    runOnMain: (sha, tests) => Deferred.await(gate).pipe(Effect.andThen(w.deps.runOnMain(sha, tests))),
  };
  const judge = judgeAgainstMain(slow, { adapterChecked: false, unsandboxed: true }).pipe(
    Effect.map((v) => outcomeWithBaseline(card, v.verdicts)),
  );
  const outs = await Effect.runPromise(
    Effect.gen(function* () {
      const a = yield* Effect.forkChild(judge);
      const b = yield* Effect.forkChild(judge);
      yield* Effect.sleep("20 millis");
      yield* Deferred.succeed(gate, undefined);
      return [yield* Fiber.join(a), yield* Fiber.join(b)];
    }),
  );
  expect(outs.map((o) => o.kind)).toEqual(["passed", "passed"]);
  expect(w.ran).toHaveLength(1);
});

test("AFT-592: main's results: every failure and every pass; an incomplete or empty run tells nothing", () => {
  expect(mainRunResults(failed(["a"], ["b", "a"]), ["a"])).toEqual([
    { name: "a", failed: true, message: expect.any(String) },
    { name: "b", failed: false },
  ]);
  expect(mainRunResults({ kind: "incomplete", report: report({}), message: "stopped" }, ["a"])).toBeNull();
  expect(mainRunResults({ kind: "passed", report: report({}) }, ["a"])).toBeNull();
  // A run narrowed to the card's failed tests that fails them all: main is red, and it counts.
  expect(mainRunResults(failed(["a"]), ["a"])).toEqual([{ name: "a", failed: true, message: expect.any(String) }]);
});

test("AFT-592 review: a main tree that failed everything tells nothing; the card's failures stand", () => {
  // Main's setup broke: nothing passed and tests beyond the card's failed too.
  expect(mainRunResults(failed(["a", "b", "c"]), ["a"])).toBeNull();
  expect(mainRunResults({ ...failed(["a"]), report: report({ failed: 9, failures: [{ name: "a", message: "x" }], failuresOmitted: 8 }) }, ["a"])).toBeNull();
  const card = failed(RED);
  const w = world(card, failed([...RED, "home.spec.ts › loads", "nav.spec.ts › opens"]));
  const out = judged(card, w);
  expect(out.kind).toBe("failed");
  expect(w.store.size).toBe(0);
  expect(w.notes[0]).toContain("gave no results");
});
