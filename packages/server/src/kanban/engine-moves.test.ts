import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BoardColumnDef, defaultBoardColumns } from "@aftermath/contracts";
import { Deferred, Effect, Fiber, Layer, Option } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { AccountService } from "../accounts/account-service.js";
import { ChatService } from "../chat/chat-service.js";
import { ThreadHub } from "../chat/hub.js";
import * as CardActivity from "../db/card-activity.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import {
  ARCHIVED_MOVE_COPY,
  archiveWrite,
  closeMergedRefusedCopy,
  KanbanEngine,
  kanbanEngineLayer,
  landMergedWrite,
  MERGE_TO_DONE_REFUSED_COPY,
} from "./engine.js";
import { GOAL_MOVE_REFUSED } from "./goals.js";

/*
 * Follow-ups E (2026-12-08): the engine's own `move`, not only its pure helpers. The engine runs on
 * a real database; its chat, accounts and thread hub are stubs whose every call does nothing (no
 * test here starts a run: the moves are between columns that start none).
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A service whose every method returns a no-op Effect (or `idle` for a thread's status). */
const stub = <T>(overrides: Record<string, unknown> = {}): T =>
  new Proxy(overrides, {
    get: (target, key) => {
      if (key in target) return target[key as string];
      if (key === "then") return undefined;
      if (key === "status") return () => "idle";
      return () => Effect.void;
    },
  }) as T;

const services = Layer.mergeAll(
  Layer.succeed(ChatService, stub<ChatService["Service"]>()),
  Layer.succeed(AccountService, stub<AccountService["Service"]>()),
  Layer.succeed(ThreadHub, stub<ThreadHub["Service"]>()),
);

/** One project with one card in `column`, the engine built over it, then `body`. */
export const withEngine = <A>(
  column: Cards.CardRow["column"],
  body: (engine: KanbanEngine["Service"], projectId: string) => Effect.Effect<A, unknown, SqlClient.SqlClient>,
): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "engine-moves-"));
  dirs.push(dir);
  mkdirSync(join(dir, "proj"));
  const db = dbLayer(dir);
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
      const engine = yield* Effect.gen(function* () {
        return yield* KanbanEngine;
      }).pipe(Effect.provide(kanbanEngineLayer({ dataDir: dir, pipelineDefault: false }).pipe(Layer.provide(services))));
      return yield* body(engine, project.id);
    }).pipe(Effect.provide(db), Effect.scoped, Effect.orDie),
  );
};

const card = () => Cards.get("card-1").pipe(Effect.map(Option.getOrThrow));

describe("an archived card leaves Backlog only by Restore", () => {
  test("the owner's move out of Backlog is refused; the card stays archived", async () => {
    await withEngine("backlog", (engine) =>
      Effect.gen(function* () {
        yield* archiveWrite("card-1", true);
        const err = yield* engine.move({ cardId: "card-1", toColumn: "todo", toIndex: 0, confirmInterrupt: false }).pipe(Effect.flip);
        expect(err).toMatchObject({ _tag: "CardInvalid", reason: "archived" });
        expect(yield* card()).toMatchObject({ column: "backlog", attention: "cancelled" });
      }),
    );
  });

  test("a move made for the owner from their chat is refused too", async () => {
    await withEngine("backlog", (engine) =>
      Effect.gen(function* () {
        yield* archiveWrite("card-1", true);
        const err = yield* engine
          .move({
            cardId: "card-1",
            toColumn: "in_progress",
            toIndex: 0,
            confirmInterrupt: false,
            agent: {
              expectFrom: "backlog",
              forOwner: true,
              stopsLive: true,
              callerThreadId: "t-owner",
              callerTurnId: "turn-1",
              caller: "local",
              depth: 0,
              label: "Claude",
            } as never,
          })
          .pipe(Effect.flip);
        expect(err).toMatchObject({ _tag: "AgentMoveRefused", message: ARCHIVED_MOVE_COPY });
        expect(yield* card()).toMatchObject({ column: "backlog", attention: "cancelled" });
      }),
    );
  });

  test("archiving a flagged card says in its activity which flag it cleared, and what it said", async () => {
    await withEngine("backlog", (engine) =>
      Effect.gen(function* () {
        yield* Cards.setAttention("card-1", "interrupted", "The run was interrupted");
        expect(yield* engine.archive("card-1", true)).toBe(true);
        expect((yield* card()).attention).toBe("cancelled");
        const lines = (yield* CardActivity.list("card-1", 10)).map((a) => a.text);
        expect(lines).toContain("Its earlier flag (interrupted) was cleared by the archive: The run was interrupted");
        // A card with no flag: nothing extra.
        expect(yield* engine.archive("card-1", false)).toBe(true);
        expect(yield* engine.archive("card-1", true)).toBe(true);
        const again = (yield* CardActivity.list("card-1", 10)).filter((a) => a.text.startsWith("Its earlier flag"));
        expect(again).toHaveLength(1);
      }),
    );
  });

  test("Goals: a goal is never moved out of Backlog, by the owner or an agent", async () => {
    await withEngine("backlog", (engine, projectId) =>
      Effect.gen(function* () {
        yield* Cards.insert({ id: "goal-1", projectId, column: "backlog", rank: "a1", title: "G", description: "", agent: "claude", model: "m", permissionMode: "auto", accountId: "claude-default", kind: "goal" });
        const owner = yield* engine.move({ cardId: "goal-1", toColumn: "todo", toIndex: 0, confirmInterrupt: false }).pipe(Effect.flip);
        expect(owner).toMatchObject({ _tag: "CardInvalid", reason: "goal" });
        const agent = yield* engine
          .move({
            cardId: "goal-1",
            toColumn: "in_progress",
            toIndex: 0,
            confirmInterrupt: false,
            agent: { expectFrom: "backlog", forOwner: true, stopsLive: true, callerThreadId: "t-owner", callerTurnId: "turn-1", caller: "local", depth: 0, label: "Claude" } as never,
          })
          .pipe(Effect.flip);
        expect(agent).toMatchObject({ _tag: "AgentMoveRefused", message: GOAL_MOVE_REFUSED });
        expect(Option.getOrThrow(yield* Cards.get("goal-1")).column).toBe("backlog");
      }),
    );
  });

  test("a reorder within Backlog keeps it archived; after Restore it moves", async () => {
    await withEngine("backlog", (engine) =>
      Effect.gen(function* () {
        yield* archiveWrite("card-1", true);
        yield* engine.move({ cardId: "card-1", toColumn: "backlog", toIndex: 0, confirmInterrupt: false });
        expect((yield* card()).attention).toBe("cancelled");
        expect(yield* archiveWrite("card-1", false)).toBe("restored");
        yield* engine.move({ cardId: "card-1", toColumn: "todo", toIndex: 0, confirmInterrupt: false });
        expect(yield* card()).toMatchObject({ column: "todo", attention: null });
      }),
    );
  });
});

describe("Follow-ups A: the queue lands the card Merge → Done while the owner's drag waits for the lock", () => {
  test("the drag to Done leaves the card in Done, merged (never pulled back into Merge)", async () => {
    await withEngine("merge", (engine, projectId) =>
      Effect.gen(function* () {
        // The merge queue is in use: hooks set, auto-merge on by default.
        engine.setMergeHooks({ kick: () => Effect.void, revert: () => Effect.die("unused") });
        yield* Cards.enqueueMerge("card-1", "pipeline");
        const locked = yield* Deferred.make<void>();
        // The queue's landing, under the project lock: it holds the lock while the drag reads the
        // card (still in Merge, not merged) and then waits for it.
        const queue = yield* Effect.forkChild(
          engine.withProject(
            projectId,
            Effect.gen(function* () {
              yield* Deferred.succeed(locked, undefined);
              yield* Effect.sleep("300 millis");
              const now = Option.getOrThrow(yield* Cards.get("card-1"));
              yield* Cards.move("card-1", "done", now.rank);
              yield* Cards.setMerge("card-1", { state: "merged", reason: null, mergedSha: "c".repeat(40) });
            }),
          ),
        );
        yield* Deferred.await(locked);
        // The owner's drag to Done: with the queue in use it lands in Merge (as read before the lock).
        yield* engine.move({ cardId: "card-1", toColumn: "done", toIndex: 0, confirmInterrupt: false });
        yield* Fiber.join(queue);
        expect(yield* card()).toMatchObject({ column: "done", mergeState: "merged" });
      }),
    );
  });
});

describe("AFT-561: a card stuck in Merge can be taken out from the owner's chat", () => {
  const agentMove = (forOwner: boolean, toColumn: "done" | "review" | "backlog") =>
    ({
      cardId: "card-1",
      toColumn,
      toIndex: 0,
      confirmInterrupt: false,
      agent: { expectFrom: "merge", forOwner, stopsLive: forOwner, callerThreadId: "t-owner", callerTurnId: "turn-1", caller: "local", depth: 0, label: "Claude" } as never,
    }) as const;

  test("Done from the owner's chat is \"Mark merged and close\": closed when the queue says the branch is on the base", async () => {
    await withEngine("merge", (engine) =>
      Effect.gen(function* () {
        const asked: string[] = [];
        const ctx = yield* Effect.context<SqlClient.SqlClient>();
        engine.setMergeHooks({
          kick: () => Effect.void,
          revert: () => Effect.die("unused"),
          closeMerged: (cardId) =>
            Effect.gen(function* () {
              asked.push(cardId);
              yield* Cards.setMerge(cardId, { state: "merged", reason: null, mergedSha: "c".repeat(40) });
              yield* Cards.move(cardId, "done", (yield* card()).rank);
              return { kind: "closed", base: "main" } as const;
            }).pipe(Effect.orDie, Effect.provideContext(ctx)),
        });
        yield* Cards.enqueueMerge("card-1", "pipeline");
        yield* Cards.setMerge("card-1", { state: "waiting", reason: "git is busy in the checkout" });
        expect(yield* engine.move(agentMove(true, "done"))).toBeNull();
        expect(asked).toEqual(["card-1"]);
        expect(yield* card()).toMatchObject({ column: "done", mergeState: "merged" });
      }),
    );
  });

  test("Done from the owner's chat while the branch is not on the base: refused with what to do", async () => {
    await withEngine("merge", (engine) =>
      Effect.gen(function* () {
        engine.setMergeHooks({
          kick: () => Effect.void,
          revert: () => Effect.die("unused"),
          closeMerged: () => Effect.succeed({ kind: "refused", reason: "its branch is not on main yet" } as const),
        });
        yield* Cards.enqueueMerge("card-1", "pipeline");
        const err = yield* engine.move(agentMove(true, "done")).pipe(Effect.flip);
        expect(err).toMatchObject({ _tag: "AgentMoveRefused", message: closeMergedRefusedCopy("its branch is not on main yet") });
        expect((yield* card()).column).toBe("merge");
      }),
    );
  });

  test("another agent's Done is refused with what to do instead (no more \"already in Merge\")", async () => {
    await withEngine("merge", (engine) =>
      Effect.gen(function* () {
        let closed = 0;
        engine.setMergeHooks({
          kick: () => Effect.void,
          revert: () => Effect.die("unused"),
          closeMerged: () => Effect.sync(() => (closed += 1)).pipe(Effect.as({ kind: "closed", base: "main" } as const)),
        });
        yield* Cards.enqueueMerge("card-1", "pipeline");
        const err = yield* engine.move(agentMove(false, "done")).pipe(Effect.flip);
        expect(err).toMatchObject({ _tag: "AgentMoveRefused", message: MERGE_TO_DONE_REFUSED_COPY });
        expect(closed).toBe(0);
      }),
    );
  });

  test("\"Remove from merge queue\": the owner's chat moves it back to Code Review, out of the queue", async () => {
    await withEngine("merge", (engine) =>
      Effect.gen(function* () {
        engine.setMergeHooks({ kick: () => Effect.void, revert: () => Effect.die("unused") });
        yield* Cards.enqueueMerge("card-1", "pipeline");
        yield* Cards.setMerge("card-1", { state: "waiting", reason: "git is busy in the checkout" });
        yield* engine.move(agentMove(true, "backlog"));
        const now = yield* card();
        expect(now.column).toBe("backlog");
        expect(now.mergeState === null || !["queued", "merging", "waiting"].includes(now.mergeState)).toBe(true);
      }),
    );
  });
});

describe("AFT-561: a card already on its base lands in Done with no merge state", () => {
  test("landMergedWrite(already): Done, merge state and the failed flag cleared, so Revert is never offered", async () => {
    await withEngine("merge", () =>
      Effect.gen(function* () {
        yield* Cards.enqueueMerge("card-1", "owner");
        yield* Cards.setMerge("card-1", { state: "failed", reason: "git is busy in the checkout" });
        yield* Cards.setAttention("card-1", "failed", "Not merged: git is busy in the checkout.");
        expect(yield* landMergedWrite("card-1", "already")).toBe(true);
        expect(yield* card()).toMatchObject({ column: "done", mergeState: null, mergedSha: null, attention: null });
      }),
    );
  });
});

/* UI v3 P7a/P7b through the engine: a board's own settings, and moves into custom columns. */

/** The fixed columns plus a Triage column in To do. */
const columns = (): BoardColumnDef[] => {
  const cols: BoardColumnDef[] = [...defaultBoardColumns()];
  cols.splice(2, 0, { id: "triage", name: "Triage", countsAs: "todo", action: "ask" });
  return cols;
};

describe("P7a per-board settings", () => {
  test("a board's override applies to it alone; reset gives it the global value again", async () => {
    await withEngine("backlog", (engine, projectId) =>
      Effect.gen(function* () {
        const global = engine.agentSettings();
        yield* engine.setProjectBoardSettings(projectId, { autoRounds: 7, autoPipeline: true }, []);
        expect(engine.agentSettings(projectId)).toMatchObject({ autoRounds: 7, autoPipeline: true });
        expect(engine.agentSettings()).toEqual(global);
        expect(engine.agentSettings("other")).toEqual(global);
        expect(engine.projectOverridden(projectId)).toEqual(["autoPipeline", "autoRounds"]);
        yield* engine.setProjectBoardSettings(projectId, {}, ["autoRounds", "autoPipeline"]);
        expect(engine.agentSettings(projectId)).toEqual(global);
        expect(engine.projectOverridden(projectId)).toEqual([]);
      }),
    );
  });
  test("concurrent writes for one board keep both fields", async () => {
    await withEngine("backlog", (engine, projectId) =>
      Effect.gen(function* () {
        yield* Effect.all(
          [
            engine.setProjectBoardSettings(projectId, { autoPipeline: true }, []),
            engine.setProjectBoardSettings(projectId, { autoRounds: 6 }, []),
          ],
          { concurrency: "unbounded" },
        );
        expect(engine.projectOverridden(projectId)).toEqual(["autoPipeline", "autoRounds"]);
      }),
    );
  });
  test("an out-of-range value fails and writes nothing", async () => {
    await withEngine("backlog", (engine, projectId) =>
      Effect.gen(function* () {
        const err = yield* engine.setProjectBoardSettings(projectId, { autoPipeline: false, autoRounds: 99 }, []).pipe(Effect.flip);
        expect(err).toMatchObject({ _tag: "CardInvalid", reason: "auto-rounds" });
        expect(engine.projectOverridden(projectId)).toEqual([]);
      }),
    );
  });
});

describe("P7b moves into custom columns", () => {
  test("a move names its column; a reorder keeps it; a stage change clears it", async () => {
    await withEngine("backlog", (engine, projectId) =>
      Effect.gen(function* () {
        expect(engine.boardColumns(projectId)).toMatchObject({ custom: false });
        yield* engine.setBoardColumns(projectId, columns());
        expect(engine.boardColumns(projectId)).toMatchObject({ custom: true });
        yield* engine.move({ cardId: "card-1", toColumn: "todo", toIndex: 0, confirmInterrupt: false, columnId: "triage" });
        expect(yield* card()).toMatchObject({ column: "todo", columnDefId: "triage" });
        yield* engine.move({ cardId: "card-1", toColumn: "todo", toIndex: 0, confirmInterrupt: false });
        expect((yield* card()).columnDefId).toBe("triage");
        yield* engine.move({ cardId: "card-1", toColumn: "todo", toIndex: 0, confirmInterrupt: false, columnId: "todo" });
        expect((yield* card()).columnDefId).toBe("todo");
        yield* engine.move({ cardId: "card-1", toColumn: "backlog", toIndex: 0, confirmInterrupt: false });
        expect(yield* card()).toMatchObject({ column: "backlog", columnDefId: null });
      }),
    );
  });
  test("a column of another stage, or an unknown one, is refused and nothing moves", async () => {
    await withEngine("backlog", (engine, projectId) =>
      Effect.gen(function* () {
        yield* engine.setBoardColumns(projectId, columns());
        const wrong = yield* engine
          .move({ cardId: "card-1", toColumn: "done", toIndex: 0, confirmInterrupt: false, columnId: "triage" })
          .pipe(Effect.flip);
        expect(wrong).toMatchObject({ _tag: "CardInvalid", reason: "board-columns" });
        const unknown = yield* engine
          .move({ cardId: "card-1", toColumn: "todo", toIndex: 0, confirmInterrupt: false, columnId: "nope" })
          .pipe(Effect.flip);
        expect(unknown).toMatchObject({ _tag: "CardInvalid", reason: "board-columns" });
        expect((yield* card()).column).toBe("backlog");
      }),
    );
  });
  test("invalid columns are refused; removing a column moves its cards to the stage's first", async () => {
    await withEngine("backlog", (engine, projectId) =>
      Effect.gen(function* () {
        const err = yield* engine.setBoardColumns(projectId, columns().filter((c) => c.countsAs !== "merge")).pipe(Effect.flip);
        expect(err).toMatchObject({ _tag: "CardInvalid", reason: "board-columns" });
        yield* engine.setBoardColumns(projectId, columns());
        yield* engine.move({ cardId: "card-1", toColumn: "todo", toIndex: 0, confirmInterrupt: false, columnId: "triage" });
        const back = yield* engine.setBoardColumns(projectId, []);
        expect(back.custom).toBe(false);
        expect(yield* card()).toMatchObject({ column: "todo", columnDefId: null });
      }),
    );
  });
});

describe("P8a Undo keeps the card's column", () => {
  test("a start undone puts the card back in the board column it left, not only its stage", async () => {
    await withEngine("todo", (engine, projectId) =>
      Effect.gen(function* () {
        yield* engine.setBoardColumns(projectId, columns());
        yield* engine.move({ cardId: "card-1", toColumn: "todo", toIndex: 0, confirmInterrupt: false, columnId: "triage" });
        expect((yield* card()).columnDefId).toBe("triage");
        const start = yield* engine.move({ cardId: "card-1", toColumn: "in_progress", toIndex: 0, confirmInterrupt: false });
        expect((yield* card()).column).toBe("in_progress");
        expect(start).not.toBeNull();
        yield* engine.undo("card-1", start!.runId);
        expect(yield* card()).toMatchObject({ column: "todo", columnDefId: "triage" });
      }),
    );
  });
});

describe("P8a reloadBoardSettings", () => {
  test("columns and overrides written straight to the store are read again", async () => {
    await withEngine("backlog", (engine, projectId) =>
      Effect.gen(function* () {
        const Settings = yield* Effect.promise(() => import("../db/settings.js"));
        yield* Settings.set(`board.columns.${projectId}`, JSON.stringify(columns()));
        yield* Settings.set(`board.autoRounds.${projectId}`, "6");
        expect(engine.boardColumns(projectId).custom).toBe(false);
        yield* engine.reloadBoardSettings(projectId);
        expect(engine.boardColumns(projectId).custom).toBe(true);
        expect(engine.projectOverridden(projectId)).toContain("autoRounds");
      }),
    );
  });
});
