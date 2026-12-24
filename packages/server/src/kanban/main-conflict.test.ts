import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import * as CardActivity from "../db/card-activity.js";
import { boardMetrics } from "../db/card-metrics.js";
import * as CardRuns from "../db/card-runs.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import { conflictWaitMessage } from "../git/card-sync.js";
import { mainConflictStewardWrite, mainConflictWrite } from "./engine.js";
import {
  MAIN_CONFLICT_RESOLVE_TRIES,
  mainConflictReport,
  mainConflictStep,
  mainConflictStewardLine,
  resolveRunReport,
  stewardTries,
} from "./pipeline.js";

/**
 * 2026-12-07: a Review or Test run whose card cannot take main cleanly (`mainConflictWrite`, the
 * writes the engine's `stopAtMainConflict` makes under the project lock; `settle` then forgets the
 * run, which gives its test slot back).
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const boot = <A>(column: "review" | "test", state: "pending" | "queued", body: Effect.Effect<A, unknown, SqlClient.SqlClient>) => {
  const dir = mkdtempSync(join(tmpdir(), "main-conflict-"));
  dirs.push(dir);
  return Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      yield* Cards.insert({
        id: "card-1",
        projectId: project.id,
        column,
        rank: "a0",
        title: "t",
        description: "",
        agent: "claude",
        model: "m",
        permissionMode: "auto",
        accountId: "claude-default",
      });
      yield* CardRuns.insert({
        id: "run-1",
        cardId: "card-1",
        kind: column === "review" ? "review" : "test",
        state,
        fromColumn: "in_progress",
        fromRank: "a0",
        titleSnapshot: "t",
        descriptionSnapshot: "",
        contentRev: 0,
      });
      return yield* body;
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};

const message = conflictWaitMessage("main");

for (const column of ["review", "test"] as const) {
  test(`${column}: the run ends failed, never retried, and the card waits with main-conflict in its column`, async () => {
    await boot(
      column,
      "queued",
      Effect.gen(function* () {
        expect(yield* mainConflictWrite("run-1", "card-1", message, new Date().toISOString(), true)).toBe(true);
        const run = Option.getOrThrow(yield* CardRuns.get("run-1"));
        expect(run.state).toBe("failed");
        expect(run.failureClass).toBe("permanent");
        expect(run.error).toBe(message);
        const card = Option.getOrThrow(yield* Cards.get("card-1"));
        expect(card.column).toBe(column);
        expect(card.attention).toBe("main-conflict");
        expect(card.lastError).toBe(message);
      }),
    );
  });
}

describe("board steward: automatic resolve runs for a main conflict, no round spent", () => {
  test("the pipeline on, fewer tries than the limit for this main commit: a resolve run", () => {
    expect(mainConflictStep({ autoPipeline: true, tries: 0 })).toEqual({ kind: "resolve" });
    expect(mainConflictStep({ autoPipeline: true, tries: MAIN_CONFLICT_RESOLVE_TRIES - 1 })).toEqual({ kind: "resolve" });
  });
  test("the tries for this main commit used up, or the pipeline off: the owner", () => {
    expect(mainConflictStep({ autoPipeline: true, tries: MAIN_CONFLICT_RESOLVE_TRIES })).toEqual({ kind: "owner" });
    expect(mainConflictStep({ autoPipeline: false, tries: 0 })).toEqual({ kind: "owner" });
  });
  test("UI 15 (c5304651): a try that ended in a harness error, then the owner's move: the next conflict on the same main gets a run", () => {
    const line = mainConflictStewardLine("main", "9fee4b18".padEnd(40, "0"));
    const activity = [
      { text: "Moved to Code Review by Claude (thread “x”)" },
      { text: "Merging main into the card's branch conflicts." },
      { text: line },
      { text: "Harness error (Worktree dependencies: the harness could not install the dependencies) → no round spent, waiting for the owner" },
    ];
    // Before: one try on 9fee4b1 was enough to send the next conflict to the owner. Now one more is left.
    expect(stewardTries(activity, line)).toBe(1);
    expect(mainConflictStep({ autoPipeline: true, tries: stewardTries(activity, line) })).toEqual({ kind: "resolve" });
    // The owner's move gives the steward fresh tries.
    const after = [...activity, { text: line }, { text: "Moved to Code Review by Claude for the owner (thread “x”); automatic rounds reset" }];
    expect(stewardTries(after, line)).toBe(0);
    // Another main commit is another conflict: its own tries.
    expect(stewardTries(activity, mainConflictStewardLine("main", "a".repeat(40)))).toBe(0);
  });
  test("the marker line names main and its commit; the report tells the agent to merge that commit", () => {
    const sha = "b".repeat(40);
    expect(mainConflictStewardLine("main", sha)).toBe("Merging main (bbbbbbb) conflicts → automatic run to resolve it");
    const report = mainConflictReport("main", sha, message);
    expect(report.verdict).toBe("changes");
    expect(report.summary).toContain(`git merge ${sha}`);
    expect(report.findings).toEqual([{ severity: "blocker", text: message }]);
  });
  test("the resolve run whose update began the merge is told to finish it, never to run git merge (Harness 2026-12-15)", () => {
    const sha = "b".repeat(40);
    const stored = mainConflictReport("main", sha, message);
    // The run's update began the merge outside the sandbox: the report agrees with its note.
    const begun = resolveRunReport(stored, { kind: "conflict", main: "main", mainSha: sha, started: true });
    expect(begun.summary).not.toContain("git merge");
    expect(begun.summary).toContain("Aftermath has already begun");
    expect(begun.summary).toContain("`git status`");
    expect(begun.summary).toContain("`git add`");
    expect(begun.summary).toContain("`git commit --no-edit`");
    expect(begun.verdict).toBe("changes");
    expect(begun.findings).toEqual([{ severity: "blocker", text: message }]);
    // No merge begun: the run merges main itself, as before.
    for (const update of [
      { kind: "conflict", main: "main", mainSha: sha },
      { kind: "up-to-date" },
      { kind: "skipped", reason: "timed out" },
    ] as const) {
      expect(resolveRunReport(stored, update)).toEqual(stored);
    }
    // Any other fix report is left alone.
    const other = { verdict: "changes", summary: "Fix the bug.", findings: [] } as const;
    expect(resolveRunReport(other, { kind: "conflict", main: "main", mainSha: sha, started: true })).toEqual(other);
  });

  for (const column of ["review", "test"] as const) {
    test(`${column}: the writes: card to In progress, no round counted, marker line; Metrics shows the stall, owner acted: no`, async () => {
      const line = mainConflictStewardLine("main", "c".repeat(40));
      await boot(
        column,
        "queued",
        Effect.gen(function* () {
          yield* Cards.setAutoRounds("card-1", 2);
          yield* mainConflictWrite("run-1", "card-1", message, new Date().toISOString(), true);
          const card = Option.getOrThrow(yield* Cards.get("card-1"));
          yield* mainConflictStewardWrite(card, line);
          const after = Option.getOrThrow(yield* Cards.get("card-1"));
          expect(after.column).toBe("in_progress");
          expect(after.autoRounds).toBe(2);
          expect(yield* CardActivity.hasLine("card-1", line)).toBe(true);
          // The resolve run's insert clears the attention (`insertLive`): the stall ends with no owner action.
          yield* Cards.setAttention("card-1", null, null);
          const metrics = yield* boardMetrics(after.projectId, null);
          const stalls = metrics.cards.find((c) => c.cardId === "card-1")?.stalls ?? [];
          const stall = stalls.find((s) => s.reason === "main-conflict");
          expect(stall).toBeDefined();
          expect(stall?.clearedAt).not.toBeNull();
          expect(stall?.ownerActed).toBe(false);
        }),
      );
    });
  }
});

test("a run that is no longer waiting: nothing is written", async () => {
  await boot(
    "review",
    "pending",
    Effect.gen(function* () {
      yield* CardRuns.setState("run-1", "pending", "cancelled", { endedAt: new Date().toISOString() });
      expect(yield* mainConflictWrite("run-1", "card-1", message, new Date().toISOString(), true)).toBe(false);
      expect(Option.getOrThrow(yield* Cards.get("card-1")).attention).toBeNull();
    }),
  );
});
