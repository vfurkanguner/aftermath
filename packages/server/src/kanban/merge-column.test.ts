import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOARD_COLUMNS, type BoardColumn, MERGE_AUTO_KEY_PREFIX } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import * as CardActivity from "../db/card-activity.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import * as ThreadMoves from "../db/thread-moves.js";
import * as Threads from "../db/threads.js";
import { projectKey } from "./e2e-config.js";
import {
  enqueueOnMerge,
  landingColumn,
  landingStillHolds,
  landMergedWrite,
  MERGE_CANCELLED_REASON,
  MERGE_THREAD_MOVING_REASON,
  mergeColumnInUse,
  NOTHING_TO_MERGE_LINE,
  ownerMergeWrite,
  parkRevertedWrite,
  placeHeadedDone,
} from "./engine.js";
import { moveChecks } from "./pipeline.js";
import { dependencySatisfied } from "./reachable.js";

/**
 * Owner decision 2026-12-07: a Merge column between Test and Done. Entering Merge is entering the
 * queue; Done means "on main" (only the harness moves a card there, once its merge landed); a
 * reverted card leaves Done; with no merge queue, Merge is passed through.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

let projectId = "";
const boot = <A>(column: BoardColumn, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "merge-column-"));
  dirs.push(dir);
  return Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      projectId = project.id;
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
      return yield* body;
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};

const card = () => Cards.get("card-1").pipe(Effect.map(Option.getOrThrow));
const lines = () => CardActivity.list("card-1", 20).pipe(Effect.map((rows) => rows.map((r) => r.text)));
const S = "c".repeat(40);

describe("the column", () => {
  test("Merge sits between Test and Done", () => {
    expect(BOARD_COLUMNS.slice(-3)).toEqual(["test", "merge", "done"]);
  });
  test("a move into Merge passes the same checks as one into Done (gates; an agent's needs the approval)", () => {
    expect(moveChecks({ toColumn: "merge", byAgent: true })).toEqual({ gates: true, approval: true });
    expect(moveChecks({ toColumn: "merge", byAgent: false })).toEqual({ gates: true, approval: false });
  });
});

describe("landingColumn: every route into Done goes through Merge", () => {
  test("the queue in use: Done becomes Merge; the other columns are kept", () => {
    expect(landingColumn("done", true, "test")).toBe("merge");
    expect(landingColumn("done", true, "in_progress")).toBe("merge");
    expect(landingColumn("merge", true, "review")).toBe("merge");
    for (const c of ["backlog", "todo", "in_progress", "review", "test"] as const) expect(landingColumn(c, true, "done")).toBe(c);
  });
  test("a reorder within Done stays in Done (a merged card is never pulled back into the queue)", () => {
    expect(landingColumn("done", true, "done")).toBe("done");
    expect(landingColumn("done", false, "done")).toBe("done");
    // A card left in Merge when the queue went off can still be reordered there.
    expect(landingColumn("merge", false, "merge")).toBe("merge");
  });
  test("a merged card (on main) moved to Merge or Done lands in Done: never stuck in Merge", () => {
    expect(landingColumn("merge", true, "done", true)).toBe("done");
    expect(landingColumn("done", true, "done", true)).toBe("done");
    // Left in Merge with its merge landed (a restart between the merge and its move): out to Done.
    expect(landingColumn("done", true, "merge", true)).toBe("done");
    expect(landingColumn("merge", true, "merge", true)).toBe("done");
    // Back to work stays back to work.
    expect(landingColumn("in_progress", true, "done", true)).toBe("in_progress");
    // Not merged: Done → Merge is a request to be queued.
    expect(landingColumn("merge", true, "done", false)).toBe("merge");
  });
  test("no merge queue (pipeline off): Merge is passed through, Done works as before", () => {
    expect(landingColumn("done", false, "test")).toBe("done");
    expect(landingColumn("merge", false, "test")).toBe("done");
    expect(landingColumn("review", false, "test")).toBe("review");
  });
  test("the landing is checked again under the lock: a card the queue landed meanwhile is not pulled back into Merge", () => {
    // Read before the lock: in Merge, queued. The owner's drag to Done is a reorder within Merge.
    const decided = landingColumn("done", true, "merge", false);
    expect(decided).toBe("merge");
    // Under the lock: the queue landed it in Done (merged). Moving it to Merge would be wrong.
    expect(landingStillHolds("done", true, decided, { column: "done", mergeState: "merged" })).toBe(false);
    // Nothing changed in between: the landing holds.
    expect(landingStillHolds("done", true, decided, { column: "merge", mergeState: "queued" })).toBe(true);
    // Started over from the card as it is now, the drag is a reorder within Done.
    expect(landingColumn("done", true, "done", true)).toBe("done");
  });
  test("a merged card is never queued again (only once it went back to work)", async () => {
    await boot(
      "merge",
      Effect.gen(function* () {
        yield* Cards.setMerge("card-1", { state: "merged", reason: null, mergedSha: S });
        expect(yield* Cards.enqueueMerge("card-1", "owner")).toBe(false);
        expect((yield* card()).mergeState).toBe("merged");
      }),
    );
  });
  test("in use only with the worker running and merge.auto on (the default)", async () => {
    await boot(
      "test",
      Effect.gen(function* () {
        expect(yield* mergeColumnInUse(projectId, true)).toBe(true);
        expect(yield* mergeColumnInUse(projectId, false)).toBe(false);
        yield* Settings.set(projectKey(MERGE_AUTO_KEY_PREFIX, projectId), "false");
        expect(yield* mergeColumnInUse(projectId, true)).toBe(false);
      }),
    );
  });
});

describe("the pipeline's route into Done (a passed suite)", () => {
  test("the queue in use: into Merge, queued as the pipeline's", async () => {
    await boot(
      "test",
      Effect.gen(function* () {
        expect(yield* placeHeadedDone(yield* card(), "pipeline", true)).toBe("merge");
        expect(yield* card()).toMatchObject({ column: "merge", mergeState: "queued", mergeQueuedBy: "pipeline" });
      }),
    );
  });
  test("risk policy: a strict change held for the owner waits in Merge, not queued (its Merge offered)", async () => {
    await boot(
      "test",
      Effect.gen(function* () {
        expect(yield* placeHeadedDone(yield* card(), "pipeline", true, true)).toBe("merge");
        expect(yield* card()).toMatchObject({ column: "merge", mergeState: null });
        // The owner's Merge takes it into the queue.
        expect(yield* ownerMergeWrite("card-1")).toBeNull();
        expect(yield* card()).toMatchObject({ column: "merge", mergeState: "queued", mergeQueuedBy: "owner" });
      }),
    );
  });
  test("risk policy: a held strict change is never queued by an agent's move or an Undo, only by the owner", async () => {
    await boot(
      "merge",
      Effect.gen(function* () {
        yield* Cards.setRisk("card-1", JSON.stringify({ level: "strict", reasons: ["auth"], ownerApproval: true }));
        yield* enqueueOnMerge(yield* card(), "pipeline");
        expect(yield* card()).toMatchObject({ column: "merge", mergeState: null });
        yield* enqueueOnMerge(yield* card(), "owner");
        expect(yield* card()).toMatchObject({ mergeState: "queued", mergeQueuedBy: "owner" });
      }),
    );
  });
  test("risk policy: a strict change without the owner's approval rule is queued as before", async () => {
    await boot(
      "merge",
      Effect.gen(function* () {
        yield* Cards.setRisk("card-1", JSON.stringify({ level: "strict", reasons: ["auth"], ownerApproval: false }));
        yield* enqueueOnMerge(yield* card(), "pipeline");
        expect(yield* card()).toMatchObject({ mergeState: "queued", mergeQueuedBy: "pipeline" });
      }),
    );
  });
  test("no merge queue: straight to Done, never queued", async () => {
    await boot(
      "test",
      Effect.gen(function* () {
        expect(yield* placeHeadedDone(yield* card(), "pipeline", false)).toBe("done");
        expect(yield* card()).toMatchObject({ column: "done", mergeState: null });
      }),
    );
  });
});

describe("Done only after the merge", () => {
  test("a card in Merge that is not merged yet never lands", async () => {
    await boot(
      "merge",
      Effect.gen(function* () {
        yield* enqueueOnMerge(yield* card(), "owner");
        expect(yield* landMergedWrite("card-1", "merged")).toBe(false);
        yield* Cards.setMerge("card-1", { state: "merging", reason: "typecheck" });
        expect(yield* landMergedWrite("card-1", "merged")).toBe(false);
        expect((yield* card()).column).toBe("merge");
      }),
    );
  });
  test("merged with merged_sha set: into Done, the merge state kept (\"Merged as …\")", async () => {
    await boot(
      "merge",
      Effect.gen(function* () {
        yield* enqueueOnMerge(yield* card(), "pipeline");
        yield* Cards.setMerge("card-1", { state: "merged", reason: null, mergedSha: S });
        expect(yield* landMergedWrite("card-1", "merged")).toBe(true);
        expect(yield* card()).toMatchObject({ column: "done", mergeState: "merged", mergedSha: S });
      }),
    );
  });
  test("a card that left Merge meanwhile is left alone", async () => {
    await boot(
      "in_progress",
      Effect.gen(function* () {
        yield* Cards.setMerge("card-1", { state: "merged", reason: null, mergedSha: S });
        expect(yield* landMergedWrite("card-1", "merged")).toBe(false);
        expect((yield* card()).column).toBe("in_progress");
      }),
    );
  });
  test("nothing to merge: into Done with no merge state, and the activity says why", async () => {
    await boot(
      "merge",
      Effect.gen(function* () {
        yield* enqueueOnMerge(yield* card(), "pipeline");
        expect(yield* landMergedWrite("card-1", "nothing")).toBe(true);
        expect(yield* card()).toMatchObject({ column: "done", mergeState: null, mergeQueuedAt: null });
        expect(yield* lines()).toContain(NOTHING_TO_MERGE_LINE);
      }),
    );
  });
});

describe("revert", () => {
  test("a reverted card in Done goes to Backlog, still reading Reverted", async () => {
    await boot(
      "done",
      Effect.gen(function* () {
        yield* Cards.setMerge("card-1", { state: "reverted", reason: null, mergedSha: S });
        expect(yield* parkRevertedWrite("card-1")).toBe(true);
        expect(yield* card()).toMatchObject({ column: "backlog", mergeState: "reverted", mergedSha: S });
      }),
    );
  });
  test("a card not reverted is left where it is", async () => {
    await boot(
      "done",
      Effect.gen(function* () {
        yield* Cards.setMerge("card-1", { state: "merged", reason: null, mergedSha: S });
        expect(yield* parkRevertedWrite("card-1")).toBe(false);
        expect((yield* card()).column).toBe("done");
      }),
    );
  });
});

describe("dependencies: met in Done, or in Merge once merged (AFT-564)", () => {
  const reachable = { worktree: { branch: "b", baseSha: "a".repeat(40) }, state: "reachable" as const };
  test("a dependency in Merge is met once its code is reachable (merged); not before; in Done it is", () => {
    expect(dependencySatisfied({ column: "merge", ...reachable }, true)).toBe(true);
    expect(dependencySatisfied({ column: "merge", worktree: reachable.worktree, state: "unreachable" }, true)).toBe(false);
    expect(dependencySatisfied({ column: "done", ...reachable }, true)).toBe(true);
  });
  test("the reachability check stays as a safety net: Done but unreachable is not met", () => {
    expect(dependencySatisfied({ column: "done", worktree: reachable.worktree, state: "unreachable" }, true)).toBe(false);
  });
});

describe("the owner's Merge (MergeCard)", () => {
  test("a Done card that passed Merge goes back into Merge, queued as the owner's", async () => {
    await boot(
      "done",
      Effect.gen(function* () {
        expect(yield* ownerMergeWrite("card-1")).toBeNull();
        expect(yield* card()).toMatchObject({ column: "merge", mergeState: "queued", mergeQueuedBy: "owner" });
      }),
    );
  });
  test("a cancelled Done card is refused with the reason, and stays in Done", async () => {
    await boot(
      "done",
      Effect.gen(function* () {
        yield* Cards.setAttention("card-1", "cancelled", "c");
        expect(yield* ownerMergeWrite("card-1")).toBe(MERGE_CANCELLED_REASON);
        expect(yield* card()).toMatchObject({ column: "done", mergeState: null });
      }),
    );
  });
  test("a card whose chat a thread move holds is refused and stays put", async () => {
    await boot(
      "done",
      Effect.gen(function* () {
        yield* Threads.insert({ id: "t-1", projectId, title: "c", agent: "claude", model: "m", permissionMode: "auto", accountId: "claude-default" });
        yield* Cards.setThread("card-1", "t-1");
        yield* ThreadMoves.setThreadMove("t-1", "moving", { name: "B", hostId: "host-B" });
        expect(yield* ownerMergeWrite("card-1")).toBe(MERGE_THREAD_MOVING_REASON);
        expect(yield* card()).toMatchObject({ column: "done", mergeState: null });
        expect([...(yield* ThreadMoves.frozenThreadIds())]).toEqual(["t-1"]);
        // Once the move ended (aborted here), the Merge goes through.
        yield* ThreadMoves.setThreadMove("t-1", null, null);
        expect(yield* ThreadMoves.isFrozen("t-1")).toBe(false);
        expect(yield* ownerMergeWrite("card-1")).toBeNull();
      }),
    );
  });
  test("a merged card is refused and stays in Done", async () => {
    await boot(
      "done",
      Effect.gen(function* () {
        yield* Cards.setMerge("card-1", { state: "merged", reason: null, mergedSha: S });
        expect(yield* ownerMergeWrite("card-1")).toBe("the card is already merged");
        expect((yield* card()).column).toBe("done");
      }),
    );
  });
});
