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
import { mainConflictReport, mainConflictStep, mainConflictStewardLine } from "./pipeline.js";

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

describe("board steward: one automatic run for a main conflict", () => {
  test("the pipeline on, a round left, this main commit not tried: a resolve run with the next round", () => {
    expect(mainConflictStep({ autoPipeline: true, tried: false, used: 0, limit: 3 })).toEqual({ kind: "resolve", round: 1 });
  });
  test("already tried for this main commit (its run did not resolve it): the owner", () => {
    expect(mainConflictStep({ autoPipeline: true, tried: true, used: 1, limit: 3 })).toEqual({ kind: "owner" });
  });
  test("pipeline off, or no round left: the owner", () => {
    expect(mainConflictStep({ autoPipeline: false, tried: false, used: 0, limit: 3 })).toEqual({ kind: "owner" });
    expect(mainConflictStep({ autoPipeline: true, tried: false, used: 3, limit: 3 })).toEqual({ kind: "owner" });
  });
  test("the marker line names main and its commit; the report tells the agent to merge that commit", () => {
    const sha = "b".repeat(40);
    expect(mainConflictStewardLine("main", sha)).toBe("Merging main (bbbbbbb) conflicts → automatic run to resolve it");
    const report = mainConflictReport("main", sha, message);
    expect(report.verdict).toBe("changes");
    expect(report.summary).toContain(`git merge ${sha}`);
    expect(report.findings).toEqual([{ severity: "blocker", text: message }]);
  });

  test("the writes: card to In progress, round counted, marker line; Metrics shows the stall, owner acted: no", async () => {
    const line = mainConflictStewardLine("main", "c".repeat(40));
    await boot(
      "review",
      "queued",
      Effect.gen(function* () {
        yield* mainConflictWrite("run-1", "card-1", message, new Date().toISOString(), true);
        const card = Option.getOrThrow(yield* Cards.get("card-1"));
        yield* mainConflictStewardWrite(card, 1, line);
        const after = Option.getOrThrow(yield* Cards.get("card-1"));
        expect(after.column).toBe("in_progress");
        expect(after.autoRounds).toBe(1);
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
