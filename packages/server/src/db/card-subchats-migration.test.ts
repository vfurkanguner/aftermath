import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB_FILE, Thread, Workspace } from "@aftermath/contracts";
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node";
import { Effect, Layer, Option, Schema } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "./client.js";
import { migrations } from "./migrations.js";
import * as Threads from "./threads.js";

/** Card sub-chats (Task 2): migration 0025, its backfill and the thread store's tree fields. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "card-subchats-"));
  dirs.push(dir);
  return dir;
};

const boot = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie));

/** The database as 0024 left it, with foreign keys on as the app runs it. */
const bootBefore0025 = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < "0025"));
  const pragmas = Layer.effectDiscard(Effect.flatMap(SqlClient.SqlClient, (sql) => sql`PRAGMA foreign_keys = ON`));
  const connected = Layer.provideMerge(pragmas, SqliteClient.layer({ filename: join(dataDir, DB_FILE) }));
  const layer = Layer.provideMerge(SqliteMigrator.layer({ loader: Migrator.fromRecord(earlier) }), connected);
  return Effect.runPromise(body.pipe(Effect.provide(layer), Effect.scoped, Effect.orDie));
};

const sqlRun = (text: string, params: ReadonlyArray<string | number | null> = []) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(text, params)).pipe(Effect.orDie);

let clock = 0;
const at = () => `2026-01-01T00:00:${String(++clock).padStart(2, "0")}Z`;

const thread = (id: string, title = id, pinned = false) => {
  const now = at();
  return sqlRun(
    `INSERT INTO threads (id, project_id, title, agent, model, permission_mode, created_at, updated_at, pinned_at)
     VALUES (?, 'p', ?, 'claude', 'm', 'auto', ?, ?, ?)`,
    [id, title, now, now, pinned ? now : null],
  );
};

const card = (id: string, column: string, threadId: string | null, createdBy: string | null, title = id) => {
  const now = at();
  return sqlRun(
    `INSERT INTO cards (id, project_id, column_id, rank, title, description, agent, model, permission_mode,
       thread_id, created_by_thread_id, created_at, updated_at)
     VALUES (?, 'p', ?, ?, ?, '', 'claude', 'm', 'auto', ?, ?, ?, ?)`,
    [id, column, `a-${id}`, title, threadId, createdBy, now, now],
  );
};

/**
 * Task 1's `planBackfill` table: `chat` a root chat; `c0` an owner-made card thread, `c4` made by
 * it; `c1` made by `chat`, `c2` made by `c1`; `c3` made by `chat` on a done card; `r1` a review of
 * c1's card; `o1` an orphaned card thread; `s1` a stray empty review thread.
 */
const seed = (dataDir: string, opts: { readonly pins?: boolean } = {}) =>
  Effect.gen(function* () {
    clock = 0;
    yield* sqlRun(`INSERT INTO projects (id, name, path, created_at) VALUES ('p', 'p', ?, ?)`, [join(dataDir, "proj"), at()]);
    const pins = opts.pins === true;
    yield* thread("chat", "chat", pins);
    yield* thread("c0", "c0", pins);
    yield* card("k0", "todo", "c0", null);
    yield* thread("c1", "c1", pins);
    yield* card("k1", "in_progress", "c1", "chat", "Fix the login");
    yield* thread("c2");
    yield* card("k2", "in_progress", "c2", "c1");
    yield* thread("c3");
    yield* card("k3", "done", "c3", "chat");
    yield* thread("c4");
    yield* card("k4", "todo", "c4", "c0");
    yield* thread("r1", "Review: Fix the login");
    yield* sqlRun(
      `INSERT INTO card_runs (id, card_id, seq, kind, state, title_snapshot, description_snapshot, content_rev,
         requested_at, thread_id)
       VALUES ('run-r1', 'k1', 1, 'review', 'completed', 't', '', 0, ?, 'r1')`,
      [at()],
    );
    yield* thread("o1");
    yield* sqlRun(
      `INSERT INTO worktrees (id, project_id, card_id, thread_id, path, branch, base_sha, base_dirty, state, created_at, origin)
       VALUES ('wt-o1', 'p', NULL, 'o1', ?, 'aftermath/o1', 'abc', 0, 'active', ?, 'card')`,
      [join(dataDir, "wt-o1"), at()],
    );
    // The race's trace: k1's review cancelled before its thread was recorded.
    yield* sqlRun(
      `INSERT INTO card_runs (id, card_id, seq, kind, state, title_snapshot, description_snapshot, content_rev,
         requested_at, thread_id)
       VALUES ('run-x1', 'k1', 2, 'review', 'cancelled', 't', '', 0, ?, NULL)`,
      [at()],
    );
    yield* thread("s1", "Review: Fix the login");
    // Empty and titled like k2's review, but k2 has no cancelled review: somebody's own chat.
    yield* thread("s2", "Review: k2");
    // A thread titled like a review but with a message is somebody's chat: left alone.
    yield* thread("talk", "Review: Fix the login");
    yield* sqlRun(`INSERT INTO messages (thread_id, seq, turn_id, type, body, at) VALUES ('talk', 1, 't', 'user-message', '{}', ?)`, [
      at(),
    ]);
  });

type TreeRow = { readonly id: string; readonly parentThreadId: string | null; readonly hidden: number };
const tree = sqlRun(
  `SELECT id, parent_thread_id AS parentThreadId, hidden_at IS NOT NULL AS hidden FROM threads ORDER BY id`,
).pipe(Effect.map((rows) => rows as unknown as ReadonlyArray<TreeRow>));

test("migration-backfill-parents", async () => {
  const dir = freshDir();
  await bootBefore0025(dir, seed(dir));
  const out = await boot(dir, Effect.all({ tree, violations: sqlRun("PRAGMA foreign_key_check") }));
  expect(out.tree).toEqual([
    { id: "c0", parentThreadId: null, hidden: 1 },
    { id: "c1", parentThreadId: "chat", hidden: 0 },
    { id: "c2", parentThreadId: "chat", hidden: 0 },
    { id: "c3", parentThreadId: "chat", hidden: 1 },
    { id: "c4", parentThreadId: null, hidden: 1 },
    { id: "chat", parentThreadId: null, hidden: 0 },
    { id: "o1", parentThreadId: null, hidden: 1 },
    { id: "r1", parentThreadId: "chat", hidden: 1 },
    { id: "s1", parentThreadId: null, hidden: 1 },
    { id: "s2", parentThreadId: null, hidden: 0 },
    { id: "talk", parentThreadId: null, hidden: 0 },
  ]);
  expect(out.violations).toEqual([]);
});

test("thread-decodes-without-tree-keys (an older host's payload)", () => {
  const older = {
    id: "t",
    projectId: "p",
    title: "t",
    agent: "claude",
    model: "m",
    permissionMode: "auto",
    status: "idle",
    accountId: "claude-default",
    sandbox: "on",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  const decoded = Schema.decodeUnknownSync(Thread)(older);
  expect(decoded.parentThreadId).toBeNull();
  expect(decoded.hidden).toBe(false);
  expect(decoded.card).toBeUndefined();
  const workspace = Schema.decodeUnknownSync(Workspace)({
    projects: [{ project: { id: "p", name: "p", path: "/p", createdAt: "2026-01-01T00:00:00Z" }, threads: [older] }],
  });
  expect(workspace.projects[0]?.threads[0]).toMatchObject({ parentThreadId: null, hidden: false });
  // A current payload keeps its values.
  expect(Schema.decodeUnknownSync(Thread)({ ...older, parentThreadId: "x", hidden: true })).toMatchObject({
    parentThreadId: "x",
    hidden: true,
  });
});

test("migration-backfill-missing-creator", async () => {
  const dir = freshDir();
  await bootBefore0025(
    dir,
    Effect.gen(function* () {
      yield* seed(dir);
      yield* thread("cg");
      yield* card("kg", "todo", "cg", "gone");
    }),
  );
  const out = await boot(dir, Effect.all({ tree, violations: sqlRun("PRAGMA foreign_key_check") }));
  expect(out.tree.find((r) => r.id === "cg")).toEqual({ id: "cg", parentThreadId: null, hidden: 1 });
  expect(out.violations).toEqual([]);
});

test("migration-clears-child-pins", async () => {
  const dir = freshDir();
  await bootBefore0025(dir, seed(dir, { pins: true }));
  const pins = await boot(
    dir,
    sqlRun(`SELECT id, pinned_at IS NOT NULL AS pinned FROM threads WHERE id IN ('chat', 'c0', 'c1') ORDER BY id`),
  );
  expect(pins).toEqual([
    { id: "c0", pinned: 0 },
    { id: "c1", pinned: 0 },
    { id: "chat", pinned: 1 },
  ]);
});

test("0025 is idempotent", async () => {
  const dir = freshDir();
  await bootBefore0025(dir, seed(dir));
  const first = await boot(dir, tree);
  await boot(dir, sqlRun("DELETE FROM effect_sql_migrations WHERE migration_id = 25"));
  expect(await boot(dir, tree)).toEqual(first);
});

const migrated = async () => {
  const dir = freshDir();
  await bootBefore0025(dir, seed(dir));
  return dir;
};

test("threads-get-carries-tree-fields", async () => {
  const dir = await migrated();
  const out = await boot(
    dir,
    Effect.all({ c1: Threads.get("c1"), c3: Threads.get("c3"), chat: Threads.get("chat"), r1: Threads.get("r1") }),
  );
  const c1 = Option.getOrThrow(out.c1);
  expect(c1.parentThreadId).toBe("chat");
  expect(c1.hidden).toBe(false);
  expect(c1.card).toEqual({ id: "k1", title: "Fix the login", column: "in_progress", attention: null });
  expect(Option.getOrThrow(out.c3).hidden).toBe(true);
  const chat = Option.getOrThrow(out.chat);
  expect(chat.parentThreadId).toBeNull();
  expect(chat.hidden).toBe(false);
  expect(chat.card).toBeUndefined();
  // A review thread is not its card's main thread.
  expect(Option.getOrThrow(out.r1).card).toBeUndefined();
});

test("threads-touch-bumps-parent", async () => {
  const dir = await migrated();
  const out = await boot(
    dir,
    Effect.gen(function* () {
      const before = yield* sqlRun(`SELECT id, updated_at AS u FROM threads WHERE id IN ('c1', 'chat', 'c3') ORDER BY id`);
      yield* Threads.touch("c1");
      const after = yield* sqlRun(`SELECT id, updated_at AS u FROM threads WHERE id IN ('c1', 'chat', 'c3') ORDER BY id`);
      return { before, after };
    }),
  );
  const u = (rows: ReadonlyArray<unknown>, id: string) => (rows as ReadonlyArray<{ id: string; u: string }>).find((r) => r.id === id)?.u;
  expect(u(out.after, "c1")).not.toBe(u(out.before, "c1"));
  expect(u(out.after, "chat")).not.toBe(u(out.before, "chat"));
  expect(u(out.after, "c3")).toBe(u(out.before, "c3"));
});

test("threads-touchParentOf bumps only the parent", async () => {
  const dir = await migrated();
  const out = await boot(
    dir,
    Effect.gen(function* () {
      yield* Threads.touchParentOf("c2");
      return yield* sqlRun(`SELECT id, updated_at AS u FROM threads WHERE id IN ('c2', 'chat') ORDER BY id`);
    }),
  );
  const rows = out as ReadonlyArray<{ id: string; u: string }>;
  expect(rows.find((r) => r.id === "chat")?.u).not.toMatch(/^2026-01-01/);
  expect(rows.find((r) => r.id === "c2")?.u).toMatch(/^2026-01-01/);
});

test("threads-pin-skips-children", async () => {
  const dir = await migrated();
  const out = await boot(
    dir,
    Effect.gen(function* () {
      yield* Threads.setPinned("c1", true);
      yield* Threads.setPinned("c3", true);
      yield* Threads.setPinned("chat", true);
      return yield* Effect.all({ c1: Threads.get("c1"), c3: Threads.get("c3"), chat: Threads.get("chat") });
    }),
  );
  expect(Option.getOrThrow(out.c1).pinnedAt).toBeUndefined();
  expect(Option.getOrThrow(out.c3).pinnedAt).toBeUndefined();
  expect(typeof Option.getOrThrow(out.chat).pinnedAt).toBe("string");
});

test("threads-remove-hides-children", async () => {
  const dir = await migrated();
  const out = await boot(
    dir,
    Effect.gen(function* () {
      const c3Before = yield* sqlRun(`SELECT hidden_at AS h FROM threads WHERE id = 'c3'`);
      yield* Threads.remove("chat");
      const rows = yield* sqlRun(
        `SELECT id, parent_thread_id AS parentThreadId, hidden_at AS h FROM threads WHERE id IN ('c1', 'c2', 'c3', 'r1') ORDER BY id`,
      );
      return { c3Before, rows: rows as ReadonlyArray<{ id: string; parentThreadId: string | null; h: number | null }> };
    }),
  );
  for (const id of ["c1", "c2", "r1"]) {
    const row = out.rows.find((r) => r.id === id);
    expect(row?.parentThreadId).toBeNull();
    expect(typeof row?.h).toBe("number");
  }
  const c3 = out.rows.find((r) => r.id === "c3");
  expect(c3?.parentThreadId).toBeNull();
  expect(c3?.h).toBe((out.c3Before[0] as { h: number }).h);
});

test("threads-setHidden returns only changed rows", async () => {
  const dir = await migrated();
  const out = await boot(
    dir,
    Effect.gen(function* () {
      const hid = yield* Threads.setHidden(["c1", "c3"], true);
      const again = yield* Threads.setHidden(["c1"], true);
      const shown = yield* Threads.setHidden(["c1", "c2"], false);
      const empty = yield* Threads.setHidden([], true);
      return { hid, again, shown, empty, c1: Option.getOrThrow(yield* Threads.get("c1")).hidden };
    }),
  );
  expect(out.hid).toEqual([{ id: "c1", parentThreadId: "chat" }]);
  expect(out.again).toEqual([]);
  expect(out.shown).toEqual([{ id: "c1", parentThreadId: "chat" }]);
  expect(out.empty).toEqual([]);
  expect(out.c1).toBe(false);
});

test("threads-setHidden unpins what it hides; showing does not pin it back", async () => {
  const dir = await migrated();
  const out = await boot(
    dir,
    Effect.gen(function* () {
      yield* sqlRun(`UPDATE threads SET pinned_at = ? WHERE id IN ('c1', 'c2')`, [at()]);
      yield* Threads.setHidden(["c1"], true);
      const hiddenPin = yield* sqlRun(`SELECT pinned_at AS p FROM threads WHERE id = 'c1'`);
      yield* Threads.setHidden(["c1"], false);
      const shownPin = yield* sqlRun(`SELECT pinned_at AS p FROM threads WHERE id = 'c1'`);
      const otherPin = yield* sqlRun(`SELECT pinned_at AS p FROM threads WHERE id = 'c2'`);
      // Deleting a parent hides its sub-chats: they are unpinned too (`c3` is `chat`'s child).
      yield* sqlRun(`UPDATE threads SET pinned_at = ? WHERE id = 'c3'`, [at()]);
      yield* Threads.remove("chat");
      const orphanPin = yield* sqlRun(`SELECT pinned_at AS p, hidden_at IS NOT NULL AS h FROM threads WHERE id = 'c3'`);
      return { hiddenPin, shownPin, otherPin, orphanPin };
    }),
  );
  expect(out.hiddenPin).toEqual([{ p: null }]);
  expect(out.shownPin).toEqual([{ p: null }]);
  expect((out.otherPin[0] as { p: string | null }).p).not.toBeNull();
  expect(out.orphanPin).toEqual([{ p: null, h: 1 }]);
});

test("threads-insert takes a parent and a hidden flag", async () => {
  const dir = await migrated();
  const out = await boot(
    dir,
    Effect.gen(function* () {
      const base = { projectId: "p", agent: "claude", model: "m", permissionMode: "auto", accountId: "claude-default" } as const;
      const child = yield* Threads.insert({ ...base, id: "n1", title: "n1", parentThreadId: "chat", hidden: true });
      const plain = yield* Threads.insert({ ...base, id: "n2", title: "n2" });
      return { child, plain };
    }),
  );
  expect(out.child.parentThreadId).toBe("chat");
  expect(out.child.hidden).toBe(true);
  expect(out.plain.parentThreadId).toBeNull();
  expect(out.plain.hidden).toBe(false);
});

test("threads-creatorFacts", async () => {
  const dir = await migrated();
  const out = await boot(
    dir,
    Effect.all({
      chat: Threads.creatorFacts("chat"),
      c1: Threads.creatorFacts("c1"),
      r1: Threads.creatorFacts("r1"),
      o1: Threads.creatorFacts("o1"),
      gone: Threads.creatorFacts("gone"),
    }),
  );
  expect(out).toEqual({
    chat: { id: "chat", parentThreadId: null, projectId: "p", cardish: false },
    c1: { id: "c1", parentThreadId: "chat", projectId: "p", cardish: true },
    r1: { id: "r1", parentThreadId: "chat", projectId: "p", cardish: true },
    o1: { id: "o1", parentThreadId: null, projectId: "p", cardish: true },
    gone: null,
  });
});

test("threads-cardThreadStates and cardThreadIds", async () => {
  const dir = await migrated();
  const out = await boot(
    dir,
    Effect.all({ states: Threads.cardThreadStates("p"), ids: Threads.cardThreadIds("k1"), none: Threads.cardThreadIds("k3") }),
  );
  const byId = [...out.states].sort((a, b) => a.threadId.localeCompare(b.threadId));
  expect(byId).toEqual([
    { threadId: "c0", cardId: "k0", kind: "card", column: "todo", parentThreadId: null, hidden: true },
    { threadId: "c1", cardId: "k1", kind: "card", column: "in_progress", parentThreadId: "chat", hidden: false },
    { threadId: "c2", cardId: "k2", kind: "card", column: "in_progress", parentThreadId: "chat", hidden: false },
    { threadId: "c3", cardId: "k3", kind: "card", column: "done", parentThreadId: "chat", hidden: true },
    { threadId: "c4", cardId: "k4", kind: "card", column: "todo", parentThreadId: null, hidden: true },
    { threadId: "r1", cardId: "k1", kind: "review", column: "in_progress", parentThreadId: "chat", hidden: true },
  ]);
  expect([...out.ids].sort()).toEqual(["c1", "r1"]);
  expect(out.none).toEqual(["c3"]);
});
