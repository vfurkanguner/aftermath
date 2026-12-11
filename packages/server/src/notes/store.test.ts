import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB_FILE, NOTE_TITLE_MAX_CHARS } from "@aftermath/contracts";
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node";
import { Effect, Layer, Option } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import { migrations } from "../db/migrations.js";
import * as Projects from "../db/projects.js";
import * as Notes from "./store.js";

/** The side panel's Notes: migration 0057 and the note store. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "notes-store-"));
  dirs.push(dir);
  return dir;
};

const boot = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie));

const bootBefore0057 = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < "0057"));
  const layer = Layer.provideMerge(
    SqliteMigrator.layer({ loader: Migrator.fromRecord(earlier) }),
    SqliteClient.layer({ filename: join(dataDir, DB_FILE) }),
  );
  return Effect.runPromise(body.pipe(Effect.provide(layer), Effect.scoped, Effect.orDie));
};

const project = (dataDir: string, name = "p") =>
  Projects.insertOrGet({ name, path: join(dataDir, name) }).pipe(Effect.map((p) => p.id));

const must = <A>(o: Option.Option<A>): A => Option.getOrThrow(o);

/** Waits for the next millisecond, so two writes get different times. */
const tick = Effect.promise(() => new Promise<void>((r) => setTimeout(r, 3)));

test("0057 is the next migration after 0056", () => {
  const keys = Object.keys(migrations);
  expect(keys[keys.indexOf("0056_goal_plans") + 1]).toBe("0057_notes");
});

test("0057 adds the notes table to a database made before it, keeping its rows", async () => {
  const dir = freshDir();
  const projectId = await bootBefore0057(
    dir,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const tables = yield* sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'notes'`;
      expect(tables).toEqual([]);
      return yield* project(dir);
    }),
  );
  await boot(
    dir,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const cols = yield* sql<{ name: string }>`SELECT name FROM pragma_table_info('notes')`;
      expect(cols.map((c) => c.name)).toEqual([
        "id",
        "project_id",
        "title",
        "body",
        "created_at",
        "updated_at",
        "pinned",
        "archived_at",
      ]);
      // The project made before the migration is still there, and takes a note.
      const id = yield* Notes.create(projectId, "t", "b");
      expect(must(yield* Notes.get(id)).projectId).toBe(projectId);
    }),
  );
});

test("create, read back, update; an unchanged save keeps updated_at", async () => {
  const dir = freshDir();
  await boot(
    dir,
    Effect.gen(function* () {
      const projectId = yield* project(dir);
      const id = yield* Notes.create(projectId, "  Plan \n for   today ", "# Hello");
      const created = must(yield* Notes.get(id));
      expect(created).toMatchObject({ projectId, title: "Plan for today", body: "# Hello", pinned: false, archivedMs: null });
      expect(created.updatedMs).toBe(created.createdMs);

      yield* tick;
      expect(yield* Notes.update(id, "Plan for today", "# Hello")).toBe("ok");
      expect(must(yield* Notes.get(id)).updatedMs).toBe(created.updatedMs);

      yield* tick;
      expect(yield* Notes.update(id, "Plan", "# Hello\n\nmore")).toBe("ok");
      const edited = must(yield* Notes.get(id));
      expect(edited).toMatchObject({ title: "Plan", body: "# Hello\n\nmore", createdMs: created.createdMs });
      expect(edited.updatedMs).toBeGreaterThan(created.updatedMs);

      expect(yield* Notes.update("nope", "x", "y")).toBe("missing");
      expect(Option.isNone(yield* Notes.get("nope"))).toBe(true);
    }),
  );
});

test("a title is cut to the cap", () => {
  expect(Array.from(Notes.cleanTitle("x".repeat(NOTE_TITLE_MAX_CHARS + 50))).length).toBe(NOTE_TITLE_MAX_CHARS);
});

test("lists one scope: pinned first, then the most recently updated; Global apart from projects", async () => {
  const dir = freshDir();
  await boot(
    dir,
    Effect.gen(function* () {
      const a = yield* project(dir, "a");
      const b = yield* project(dir, "b");
      const first = yield* Notes.create(a, "first", "");
      yield* tick;
      const second = yield* Notes.create(a, "second", "");
      yield* tick;
      const third = yield* Notes.create(a, "third", "");
      yield* Notes.create(b, "other project", "");
      const global = yield* Notes.create(null, "global", "");

      expect((yield* Notes.list(a)).map((n) => n.id)).toEqual([third, second, first]);
      expect(yield* Notes.setPinned(first, true)).toBe(true);
      expect((yield* Notes.list(a)).map((n) => n.id)).toEqual([first, third, second]);
      // Pinning does not count as an edit.
      expect(must(yield* Notes.get(first)).updatedMs).toBeLessThan(must(yield* Notes.get(third)).updatedMs);

      yield* tick;
      yield* Notes.update(second, "second", "edited");
      expect((yield* Notes.list(a)).map((n) => n.id)).toEqual([first, second, third]);

      expect((yield* Notes.list(null)).map((n) => n.id)).toEqual([global]);
      expect((yield* Notes.list(b)).map((n) => n.title)).toEqual(["other project"]);
      expect(yield* Notes.setPinned("nope", true)).toBe(false);
    }),
  );
});

test("archive keeps the note (listed, with its time) and restore brings it back", async () => {
  const dir = freshDir();
  await boot(
    dir,
    Effect.gen(function* () {
      const p = yield* project(dir);
      const id = yield* Notes.create(p, "t", "body");
      expect(yield* Notes.setArchived(id, true)).toBe(true);
      const archived = must(yield* Notes.get(id));
      expect(archived.archivedMs).not.toBeNull();
      // A second archive keeps the first time.
      yield* tick;
      yield* Notes.setArchived(id, true);
      expect(must(yield* Notes.get(id)).archivedMs).toBe(archived.archivedMs);
      expect((yield* Notes.list(p)).map((n) => n.id)).toEqual([id]);

      expect(yield* Notes.setArchived(id, false)).toBe(true);
      expect(must(yield* Notes.get(id))).toMatchObject({ archivedMs: null, body: "body" });
      expect(yield* Notes.setArchived("nope", true)).toBe(false);
    }),
  );
});

test("an archived note is not edited until restored", async () => {
  const dir = freshDir();
  await boot(
    dir,
    Effect.gen(function* () {
      const p = yield* project(dir);
      const id = yield* Notes.create(p, "t", "body");
      yield* Notes.setArchived(id, true);
      expect(yield* Notes.update(id, "t", "changed")).toBe("archived");
      expect(must(yield* Notes.get(id)).body).toBe("body");
      yield* Notes.setArchived(id, false);
      expect(yield* Notes.update(id, "t", "changed")).toBe("ok");
      expect(must(yield* Notes.get(id)).body).toBe("changed");
    }),
  );
});

test("an edit based on an older version than the stored one is refused (stale)", async () => {
  const dir = freshDir();
  await boot(
    dir,
    Effect.gen(function* () {
      const p = yield* project(dir);
      const id = yield* Notes.create(p, "t", "v1");
      const base = must(yield* Notes.get(id)).updatedMs;
      yield* tick;
      // Window A saves from the version it loaded.
      expect(yield* Notes.update(id, "t", "v2 from A", base)).toBe("ok");
      // Window B still holds v1: its save would drop A's edit.
      expect(yield* Notes.update(id, "t", "v1 plus B", base)).toBe("stale");
      expect(must(yield* Notes.get(id)).body).toBe("v2 from A");
      // From the current version it saves.
      const current = must(yield* Notes.get(id)).updatedMs;
      expect(yield* Notes.update(id, "t", "v3", current)).toBe("ok");
    }),
  );
});

test("a removed project takes its notes; Global notes stay", async () => {
  const dir = freshDir();
  await boot(
    dir,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const p = yield* project(dir);
      const own = yield* Notes.create(p, "own", "");
      const global = yield* Notes.create(null, "global", "");
      yield* sql`DELETE FROM projects WHERE id = ${p}`;
      expect(Option.isNone(yield* Notes.get(own))).toBe(true);
      expect(Option.isSome(yield* Notes.get(global))).toBe(true);
      expect(yield* Notes.projectExists(p)).toBe(false);
    }),
  );
});
