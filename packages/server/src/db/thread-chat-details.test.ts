import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { copySessionToCwd } from "../chat/session-move.js";
import { dbLayer } from "./client.js";
import * as Projects from "./projects.js";
import * as Threads from "./threads.js";

/** UI v3 P8d (migration 0086): archived chats, pinned files and a chat moved to another project. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "thread-details-"));
  dirs.push(dir);
  return dir;
};

const run = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie));

const seed = (dataDir: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const p = yield* Projects.insertOrGet({ name: "p", path: join(dataDir, "proj") });
    const q = yield* Projects.insertOrGet({ name: "q", path: join(dataDir, "other") });
    const make = (id: string) =>
      Threads.insert({ id, projectId: p.id, title: id, agent: "claude", model: "m", permissionMode: "ask", accountId: "claude-default" });
    yield* make("a");
    yield* make("b");
    yield* sql`UPDATE threads SET updated_at = '2026-01-01T00:00:01Z'`;
    return { p: p.id, q: q.id };
  });

test("archiving hides and unpins a chat without bumping it; unarchiving shows it again", async () => {
  const dir = freshDir();
  const r = await run(
    dir,
    Effect.gen(function* () {
      yield* seed(dir);
      yield* Threads.setPinned("a", true);
      yield* Threads.setArchived("a", true);
      const archived = Option.getOrThrow(yield* Threads.get("a"));
      yield* Threads.setArchived("a", true);
      const again = Option.getOrThrow(yield* Threads.get("a"));
      yield* Threads.setArchived("a", false);
      const back = Option.getOrThrow(yield* Threads.get("a"));
      return { archived, again, back };
    }),
  );
  expect(typeof r.archived.archivedAt).toBe("string");
  expect(r.archived.hidden).toBe(true);
  expect(r.archived.pinnedAt).toBeUndefined();
  expect(r.archived.updatedAt).toBe("2026-01-01T00:00:01Z");
  expect(r.again.archivedAt).toBe(r.archived.archivedAt);
  expect(r.back.archivedAt).toBeUndefined();
  expect(r.back.hidden).toBe(false);
});

test("pinned files are stored in order; an empty list clears them", async () => {
  const dir = freshDir();
  const r = await run(
    dir,
    Effect.gen(function* () {
      yield* seed(dir);
      const none = Option.getOrThrow(yield* Threads.get("a")).pinnedFiles;
      yield* Threads.setPinnedFiles("a", ["src/b.ts", "README.md"]);
      const set = Option.getOrThrow(yield* Threads.get("a")).pinnedFiles;
      const other = Option.getOrThrow(yield* Threads.get("b")).pinnedFiles;
      yield* Threads.setPinnedFiles("a", []);
      const cleared = Option.getOrThrow(yield* Threads.get("a")).pinnedFiles;
      return { none, set, other, cleared };
    }),
  );
  expect(r.none).toBeUndefined();
  expect(r.set).toEqual(["src/b.ts", "README.md"]);
  expect(r.other).toBeUndefined();
  expect(r.cleared).toBeUndefined();
});

test("Later and Done marks do not bump the thread, and only a shown root takes one", async () => {
  const dir = freshDir();
  const r = await run(
    dir,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seed(dir);
      const get = (id: string) => Effect.map(Threads.get(id), Option.getOrThrow);
      yield* Threads.setTriage("a", { state: "later", until: "2026-01-02T09:00:00.000Z" });
      const later = yield* get("a");
      yield* Threads.setTriage("a", { state: "done" });
      const done = yield* get("a");
      yield* Threads.setTriage("a", null);
      const cleared = yield* get("a");
      yield* sql`UPDATE threads SET parent_thread_id = 'a' WHERE id = 'b'`;
      yield* Threads.setTriage("b", { state: "done" });
      const child = yield* get("b");
      yield* sql`UPDATE threads SET triage = '{"state":"gone"}' WHERE id = 'a'`;
      return { later, done, cleared, child, unreadable: yield* get("a") };
    }),
  );
  expect(r.later.triage).toMatchObject({ state: "later", until: "2026-01-02T09:00:00.000Z" });
  expect(r.later.updatedAt).toBe("2026-01-01T00:00:01Z");
  expect(r.done.triage).toEqual({ state: "done", at: expect.any(String) });
  expect(r.cleared.triage).toBeUndefined();
  expect(r.child.triage).toBeUndefined();
  expect(r.unreadable.triage).toBeUndefined();
});

test("a chat moves to another project and lists there; children are counted", async () => {
  const dir = freshDir();
  const r = await run(
    dir,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { p, q } = yield* seed(dir);
      const childless = yield* Threads.hasChildren("a");
      yield* sql`UPDATE threads SET parent_thread_id = 'a' WHERE id = 'b'`;
      const parent = yield* Threads.hasChildren("a");
      yield* sql`UPDATE threads SET parent_thread_id = NULL WHERE id = 'b'`;
      yield* Threads.setProject("a", q);
      const moved = Option.getOrThrow(yield* Threads.get("a"));
      const inP = (yield* Threads.listByProject(p)).map((t) => t.id);
      const inQ = (yield* Threads.listByProject(q)).map((t) => t.id);
      return { childless, parent, moved, inP, inQ, q };
    }),
  );
  expect(r.childless).toBe(false);
  expect(r.parent).toBe(true);
  expect(r.moved.projectId).toBe(r.q);
  expect(r.moved.updatedAt).not.toBe("2026-01-01T00:00:01Z");
  expect(r.inP).toEqual(["b"]);
  expect(r.inQ).toEqual(["a"]);
});

test("a session transcript is copied to the CLI's folder for the new project path", async () => {
  const config = freshDir();
  const from = "/Users/x/old-proj";
  const to = "/Users/x/new.proj";
  const session = "0b4e6c1e-1111-4222-8333-944445555666";
  await mkdir(join(config, "projects", "-Users-x-old-proj", session), { recursive: true });
  await writeFile(join(config, "projects", "-Users-x-old-proj", `${session}.jsonl`), "{}\n");
  await writeFile(join(config, "projects", "-Users-x-old-proj", session, "agent.jsonl"), "sub\n");
  expect(await copySessionToCwd(config, session, from, to)).toBe(true);
  expect(await readFile(join(config, "projects", "-Users-x-new-proj", `${session}.jsonl`), "utf8")).toBe("{}\n");
  expect(await readFile(join(config, "projects", "-Users-x-new-proj", session, "agent.jsonl"), "utf8")).toBe("sub\n");
  // Nothing to copy, or an id that is not one: false.
  expect(await copySessionToCwd(config, "missing", from, to)).toBe(false);
  expect(await copySessionToCwd(config, "../x", from, to)).toBe(false);
});
