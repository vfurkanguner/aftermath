import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { ARCHIVED_MOVE_COPY, archiveWrite, KanbanEngine, kanbanEngineLayer } from "./engine.js";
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
