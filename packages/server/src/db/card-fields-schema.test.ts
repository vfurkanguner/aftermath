import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB_FILE } from "@aftermath/contracts";
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node";
import { Effect, Layer, Option } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import * as Cards from "./cards.js";
import { dbLayer } from "./client.js";
import { migrations } from "./migrations.js";
import * as Projects from "./projects.js";

/** Card fields: migration 0065 (priority, type, bug proof), the stored defaults and the aging read. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "card-fields-schema-"));
  dirs.push(dir);
  return dir;
};

const boot = <A>(dataDir: string, body: Effect.Effect<A, never, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie));

const bootBefore0065 = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < "0065"));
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

test("existing cards get Medium (a follow-up card Low) and no type; new cards store what they are given", async () => {
  const dataDir = freshDir();
  await bootBefore0065(
    dataDir,
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dataDir, "proj") });
      const sql = yield* SqlClient.SqlClient;
      const now = new Date().toISOString();
      for (const [id, kind] of [
        ["old", null],
        ["oldFollowUp", "follow-up"],
      ] as const) {
        yield* sql`INSERT INTO cards (id, project_id, column_id, rank, title, description, agent, model, permission_mode, account_id, kind, created_at, updated_at)
          VALUES (${id}, ${project.id}, 'backlog', ${`a${id}`}, ${id}, '', 'claude', 'm', 'auto', 'claude-default', ${kind}, ${now}, ${now})`;
      }
    }),
  );
  const out = await boot(
    dataDir,
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dataDir, "proj") });
      const old = Option.getOrThrow(yield* Cards.get("old"));
      const oldFollowUp = Option.getOrThrow(yield* Cards.get("oldFollowUp"));
      const plain = yield* Cards.insert(base(project.id, "plain"));
      const followUp = yield* Cards.insert({ ...base(project.id, "fu"), kind: "follow-up" });
      const harness = yield* Cards.insert({ ...base(project.id, "h"), priority: "urgent", cardType: "bug" });
      yield* Cards.setPriority("plain", "high");
      yield* Cards.setCardType("plain", "chore");
      yield* Cards.setBugProof("h", '{"testFile":"a"}');
      const plainAfter = Option.getOrThrow(yield* Cards.get("plain"));
      const harnessAfter = Option.getOrThrow(yield* Cards.get("h"));
      const since = yield* Cards.todoSince(["plain", "h", "old", "missing"]);
      return { old, oldFollowUp, plain, followUp, harness, plainAfter, harnessAfter, since };
    }),
  );
  expect([out.old.priority, out.old.cardType, out.old.bugProof]).toEqual(["medium", null, null]);
  expect(out.oldFollowUp.priority).toBe("low");
  expect([out.plain.priority, out.plain.cardType]).toEqual(["medium", null]);
  expect(out.followUp.priority).toBe("low");
  expect([out.harness.priority, out.harness.cardType]).toEqual(["urgent", "bug"]);
  expect([out.plainAfter.priority, out.plainAfter.cardType]).toEqual(["high", "chore"]);
  expect(out.harnessAfter.bugProof).toBe('{"testFile":"a"}');
  // Aging: the cards made in To do have entered it (the transitions trigger); one in Backlog has not.
  expect([...out.since.keys()].sort()).toEqual(["h", "plain"]);
});

test("AFT-609: existing cards have no acceptance tests and the gate off; both store and clear", async () => {
  const dataDir = freshDir();
  const out = await boot(
    dataDir,
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dataDir, "proj") });
      const fresh = yield* Cards.insert(base(project.id, "f"));
      yield* Cards.setAcceptance("f", '{"tests":[]}');
      yield* Cards.setAcceptanceGate("f", true);
      const set = Option.getOrThrow(yield* Cards.get("f"));
      yield* Cards.setAcceptance("f", null);
      yield* Cards.setAcceptanceGate("f", false);
      const cleared = Option.getOrThrow(yield* Cards.get("f"));
      return { fresh, set, cleared };
    }),
  );
  expect([out.fresh.acceptance, out.fresh.acceptanceGate]).toEqual([null, 0]);
  expect([out.set.acceptance, out.set.acceptanceGate]).toEqual(['{"tests":[]}', 1]);
  expect([out.cleared.acceptance, out.cleared.acceptanceGate]).toEqual([null, 0]);
});

test("doneSince: when each card last moved into Done (the Done column sorts by it)", async () => {
  const out = await boot(
    freshDir(),
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: "/tmp/p" });
      yield* Cards.insert(base(project.id, "a"));
      yield* Cards.insert(base(project.id, "b"));
      yield* Cards.move("a", "done", "a0");
      const sql = yield* SqlClient.SqlClient;
      const first = (yield* sql<{ at: string }>`SELECT MAX(at) AS at FROM card_transitions WHERE card_id = 'a' AND value = 'done'`)[0]!.at;
      // Out of Done and back: the last move counts.
      yield* Effect.sleep("5 millis");
      yield* Cards.move("a", "review", "a0");
      yield* Cards.move("a", "done", "a0");
      return { first, since: yield* Cards.doneSince(["a", "b", "missing"]) };
    }).pipe(Effect.orDie),
  );
  expect([...out.since.keys()]).toEqual(["a"]);
  expect(out.since.get("a")! > out.first).toBe(true);
});

test("doneSince: a Done card with no transition into Done keeps a time later writes do not move", async () => {
  const out = await boot(
    freshDir(),
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: "/tmp/p" });
      yield* Cards.insert(base(project.id, "old"));
      yield* Cards.insert(base(project.id, "ran"));
      const sql = yield* SqlClient.SqlClient;
      // Reached Done before transitions were recorded: no `card_transitions` row into Done.
      yield* sql`UPDATE cards SET column_id = 'done', created_at = '2026-01-01T00:00:00.000Z' WHERE id IN ('old', 'ran')`;
      yield* sql`DELETE FROM card_transitions WHERE card_id IN ('old', 'ran') AND value = 'done'`;
      yield* sql`INSERT INTO card_runs (id, card_id, seq, kind, state, title_snapshot, description_snapshot, content_rev, requested_at, ended_at)
        VALUES ('r1', 'ran', 1, 'work', 'completed', 't', 'd', 0, '2026-02-01T00:00:00.000Z', '2026-02-02T00:00:00.000Z')`;
      const before = yield* Cards.doneSince(["old", "ran"]);
      // A later write (here the automatic round count) bumps `updated_at`, not when it finished.
      yield* Effect.sleep("5 millis");
      yield* Cards.setAutoRounds("old", 2);
      yield* Cards.setAutoRounds("ran", 2);
      return { before, after: yield* Cards.doneSince(["old", "ran"]) };
    }).pipe(Effect.orDie),
  );
  expect(out.after.get("old")).toBe("2026-01-01T00:00:00.000Z");
  expect(out.after.get("ran")).toBe("2026-02-02T00:00:00.000Z");
  expect(out.after).toEqual(out.before);
});
