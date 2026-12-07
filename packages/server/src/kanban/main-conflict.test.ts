import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import * as CardRuns from "../db/card-runs.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import { conflictWaitMessage } from "../git/card-sync.js";
import { mainConflictWrite } from "./engine.js";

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
