import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB_FILE, type Thread, type Workspace } from "@aftermath/contracts";
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node";
import { Effect, Layer, Option } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import { migrations } from "../db/migrations.js";
import { hiddenFrom, projectOfThreadFor, projectOfWorktreeFor } from "../db/remote-grants.js";
import * as Threads from "../db/threads.js";
import { Caller, LOCAL_CALLER, remoteCallerOf } from "./caller.js";
import { CapAccess, capAccessLayer, capOfProject } from "./cap-access.js";
import { workspaceFor } from "./filters.js";
import { RemoteAccessRegistry, remoteAccessRegistryLayer } from "./registry.js";
import { resolveProject } from "./resolvers.js";

/*
 * 0097: a thread is the owner's and its starter's until it is shared; to anyone else on the project
 * it does not exist.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "thread-sharing-"));
  dirs.push(dir);
  return dir;
};

const AT = "2026-01-01T00:00:00Z";
const sqlRun = (text: string, params: ReadonlyArray<string | null> = []) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(text, params)).pipe(Effect.orDie);
const seedPeople = Effect.gen(function* () {
  yield* sqlRun(`INSERT INTO projects (id, name, path, created_at) VALUES ('web', 'web', '/web', ?)`, [AT]);
  for (const [id, kind] of [["me", "owner"], ["bob", "person"], ["cy", "person"]] as const) {
    yield* sqlRun(`INSERT INTO remote_accounts (id, kind, name, created_at) VALUES (?, ?, ?, ?)`, [id, kind, id, AT]);
  }
});
const oldThread = (id: string, parent: string | null = null) =>
  sqlRun(
    `INSERT INTO threads (id, project_id, title, agent, model, permission_mode, created_at, updated_at, parent_thread_id) VALUES (?, 'web', ?, 'claude', 'm', 'auto', ?, ?, ?)`,
    [id, id, AT, AT, parent],
  );
const insert = (id: string, more: { shared?: boolean; startedBy?: string } = {}) =>
  Threads.insert({ id, projectId: "web", title: id, agent: "claude", model: "m", permissionMode: "auto", accountId: "default", ...more });
const person = (accountId: string) => ({ deviceId: `d-${accountId}`, accountId, name: accountId, isOwner: false });

const run = <A>(body: Effect.Effect<A, unknown, RemoteAccessRegistry | CapAccess | SqlClient.SqlClient>) => {
  const base = Layer.provideMerge(remoteAccessRegistryLayer, dbLayer(freshDir()));
  return Effect.runPromise(body.pipe(Effect.provide(Layer.provideMerge(capAccessLayer(), base)), Effect.scoped, Effect.orDie));
};

test("migration 0097: plain threads become private, the board's stay shared, a person keeps what they started", async () => {
  const dir = freshDir();
  const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < "0097"));
  const connected = SqliteClient.layer({ filename: join(dir, DB_FILE) });
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* seedPeople;
      yield* oldThread("mine");
      yield* oldThread("child", "mine");
      yield* oldThread("bobs");
      yield* oldThread("my-other-mac");
      for (const [thread, account] of [["bobs", "bob"], ["my-other-mac", "me"]] as const) {
        yield* sqlRun(`INSERT INTO remote_activity (id, project_id, thread_id, at, text, actor) VALUES (?, 'web', ?, ?, 'Created (permission mode ask) by x', ?)`, [
          `a-${thread}`, thread, AT, JSON.stringify({ accountId: account, name: account, remote: true }),
        ]);
      }
    }).pipe(Effect.provide(Layer.provideMerge(SqliteMigrator.layer({ loader: Migrator.fromRecord(earlier) }), connected)), Effect.scoped, Effect.orDie),
  );
  const rows = await Effect.runPromise(Threads.listByProject("web").pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie));
  expect(Object.fromEntries(rows.map((r) => [r.id, [r.private === true, r.startedBy?.name ?? null]]))).toEqual({
    mine: [true, null],
    child: [false, null],
    bobs: [true, "bob"],
    "my-other-mac": [true, null],
  });
});

describe("who a thread is for", () => {
  test("nobody else until it is shared; its starter always; not after it moves to another project", () =>
    run(
      Effect.gen(function* () {
        yield* seedPeople;
        yield* insert("mine");
        yield* insert("bobs", { startedBy: "bob" });
        yield* insert("card", { shared: true });
        yield* sqlRun(`INSERT INTO worktrees (id, project_id, thread_id, branch, path, base_ref, base_sha, base_dirty, state, origin, created_at) VALUES ('w', 'web', 'mine', 'b', '/w', 'main', 'x', 0, 'active', 'chat', ?)`, [AT]);
        const all = ["mine", "bobs", "card", "nope"];
        expect([...(yield* hiddenFrom("bob", all))]).toEqual(["mine"]);
        expect([...(yield* hiddenFrom("cy", all))].sort()).toEqual(["bobs", "mine"]);
        expect(yield* projectOfThreadFor("bob", "mine")).toBeUndefined();
        expect(yield* projectOfWorktreeFor("bob", "w")).toBeUndefined();
        yield* Threads.setShared("mine", true);
        expect(yield* projectOfThreadFor("bob", "mine")).toBe("web");
        expect(yield* projectOfWorktreeFor("bob", "w")).toBe("web");
        yield* Threads.setProject("mine", "web");
        expect(yield* projectOfThreadFor("bob", "mine")).toBeUndefined();
      }),
    ));

  test("an unshared thread is refused exactly as a missing one, whatever names it", () =>
    run(
      Effect.gen(function* () {
        yield* seedPeople;
        yield* insert("mine");
        const sql = yield* SqlClient.SqlClient;
        for (const [id, thread, kind] of [["d1", "mine", "design"], ["d2", "open", "design"], ["p2", "open", "page"], ["d3", null, "design"]] as const) {
          if (id === "d2") yield* insert("open", { shared: true });
          yield* sqlRun(`INSERT INTO artifacts (id, project_id, thread_id, kind, title, agent, version, created_at, updated_at) VALUES (?, 'web', ?, ?, ?, 'claude', 1, 0, 0)`, [id, thread, kind, id]);
        }
        yield* sqlRun(`INSERT INTO attachments (id, thread_id, turn_id, name, mime, kind, size, file_name, created_at) VALUES ('a1', 'mine', 't', 'a.png', 'image/png', 'image', 1, 'a1.png', ?)`, [AT]);
        const deps = {
          sql,
          projectOfTerminal: () => Effect.succeed(undefined),
          uploaderOf: () => Effect.succeed(Option.none()),
          chatOfDeviceSession: () => "mine",
          deviceSessionGrantee: () => undefined,
          granted: () => Effect.succeed(true),
        };
        const ask = (resolver: Parameters<typeof resolveProject>[0], payload: Record<string, unknown>) =>
          Effect.flip(resolveProject(resolver, payload, person("bob"), deps).pipe(Effect.flatMap((r) => Effect.andThen(r.secondary, Effect.void))));
        expect(yield* ask("thread", { threadId: "mine" })).toMatchObject({ _tag: "NotFound", what: "thread", id: "mine" });
        expect(yield* ask("project", { projectId: "web", threadId: "mine" })).toMatchObject({ _tag: "NotFound", what: "thread", id: "mine" });
        expect(yield* ask("chat-key", { chatKey: "mine" })).toMatchObject({ _tag: "NotFound", what: "chat" });
        expect(yield* ask("device-session", { deviceSessionId: "s" })).toMatchObject({ _tag: "NotFound", what: "device-session" });
        // A design is its chat's: seen once that is shared, never after it is deleted; nothing but a design.
        for (const id of ["d1", "p2", "d3", "nope"]) expect(yield* ask("design", { id })).toMatchObject({ _tag: "NotFound", what: "artifact", id });
        expect(yield* resolveProject("design", { id: "d2" }, person("bob"), deps)).toMatchObject({ projectId: "web", threadId: "open" });
        expect(yield* ask("attachment", { attachmentId: "a1" })).toMatchObject({ _tag: "NotFound", what: "attachment" });
        expect(yield* ask("media-source", { source: { kind: "path", threadId: "mine", path: "x" } })).toMatchObject({ _tag: "NotFound", what: "thread" });
      }),
    ));

  test("the workspace a person gets: no unshared threads but their own; a card's chat stands on its own", () => {
    const thread = (id: string, more: Partial<Thread>) => ({ id, parentThreadId: null, ...more }) as Thread;
    const w = {
      projects: [
        { project: { id: "web" }, threads: [thread("mine", { private: true }), thread("card", { parentThreadId: "mine" }), thread("bobs", { private: true, startedBy: { accountId: "bob", name: "bob" } }), thread("shared", {})] },
        { project: { id: "api" }, threads: [] },
      ],
    } as unknown as Workspace;
    const seen = (accountId: string) => workspaceFor(w, new Set(["web"]), accountId).projects.map((p) => p.threads.map((t) => [t.id, t.parentThreadId]));
    expect(seen("bob")).toEqual([[["card", null], ["bobs", null], ["shared", null]]]);
    expect(seen("cy")).toEqual([[["card", null], ["shared", null]]]);
  });
});

test("taken back: files granted before stop, and what others hold of the thread ends, not its starter's", () =>
  run(
    Effect.gen(function* () {
      yield* seedPeople;
      const registry = yield* RemoteAccessRegistry;
      const access = yield* CapAccess;
      for (const id of ["bob", "cy"]) yield* registry.setGrants(id, ["web"]);
      yield* insert("t", { startedBy: "bob" });
      yield* Threads.setShared("t", true);
      const as = (id: string) => Effect.provideService(Caller, remoteCallerOf(person(id)));
      const cap = capOfProject("web", "t");
      expect(yield* access.allows(cap).pipe(as("cy"))).toBe(true);
      const ended: string[] = [];
      for (const id of ["bob", "cy"]) yield* access.hold(cap, () => ended.push(id)).pipe(as(id));
      yield* access.hold(capOfProject("web", "other"), () => ended.push("other")).pipe(as("cy"));
      yield* Threads.setShared("t", false);
      yield* registry.endThread("t", "bob");
      expect(ended).toEqual(["cy"]);
      expect(yield* access.allows(cap).pipe(as("cy"))).toBe(false);
      expect(yield* access.allows(cap).pipe(as("bob"))).toBe(true);
      expect(yield* access.allows(cap).pipe(Effect.provideService(Caller, LOCAL_CALLER))).toBe(true);
      expect(yield* access.seesChat("t").pipe(as("cy"))).toBe(false);
    }),
  ));
