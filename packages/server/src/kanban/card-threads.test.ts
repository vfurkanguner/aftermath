import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Scope } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import type { ChatServiceShape } from "../chat/chat-service.js";
import type { ThreadHub } from "../chat/hub.js";
import { dbLayer } from "../db/client.js";
import { ALL_PROJECTS } from "./engine.js";
import { makeCardThreadSync } from "./card-threads.js";

/** Card sub-chats (Task 4): the engine's card-thread sync, on a real database with a fake chat and hub. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sqlRun = (text: string, params: ReadonlyArray<string | number | null> = []) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(text, params)).pipe(Effect.orDie);

const thread = (id: string, opts: { readonly parent?: string; readonly hidden?: boolean; readonly project?: string } = {}) =>
  sqlRun(
    `INSERT INTO threads (id, project_id, title, agent, model, permission_mode, created_at, updated_at, parent_thread_id, hidden_at)
     VALUES (?, ?, ?, 'claude', 'm', 'auto', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', ?, ?)`,
    [id, opts.project ?? "p", id, opts.parent ?? null, opts.hidden === true ? 1 : null],
  );

const card = (id: string, column: string, threadId: string | null, createdBy: string | null, project = "p") =>
  sqlRun(
    `INSERT INTO cards (id, project_id, column_id, rank, title, description, agent, model, permission_mode,
       thread_id, created_by_thread_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, '', 'claude', 'm', 'auto', ?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    [id, project, column, `a-${id}`, id, threadId, createdBy],
  );

const reviewRun = (id: string, cardId: string, threadId: string) =>
  sqlRun(
    `INSERT INTO card_runs (id, card_id, seq, kind, state, title_snapshot, description_snapshot, content_rev,
       requested_at, thread_id)
     VALUES (?, ?, 1, 'review', 'done', '', '', 0, '2026-01-01T00:00:00Z', ?)`,
    [id, cardId, threadId],
  );

const hiddenOf = (id: string) =>
  sqlRun(`SELECT hidden_at AS h FROM threads WHERE id = ?`, [id]).pipe(
    Effect.map((rows) => (rows[0] as { readonly h: number | null }).h !== null),
  );
const updatedOf = (id: string) =>
  sqlRun(`SELECT updated_at AS u FROM threads WHERE id = ?`, [id]).pipe(
    Effect.map((rows) => (rows[0] as { readonly u: string }).u),
  );

type Fakes = {
  readonly interrupted: string[];
  readonly swept: string[];
  workspaceChanges: number;
  readonly busy: Set<string>;
};

/** Runs `body` with a sync over a fresh database seeded with projects `p` and `q`. */
const withSync = <A>(
  body: (
    sync: ReturnType<typeof makeCardThreadSync>,
    fakes: Fakes,
    settle: Effect.Effect<void>,
  ) => Effect.Effect<A, unknown, SqlClient.SqlClient>,
): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "card-threads-"));
  dirs.push(dir);
  const fakes: Fakes = { interrupted: [], swept: [], workspaceChanges: 0, busy: new Set() };
  const program = Effect.gen(function* () {
    yield* sqlRun(`INSERT INTO projects (id, name, path, created_at) VALUES ('p', 'p', ?, '2026-01-01T00:00:00Z')`, [join(dir, "p")]);
    yield* sqlRun(`INSERT INTO projects (id, name, path, created_at) VALUES ('q', 'q', ?, '2026-01-01T00:00:00Z')`, [join(dir, "q")]);
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const scope = yield* Effect.scope;
    const chat = {
      interruptTurn: (threadId: string) =>
        Effect.sync(() => {
          fakes.interrupted.push(threadId);
          fakes.busy.delete(threadId);
          return true;
        }),
    } as unknown as ChatServiceShape;
    const hub = {
      status: (threadId: string) => (fakes.busy.has(threadId) ? "running" : "idle"),
      workspaceChanged: Effect.sync(() => {
        fakes.workspaceChanges += 1;
      }),
    } as unknown as ThreadHub["Service"];
    const sync = makeCardThreadSync({
      chat,
      hub,
      db,
      sweep: async (threadId) => {
        fakes.swept.push(threadId);
        return 0;
      },
      scope: scope as Scope.Scope,
    });
    // Cleanups are forked: give them a few turns of the scheduler.
    const settle = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
    return yield* body(sync, fakes, settle);
  });
  return Effect.runPromise(program.pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie));
};

test("parent-for-card", () =>
  withSync((sync) =>
    Effect.gen(function* () {
      yield* thread("chat");
      yield* thread("sub", { parent: "chat" });
      yield* thread("owned");
      yield* card("k-owned", "todo", "owned", null);
      expect(yield* sync.parentForCard({ createdByThreadId: "chat", column: "in_progress" })).toEqual({
        parentThreadId: "chat",
        hidden: false,
      });
      // Made by a sub-chat: hangs under that sub-chat's root.
      expect(yield* sync.parentForCard({ createdByThreadId: "sub", column: "in_progress" })).toEqual({
        parentThreadId: "chat",
        hidden: false,
      });
      // Made by a card's chat (cardish, a root): no parent, hidden.
      expect(yield* sync.parentForCard({ createdByThreadId: "owned", column: "in_progress" })).toEqual({
        parentThreadId: null,
        hidden: true,
      });
      // The owner's card, and a creator that no longer exists.
      expect(yield* sync.parentForCard({ createdByThreadId: null, column: "todo" })).toEqual({
        parentThreadId: null,
        hidden: true,
      });
      expect(yield* sync.parentForCard({ createdByThreadId: "gone", column: "todo" })).toEqual({
        parentThreadId: null,
        hidden: true,
      });
      // Done from the start: hidden under its parent.
      expect(yield* sync.parentForCard({ createdByThreadId: "chat", column: "done" })).toEqual({
        parentThreadId: "chat",
        hidden: true,
      });
    }),
  ));

test("sync-hides-done-and-sweeps-card-and-reviews", () =>
  withSync((sync, fakes, settle) =>
    Effect.gen(function* () {
      yield* thread("chat");
      yield* thread("c1", { parent: "chat" });
      yield* thread("r1", { parent: "chat", hidden: true });
      yield* card("k1", "done", "c1", "chat");
      yield* reviewRun("run1", "k1", "r1");
      fakes.busy.add("c1");
      const before = yield* updatedOf("chat");
      yield* sync.sync("p");
      yield* settle;
      expect(yield* hiddenOf("c1")).toBe(true);
      expect(yield* hiddenOf("r1")).toBe(true);
      expect(fakes.interrupted).toEqual(["c1"]);
      expect([...fakes.swept].sort()).toEqual(["c1", "r1"]);
      expect(fakes.workspaceChanges).toBe(1);
      expect((yield* updatedOf("chat")) > before).toBe(true);
    }),
  ));

test("sync-shows-on-leaving-done-without-cleanup", () =>
  withSync((sync, fakes, settle) =>
    Effect.gen(function* () {
      yield* thread("chat");
      yield* thread("c1", { parent: "chat", hidden: true });
      yield* card("k1", "review", "c1", "chat");
      const before = yield* updatedOf("chat");
      yield* sync.sync(ALL_PROJECTS);
      yield* settle;
      expect(yield* hiddenOf("c1")).toBe(false);
      expect(fakes.swept).toEqual([]);
      expect(fakes.interrupted).toEqual([]);
      expect(fakes.workspaceChanges).toBe(1);
      expect((yield* updatedOf("chat")) > before).toBe(true);
    }),
  ));

test("sync-null-parent-hide-never-cleans-up", () =>
  withSync((sync, fakes, settle) =>
    Effect.gen(function* () {
      // An owner card's chat, and a card chat whose parent was deleted: hidden, never stopped.
      yield* thread("owned");
      yield* card("k0", "in_progress", "owned", null);
      yield* thread("orphan", { project: "q" });
      yield* card("k9", "in_progress", "orphan", null, "q");
      fakes.busy.add("owned");
      fakes.busy.add("orphan");
      yield* sync.sync(ALL_PROJECTS);
      yield* settle;
      expect(yield* hiddenOf("owned")).toBe(true);
      expect(yield* hiddenOf("orphan")).toBe(true);
      expect(fakes.interrupted).toEqual([]);
      expect(fakes.swept).toEqual([]);
      expect(fakes.workspaceChanges).toBe(1);
    }),
  ));

test("sync-without-changes-is-quiet", () =>
  withSync((sync, fakes, settle) =>
    Effect.gen(function* () {
      yield* thread("chat");
      yield* thread("c1", { parent: "chat" });
      yield* card("k1", "in_progress", "c1", "chat");
      yield* sync.sync("p");
      yield* settle;
      expect(fakes.workspaceChanges).toBe(0);
      expect(fakes.swept).toEqual([]);
    }),
  ));

test("hide-card-hides-and-cleans-every-thread", () =>
  withSync((sync, fakes, settle) =>
    Effect.gen(function* () {
      yield* thread("chat");
      yield* thread("c1", { parent: "chat" });
      yield* thread("r1", { parent: "chat", hidden: true });
      yield* card("k1", "backlog", "c1", "chat");
      yield* reviewRun("run1", "k1", "r1");
      fakes.busy.add("c1");
      const before = yield* updatedOf("chat");
      yield* sync.hideCard("k1");
      yield* settle;
      expect(yield* hiddenOf("c1")).toBe(true);
      expect(fakes.interrupted).toEqual(["c1"]);
      expect([...fakes.swept].sort()).toEqual(["c1", "r1"]);
      expect(fakes.workspaceChanges).toBe(1);
      expect((yield* updatedOf("chat")) > before).toBe(true);
    }),
  ));

test("cleanup-of-an-idle-thread-only-sweeps", () =>
  withSync((sync, fakes, settle) =>
    Effect.gen(function* () {
      yield* sync.cleanup("t-idle");
      yield* settle;
      expect(fakes.interrupted).toEqual([]);
      expect(fakes.swept).toEqual(["t-idle"]);
    }),
  ));
