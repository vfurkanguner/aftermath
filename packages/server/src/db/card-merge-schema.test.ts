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

/** C3 Task 1: migration 0036 (`card_merge`) and the card's merge-queue fields. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "card-merge-schema-"));
  dirs.push(dir);
  return dir;
};

const boot = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie));

const bootBefore0036 = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < "0036"));
  const layer = Layer.provideMerge(
    SqliteMigrator.layer({ loader: Migrator.fromRecord(earlier) }),
    SqliteClient.layer({ filename: join(dataDir, DB_FILE) }),
  );
  return Effect.runPromise(body.pipe(Effect.provide(layer), Effect.scoped, Effect.orDie));
};

const seedCard = (dataDir: string, column: "merge" | "done" | "test" | "in_progress" = "test", id = "card-1", rank = "a0") =>
  Effect.gen(function* () {
    const project = yield* Projects.insertOrGet({ name: "p", path: join(dataDir, "proj") });
    const card = yield* Cards.insert({
      id,
      projectId: project.id,
      column,
      rank,
      title: "t",
      description: "",
      agent: "claude",
      model: "m",
      permissionMode: "auto",
      accountId: "claude-default",
    });
    return card.id;
  });

const read = (id: string) => Cards.get(id).pipe(Effect.map(Option.getOrThrow));

test("0036_card_merge is in the list, numbered without gaps", () => {
  const keys = Object.keys(migrations);
  expect(keys[35]).toBe("0036_card_merge");
  keys.forEach((key, i) => expect(key.slice(0, 4)).toBe(String(i + 1).padStart(4, "0")));
});

test("an existing card gains empty merge fields; the migration runs again without change", async () => {
  const dir = freshDir();
  await bootBefore0036(
    dir,
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      const sql = yield* SqlClient.SqlClient;
      const now = new Date().toISOString();
      yield* sql`INSERT INTO cards (id, project_id, column_id, rank, title, description, agent, model, permission_mode, account_id, created_at, updated_at)
        VALUES ('card-1', ${project.id}, 'done', 'a0', 't', '', 'claude', 'm', 'auto', 'claude-default', ${now}, ${now})`;
    }),
  );
  await boot(
    dir,
    Effect.gen(function* () {
      const before = yield* read("card-1");
      expect(before).toMatchObject({
        mergeState: null,
        mergeReason: null,
        mergeQueuedAt: null,
        mergeQueuedBy: null,
        mergedSha: null,
      });
      yield* migrations["0036_card_merge"];
      expect(yield* read("card-1")).toEqual(before);
    }),
  );
});

test("enqueueMerge queues a card in Merge, with when and by whom", async () => {
  const dir = freshDir();
  await boot(
    dir,
    Effect.gen(function* () {
      const id = yield* seedCard(dir, "merge");
      const t0 = Date.now();
      expect(yield* Cards.enqueueMerge(id, "pipeline")).toBe(true);
      const card = yield* read(id);
      expect(card).toMatchObject({ mergeState: "queued", mergeReason: null, mergeQueuedBy: "pipeline" });
      expect(card.mergeQueuedAt).toBeGreaterThanOrEqual(t0);
    }),
  );
});

test("enqueueMerge leaves a card outside Merge, or already in the queue, alone", async () => {
  const dir = freshDir();
  await boot(
    dir,
    Effect.gen(function* () {
      const out = yield* seedCard(dir, "test", "out", "a0");
      expect(yield* Cards.enqueueMerge(out, "owner")).toBe(false);
      expect((yield* read(out)).mergeState).toBeNull();

      const inQueue = yield* seedCard(dir, "merge", "in", "a1");
      yield* Cards.enqueueMerge(inQueue, "pipeline");
      const first = yield* read(inQueue);
      yield* Cards.setMerge(inQueue, { state: "merging", reason: "typecheck" });
      expect(yield* Cards.enqueueMerge(inQueue, "owner")).toBe(false);
      expect(yield* read(inQueue)).toMatchObject({
        mergeState: "merging",
        mergeQueuedBy: "pipeline",
        mergeQueuedAt: first.mergeQueuedAt,
      });
    }),
  );
});

test("a failed card in Merge is queued again (the Merge button)", async () => {
  const dir = freshDir();
  await boot(
    dir,
    Effect.gen(function* () {
      const id = yield* seedCard(dir, "merge");
      yield* Cards.enqueueMerge(id, "pipeline");
      yield* Cards.setMerge(id, { state: "failed", reason: "changed after its approval" });
      expect(yield* Cards.enqueueMerge(id, "owner")).toBe(true);
      expect(yield* read(id)).toMatchObject({ mergeState: "queued", mergeReason: null, mergeQueuedBy: "owner" });
    }),
  );
});

test("setMerge records the state, its reason and the merged sha", async () => {
  const dir = freshDir();
  await boot(
    dir,
    Effect.gen(function* () {
      const id = yield* seedCard(dir, "merge");
      yield* Cards.enqueueMerge(id, "pipeline");
      yield* Cards.setMerge(id, { state: "merged", reason: null, mergedSha: "s".repeat(40) });
      expect(yield* read(id)).toMatchObject({ mergeState: "merged", mergeReason: null, mergedSha: "s".repeat(40) });
      // Without a sha the recorded one stays (a later revert keeps what it reverts).
      yield* Cards.setMerge(id, { state: "reverted", reason: null });
      expect(yield* read(id)).toMatchObject({ mergeState: "reverted", mergedSha: "s".repeat(40) });
    }),
  );
});

test("leaving Merge clears the merge state (any move out)", async () => {
  const dir = freshDir();
  await boot(
    dir,
    Effect.gen(function* () {
      const id = yield* seedCard(dir, "merge");
      yield* Cards.enqueueMerge(id, "owner");
      yield* Cards.setMerge(id, { state: "waiting", reason: "detached HEAD" });
      yield* Cards.move(id, "in_progress", "a0");
      expect(yield* read(id)).toMatchObject({
        mergeState: null,
        mergeReason: null,
        mergeQueuedAt: null,
        mergeQueuedBy: null,
      });
    }),
  );
});

test("a move within Merge keeps the state; a state set after leaving Merge survives later moves until Merge", async () => {
  const dir = freshDir();
  await boot(
    dir,
    Effect.gen(function* () {
      const id = yield* seedCard(dir, "merge");
      yield* Cards.enqueueMerge(id, "pipeline");
      yield* Cards.move(id, "merge", "a5");
      expect((yield* read(id)).mergeState).toBe("queued");

      // Sent back with a conflict: the badge stays through In progress → Review …
      yield* Cards.move(id, "in_progress", "a0");
      yield* Cards.setMerge(id, { state: "conflict", reason: "Conflict with main in: a.ts" });
      yield* Cards.move(id, "review", "a0");
      expect((yield* read(id)).mergeState).toBe("conflict");
      // … and is cleared when the card enters Merge again (it is queued afresh there).
      yield* Cards.move(id, "merge", "a0");
      expect((yield* read(id)).mergeState).toBeNull();
    }),
  );
});
