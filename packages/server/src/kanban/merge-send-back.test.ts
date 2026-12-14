import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import * as CardActivity from "../db/card-activity.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Worktrees from "../db/worktrees.js";
import { boardMetrics } from "../db/card-metrics.js";
import { mergeSendBackWrite } from "./engine.js";
import { mergeConflictResolveLine, ROUNDS_CATCH_UP_RETRY_LINE } from "./pipeline.js";
import { conflictNote } from "./merge-queue.js";

/**
 * C3 §2 step 5, §2a: the engine's send-back of a card in Done (`mergeSendBackWrite`, the writes
 * `KanbanEngine.mergeSendBack` makes under the project lock before it starts the fix run).
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const boot = <A>(body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "merge-send-back-"));
  dirs.push(dir);
  return Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      yield* Cards.insert({
        id: "card-1",
        projectId: project.id,
        column: "merge",
        rank: "a0",
        title: "t",
        description: "",
        agent: "claude",
        model: "m",
        permissionMode: "auto",
        accountId: "claude-default",
      });
      yield* Worktrees.insert({
        id: "wt-1",
        projectId: project.id,
        cardId: "card-1",
        threadId: null,
        path: join(dir, "proj", ".aftermath", "worktrees", "t"),
        branch: "aftermath/t",
        baseRef: "refs/heads/main",
        baseSha: "a".repeat(40),
        baseDirty: false,
        state: "active",
      });
      yield* Cards.enqueueMerge("card-1", "pipeline");
      yield* Cards.setMerge("card-1", { state: "merging", reason: null });
      return yield* body;
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};

const card = () => Cards.get("card-1").pipe(Effect.map(Option.getOrThrow));
const lines = () => CardActivity.list("card-1", 20).pipe(Effect.map((rows) => rows.map((r) => r.text)));
const M = "b".repeat(40);
const note = conflictNote("main", ["shared.txt"]);

test("a conflict: In progress, merge state conflict (kept after the move), base_sha = M, no round counted (2026-12-12), a fix run's prompt", async () => {
  await boot(
    Effect.gen(function* () {
      const before = yield* card();
      const fix = yield* mergeSendBackWrite(before, { kind: "conflict", note, baseSha: M }, { autoPipeline: true, autoRounds: 3 });
      expect(fix?.round).toBeNull();
      expect(fix?.report.verdict).toBe("changes");
      expect(fix?.report.findings).toEqual([{ severity: "blocker", text: note }]);
      const after = yield* card();
      expect(after.column).toBe("in_progress");
      expect(after.mergeState).toBe("conflict");
      expect(after.mergeReason).toBe(note);
      expect(after.autoRounds).toBe(0);
      expect(after.attention).toBeNull();
      expect(Option.getOrThrow(yield* Worktrees.byCard("card-1")).baseSha).toBe(M);
      expect(yield* lines()).toContain(mergeConflictResolveLine(M));
    }),
  );
});

test("a failed check: base_sha kept, state failed with the check, the round counted", async () => {
  await boot(
    Effect.gen(function* () {
      const fix = yield* mergeSendBackWrite(
        yield* card(),
        { kind: "check-failed", note: "Merge check failed: npx vp run -r typecheck (exit 2)", check: "npx vp run -r typecheck" },
        { autoPipeline: true, autoRounds: 3 },
      );
      expect(fix?.round).toBe(1);
      const after = yield* card();
      expect(after.column).toBe("in_progress");
      expect(after.mergeState).toBe("failed");
      expect(after.mergeReason).toBe("npx vp run -r typecheck");
      expect(after.autoRounds).toBe(1);
      expect(Option.getOrThrow(yield* Worktrees.byCard("card-1")).baseSha).toBe("a".repeat(40));
      expect(yield* lines()).toContain("Merge check failed → fix run 1/3");
    }),
  );
});

test("rounds exhausted: a conflict still gets its resolve run (no round); a failed check waits with rounds-exhausted", async () => {
  await boot(
    Effect.gen(function* () {
      yield* Cards.setAutoRounds("card-1", 3);
      const fix = yield* mergeSendBackWrite(yield* card(), { kind: "conflict", note, baseSha: M }, { autoPipeline: true, autoRounds: 3 });
      expect(fix?.round).toBeNull();
      expect((yield* card()).autoRounds).toBe(3);
    }),
  );
  await boot(
    Effect.gen(function* () {
      yield* Cards.setAutoRounds("card-1", 3);
      const failed = { kind: "check-failed", note: "Merge check failed: x (exit 1)", check: "x" } as const;
      const fix = yield* mergeSendBackWrite(yield* card(), failed, { autoPipeline: true, autoRounds: 3 });
      expect(fix).toBeNull();
      const after = yield* card();
      expect(after.column).toBe("in_progress");
      expect(after.attention).toBe("rounds-exhausted");
      expect(after.lastError).toBe(failed.note);
      expect(after.autoRounds).toBe(3);
    }),
  );
});

test("merge conflicts again and again: two resolve runs since the owner last acted, then the owner", async () => {
  await boot(
    Effect.gen(function* () {
      const conflict = { kind: "conflict", note, baseSha: M } as const;
      for (let i = 0; i < 2; i++) {
        yield* Cards.setMerge("card-1", { state: "merging", reason: null });
        expect((yield* mergeSendBackWrite(yield* card(), conflict, { autoPipeline: true, autoRounds: 3 }))?.round).toBeNull();
      }
      yield* Cards.setMerge("card-1", { state: "merging", reason: null });
      expect(yield* mergeSendBackWrite(yield* card(), conflict, { autoPipeline: true, autoRounds: 3 })).toBeNull();
      const after = yield* card();
      expect(after.attention).toBe("failed");
      expect(after.lastError).toBe(note);
      expect(after.autoRounds).toBe(0);
      // The owner acts: the steward has fresh tries.
      yield* CardActivity.add("card-1", "Moved to Merge by the owner");
      yield* Cards.setMerge("card-1", { state: "merging", reason: null });
      expect((yield* mergeSendBackWrite(yield* card(), conflict, { autoPipeline: true, autoRounds: 3 }))?.round).toBeNull();
    }),
  );
});

test("resolve runs that worked: a later conflict on a newer main commit still gets its resolve run (tries count per main commit)", async () => {
  await boot(
    Effect.gen(function* () {
      for (const sha of ["b", "c", "d"]) {
        yield* Cards.setMerge("card-1", { state: "merging", reason: null });
        const fix = yield* mergeSendBackWrite(yield* card(), { kind: "conflict", note, baseSha: sha.repeat(40) }, { autoPipeline: true, autoRounds: 3 });
        expect(fix?.round).toBeNull();
      }
      expect((yield* card()).attention).toBeNull();
    }),
  );
});

test("rounds that all went on main conflicts: given back once, the fix goes on; the second time the card waits", async () => {
  await boot(
    Effect.gen(function* () {
      for (const r of [1, 2, 3]) yield* CardActivity.add("card-1", `Merge conflict → fix run ${r}/3`);
      yield* Cards.setAutoRounds("card-1", 3);
      const failed = { kind: "check-failed", note: "Merge check failed: x (exit 1)", check: "x" } as const;
      const fix = yield* mergeSendBackWrite(yield* card(), failed, { autoPipeline: true, autoRounds: 3 });
      expect(fix?.round).toBe(1);
      expect((yield* card()).autoRounds).toBe(1);
      expect(yield* lines()).toContain(ROUNDS_CATCH_UP_RETRY_LINE);
      // Metrics: the retry is an automatic action, a stall the owner never acted on.
      const metrics = yield* boardMetrics((yield* card()).projectId, null);
      const stall = metrics.cards.find((c) => c.cardId === "card-1")?.stalls.find((s) => s.reason === "rounds-catch-up");
      expect(stall).toMatchObject({ ownerActed: false });
      // Once: spent again, the card waits for the owner.
      yield* Cards.setMerge("card-1", { state: "merging", reason: null });
      yield* Cards.setAutoRounds("card-1", 3);
      const again = yield* mergeSendBackWrite(yield* card(), failed, { autoPipeline: true, autoRounds: 3 });
      expect(again).toBeNull();
      expect((yield* card()).attention).toBe("rounds-exhausted");
    }),
  );
});

test("rounds spent on the card's own failures: no retry", async () => {
  await boot(
    Effect.gen(function* () {
      yield* CardActivity.add("card-1", "Merge conflict → fix run 1/3");
      yield* CardActivity.add("card-1", "Tests failed → fix run 2/3");
      yield* CardActivity.add("card-1", "Review requested changes → fix run 3/3");
      yield* Cards.setAutoRounds("card-1", 3);
      const failed = { kind: "check-failed", note: "Merge check failed: x (exit 1)", check: "x" } as const;
      expect(yield* mergeSendBackWrite(yield* card(), failed, { autoPipeline: true, autoRounds: 3 })).toBeNull();
      expect(yield* lines()).not.toContain(ROUNDS_CATCH_UP_RETRY_LINE);
    }),
  );
});

test("the pipeline off: no fix run, no round spent, the note as a failed attention", async () => {
  await boot(
    Effect.gen(function* () {
      const fix = yield* mergeSendBackWrite(yield* card(), { kind: "conflict", note, baseSha: M }, { autoPipeline: false, autoRounds: 3 });
      expect(fix).toBeNull();
      const after = yield* card();
      expect(after.attention).toBe("failed");
      expect(after.lastError).toBe(note);
      expect(after.autoRounds).toBe(0);
      expect(after.mergeState).toBe("conflict");
      expect(yield* lines()).toContain("Merge conflict → back to In progress");
    }),
  );
});
