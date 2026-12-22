import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB_FILE } from "@aftermath/contracts";
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node";
import { Effect, Layer, Option } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { resolveCardKeys, resolvePlanCardKeys } from "../kanban/agent-tools.js";
import { cardKeyHit } from "../search/query.js";
import * as CardKeys from "./card-keys.js";
import * as Cards from "./cards.js";
import { dbLayer } from "./client.js";
import { migrations } from "./migrations.js";
import * as Projects from "./projects.js";

/** Card keys: migration 0081 (the backfill), a new card's number, the key lookup and the project key. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "card-keys-"));
  dirs.push(dir);
  return dir;
};

const boot = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie));

const bootBefore0081 = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < "0081"));
  const layer = Layer.provideMerge(
    SqliteMigrator.layer({ loader: Migrator.fromRecord(earlier) }),
    SqliteClient.layer({ filename: join(dataDir, DB_FILE) }),
  );
  return Effect.runPromise(body.pipe(Effect.provide(layer), Effect.scoped, Effect.orDie));
};

const base = (projectId: string, id: string) => ({
  id,
  projectId,
  column: "todo" as const,
  rank: `a${id}`,
  title: id,
  description: "",
  agent: "claude" as const,
  model: "m",
  permissionMode: "auto" as const,
  accountId: "claude-default",
});

test("the backfill numbers existing cards in creation order per project and derives each project's key", async () => {
  const dataDir = freshDir();
  await bootBefore0081(
    dataDir,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const [id, name, at] of [
        ["p1", "aftermath", "2026-01-01T00:00:00.000Z"],
        ["p2", "posely-backend", "2026-01-02T00:00:00.000Z"],
        ["p3", "Aftermath Web", "2026-01-03T00:00:00.000Z"],
        ["p4", "after", "2026-01-04T00:00:00.000Z"],
      ] as const) {
        yield* sql`INSERT INTO projects (id, name, path, created_at) VALUES (${id}, ${name}, ${`/tmp/${id}`}, ${at})`;
      }
      // Inserted out of creation order: the numbers follow created_at, not the insert order.
      for (const [id, project, at] of [
        ["c", "p1", "2026-02-03T00:00:00.000Z"],
        ["a", "p1", "2026-02-01T00:00:00.000Z"],
        ["x", "p2", "2026-02-05T00:00:00.000Z"],
        ["b", "p1", "2026-02-02T00:00:00.000Z"],
      ] as const) {
        yield* sql`INSERT INTO cards (id, project_id, column_id, rank, title, description, agent, model, permission_mode, account_id, created_at, updated_at)
          VALUES (${id}, ${project}, 'backlog', ${`a${id}`}, ${id}, '', 'claude', 'm', 'auto', 'claude-default', ${at}, ${at})`;
      }
    }),
  );
  const out = await boot(
    dataDir,
    Effect.gen(function* () {
      const projects = yield* Projects.list();
      const cards = yield* Effect.forEach(["a", "b", "c", "x"], (id) => Cards.get(id).pipe(Effect.map(Option.getOrThrow)));
      // The sequence goes on past the backfill.
      const d = yield* Cards.insert(base("p1", "d"));
      const y = yield* Cards.insert(base("p2", "y"));
      const empty = yield* Cards.insert(base("p4", "first"));
      return { projects, cards, d, y, empty };
    }),
  );
  expect(out.projects.map((p) => p.cardKey)).toEqual(["AFT", "PB", "AW", "AFT2"]);
  expect(out.cards.map((c) => [c.id, c.number, c.key])).toEqual([
    ["a", 1, "AFT-1"],
    ["b", 2, "AFT-2"],
    ["c", 3, "AFT-3"],
    ["x", 1, "PB-1"],
  ]);
  expect([out.d.key, out.y.key, out.empty.key]).toEqual(["AFT-4", "PB-2", "AFT2-1"]);
});

test("a new project gets its key; numbers increment and are never reused after a delete", async () => {
  const out = await boot(
    freshDir(),
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "aftermath", path: "/tmp/aftermath" });
      const again = yield* Projects.insertOrGet({ name: "aftermath", path: "/tmp/aftermath" });
      const one = yield* Cards.insert(base(project.id, "one"));
      const two = yield* Cards.insert(base(project.id, "two"));
      yield* Cards.remove("two");
      const three = yield* Cards.insert(base(project.id, "three"));
      // A failed insert (its rank taken) gives its number back.
      const clash = yield* Cards.insert({ ...base(project.id, "clash"), rank: "aone" }).pipe(Effect.exit);
      const four = yield* Cards.insert(base(project.id, "four"));
      return { project, again, one, two, three, clash, four };
    }),
  );
  expect(out.project.cardKey).toBe("AFT");
  expect(out.again.cardKey).toBe("AFT");
  expect([out.one.key, out.two.key, out.three.key, out.four.key]).toEqual(["AFT-1", "AFT-2", "AFT-3", "AFT-4"]);
  expect(out.clash._tag).toBe("Failure");
});

test("a sequence left behind its cards (a restored project row) skips past the highest number", async () => {
  const out = await boot(
    freshDir(),
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const p = yield* Projects.insertOrGet({ name: "aftermath", path: "/tmp/a" });
      for (const id of ["a", "b", "c", "d"]) yield* Cards.insert(base(p.id, id));
      // 2026-12-22: next_card_number 635 with AFT-638 on the board made every create fail.
      yield* sql`UPDATE projects SET next_card_number = 2 WHERE id = ${p.id}`;
      const e = yield* Cards.insert(base(p.id, "e"));
      const f = yield* Cards.insert(base(p.id, "f"));
      return { e, f };
    }),
  );
  expect([out.e.key, out.f.key]).toEqual(["AFT-5", "AFT-6"]);
});

test("lookup by key (any case), the board tools' key params, and a renamed project key", async () => {
  const out = await boot(
    freshDir(),
    Effect.gen(function* () {
      const p = yield* Projects.insertOrGet({ name: "aftermath", path: "/tmp/a" });
      const q = yield* Projects.insertOrGet({ name: "broworks", path: "/tmp/b" });
      yield* Cards.insert(base(p.id, "a1"));
      yield* Cards.insert(base(p.id, "a2"));
      yield* Cards.insert(base(q.id, "b1"));
      const byKey = yield* CardKeys.cardIdByKey("AFT-2");
      const lower = yield* CardKeys.cardIdByKey(" aft-1 ");
      const missing = yield* CardKeys.cardIdByKey("AFT-9");
      const notAKey = yield* CardKeys.cardIdByKey("a1");
      const tools = yield* resolveCardKeys({ cardId: "aft-2", goalId: "BRO-1", parentId: "AFT-99", dependsOn: "AFT-1, a2,BRO-1", title: "AFT-1" });
      const untouched = { cardId: "a1" };
      const same = yield* resolveCardKeys(untouched);
      const invalid = yield* CardKeys.setProjectKey(p.id, "1x").pipe(Effect.flip);
      const taken = yield* CardKeys.setProjectKey(p.id, "bro").pipe(Effect.flip);
      const renamed = yield* CardKeys.setProjectKey(p.id, "aft9");
      const after = Option.getOrThrow(yield* Cards.get("a2"));
      const oldKey = yield* CardKeys.cardIdByKey("AFT-2");
      return { byKey, lower, missing, notAKey, tools, same, untouched, invalid, taken, renamed, after, oldKey };
    }),
  );
  expect([out.byKey, out.lower, out.missing, out.notAKey]).toEqual(["a2", "a1", null, null]);
  expect(out.tools).toEqual({ cardId: "a2", goalId: "b1", parentId: "AFT-99", dependsOn: "a1,a2,b1", title: "AFT-1" });
  expect(out.same).toBe(out.untouched);
  expect([out.invalid._tag, out.taken._tag, out.renamed]).toEqual(["ProjectKeyInvalid", "ProjectKeyTaken", "AFT9"]);
  expect(out.after.key).toBe("AFT9-2");
  expect(out.oldKey).toBeNull();
});

test("search: a card's key finds that card, within the project filters", async () => {
  const out = await boot(
    freshDir(),
    Effect.gen(function* () {
      const p = yield* Projects.insertOrGet({ name: "aftermath", path: "/tmp/a" });
      const q = yield* Projects.insertOrGet({ name: "broworks", path: "/tmp/b" });
      yield* Cards.insert({ ...base(p.id, "a1"), title: "Fix the login" });
      const hit = yield* cardKeyHit("aft-1", null);
      const inProject = yield* cardKeyHit("AFT-1", p.id);
      const otherProject = yield* cardKeyHit("AFT-1", q.id);
      const outOfScope = yield* cardKeyHit("AFT-1", null, [q.id]);
      const none = yield* cardKeyHit("AFT-2", null);
      const text = yield* cardKeyHit("login", null);
      return { hit, inProject, otherProject, outOfScope, none, text };
    }),
  );
  expect(out.hit).toMatchObject({ kind: "card", id: "a1", cardId: "a1", title: "Fix the login" });
  expect(out.inProject?.id).toBe("a1");
  expect([out.otherProject, out.outOfScope, out.none, out.text]).toEqual([null, null, null, null]);
});

test("the backfill stays linear on a large project, and a re-run numbers stragglers past the highest number", async () => {
  const dataDir = freshDir();
  const N = 20_000;
  await bootBefore0081(
    dataDir,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO projects (id, name, path, created_at) VALUES ('big', 'aftermath', '/tmp/big', '2026-01-01T00:00:00.000Z')`;
      // Created in the reverse of their insert order: the numbers must follow created_at.
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let i = 0; i < N; i++) {
            const at = new Date(Date.UTC(2026, 0, 1) + (N - i) * 1000).toISOString();
            yield* sql`INSERT INTO cards (id, project_id, column_id, rank, title, description, agent, model, permission_mode, account_id, created_at, updated_at)
              VALUES (${`c${i}`}, 'big', 'backlog', ${`a${String(i).padStart(6, "0")}`}, ${`c${i}`}, '', 'claude', 'm', 'auto', 'claude-default', ${at}, ${at})`;
          }
        }),
      );
    }),
  );
  const started = performance.now();
  const out = await boot(
    dataDir,
    Effect.gen(function* () {
      const tookMs = performance.now() - started;
      const sql = yield* SqlClient.SqlClient;
      const ends = yield* sql<{ id: string; number: number }>`SELECT id, number FROM cards WHERE id IN ('c0', ${`c${N - 1}`}) ORDER BY number`;
      const distinct = (yield* sql<{ n: number }>`SELECT COUNT(DISTINCT number) AS n FROM cards WHERE project_id = 'big'`)[0]!.n;
      // A card left without a number (written outside Cards.insert): the migration run again gives
      // it the next number after the project's highest, and keeps every other card's.
      yield* sql`INSERT INTO cards (id, project_id, column_id, rank, title, description, agent, model, permission_mode, account_id, created_at, updated_at)
        VALUES ('late', 'big', 'backlog', 'zlate', 'late', '', 'claude', 'm', 'auto', 'claude-default', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z')`;
      yield* CardKeys.cardKeysMigration;
      const late = Option.getOrThrow(yield* Cards.get("late"));
      const first = Option.getOrThrow(yield* Cards.get(`c${N - 1}`));
      const next = yield* Cards.insert(base("big", "next"));
      return { tookMs, ends, distinct, late, first, next };
    }),
  );
  // The last inserted card was created first.
  expect(out.ends).toEqual([
    { id: `c${N - 1}`, number: 1 },
    { id: "c0", number: N },
  ]);
  expect(out.distinct).toBe(N);
  expect([out.late.number, out.first.number, out.next.number]).toEqual([N + 1, 1, N + 2]);
  // Boot with the whole migration list (0081 on 20k cards): seconds, not the quadratic minutes.
  expect(out.tookMs).toBeLessThan(10_000);
}, 30_000);

test("board_propose_plan: card keys in a plan's cardId and dependsOn become uuids; the plan's own handles stay", async () => {
  const out = await boot(
    freshDir(),
    Effect.gen(function* () {
      const p = yield* Projects.insertOrGet({ name: "aftermath", path: "/tmp/a" });
      yield* Cards.insert(base(p.id, "a1"));
      yield* Cards.insert(base(p.id, "a2"));
      const plan = yield* resolvePlanCardKeys([
        { key: "1", title: "x", cardId: "aft-2", dependsOn: ["AFT-1", "2", "AFT-99", "a1"] },
        // A handle that looks like a key is the plan's own, never a card.
        { key: "AFT-1", title: "y", dependsOn: ["1"] },
        { key: "3", title: "z", dependsOn: ["AFT-1"] },
      ]);
      const notArray = yield* resolvePlanCardKeys("nope");
      return { plan, notArray };
    }),
  );
  expect(out.plan).toEqual([
    { key: "1", title: "x", cardId: "a2", dependsOn: ["AFT-1", "2", "AFT-99", "a1"] },
    { key: "AFT-1", title: "y", dependsOn: ["1"] },
    { key: "3", title: "z", dependsOn: ["AFT-1"] },
  ]);
  expect(out.notArray).toBe("nope");
});

test("a project whose derived key was taken in the meantime retries with fresh keys and is never left keyless", async () => {
  const dataDir = freshDir();
  const key = await boot(
    dataDir,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO projects (id, name, path, created_at, card_key) VALUES ('a', 'aftermath', '/tmp/a', '2026-01-01T00:00:00.000Z', 'AFT')`;
      yield* sql`INSERT INTO projects (id, name, path, created_at) VALUES ('b', 'after', '/tmp/b', '2026-01-02T00:00:00.000Z')`;
      const row = Option.getOrThrow(yield* Projects.get("b"));
      // A stale snapshot from before 'a' took AFT: the first UPDATE breaks the unique index.
      yield* Projects.ensureKey(row, new Map());
      const rows = yield* sql<{ readonly k: string | null }>`SELECT card_key AS k FROM projects WHERE id = 'b'`;
      return rows[0]?.k ?? null;
    }),
  );
  expect(key).not.toBeNull();
  expect(key).not.toBe("AFT");
});
