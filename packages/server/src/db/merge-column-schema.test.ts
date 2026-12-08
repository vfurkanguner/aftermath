import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB_FILE, type MergeState } from "@aftermath/contracts";
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node";
import { Effect, Layer, Option } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import * as Cards from "./cards.js";
import { dbLayer } from "./client.js";
import { migrations } from "./migrations.js";
import * as Projects from "./projects.js";

/** 2026-12-07: migration 0046 (`merge_column`): the Merge column, and the queue's cards moved into it. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "merge-column-schema-"));
  dirs.push(dir);
  return dir;
};

const boot = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie));

const bootBefore0046 = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < "0046"));
  const layer = Layer.provideMerge(
    SqliteMigrator.layer({ loader: Migrator.fromRecord(earlier) }),
    SqliteClient.layer({ filename: join(dataDir, DB_FILE) }),
  );
  return Effect.runPromise(body.pipe(Effect.provide(layer), Effect.scoped, Effect.orDie));
};

const seed = (dataDir: string, id: string, column: "done" | "in_progress", rank: string, state: MergeState | null) =>
  Effect.gen(function* () {
    const project = yield* Projects.insertOrGet({ name: "p", path: join(dataDir, "proj") });
    const sql = yield* SqlClient.SqlClient;
    // Raw SQL: `Cards.insert` reads back columns later migrations add (0052's).
    const now = new Date().toISOString();
    yield* sql`INSERT INTO cards (id, project_id, column_id, rank, title, description, agent, model, permission_mode, account_id, created_at, updated_at)
      VALUES (${id}, ${project.id}, ${column}, ${rank}, ${id}, '', 'claude', 'm', 'auto', 'claude-default', ${now}, ${now})`;
    if (state !== null) {
      yield* sql`UPDATE cards SET merge_state = ${state}, merge_reason = ${`r-${id}`}, merge_queued_at = 5,
        merge_queued_by = 'pipeline', merged_sha = ${state === "merged" || state === "reverted" ? "s".repeat(40) : null}
        WHERE id = ${id}`;
    }
  });

const read = (id: string) => Cards.get(id).pipe(Effect.map(Option.getOrThrow));

test("0046_merge_column is in the list, numbered without gaps", () => {
  const keys = Object.keys(migrations);
  expect(keys[45]).toBe("0046_merge_column");
  keys.forEach((key, i) => expect(key.slice(0, 4)).toBe(String(i + 1).padStart(4, "0")));
});

test("before 0046 no card can be in Merge; after it, the queue's Done cards are in Merge and merged ones stay in Done", async () => {
  const dir = freshDir();
  await bootBefore0046(
    dir,
    Effect.gen(function* () {
      yield* seed(dir, "queued", "done", "a0", "queued");
      yield* seed(dir, "merging", "done", "a1", "merging");
      yield* seed(dir, "waiting", "done", "a2", "waiting");
      yield* seed(dir, "failed", "done", "a3", "failed");
      yield* seed(dir, "conflict", "done", "a4", "conflict");
      yield* seed(dir, "merged", "done", "a5", "merged");
      yield* seed(dir, "reverted", "done", "a6", "reverted");
      yield* seed(dir, "plain", "done", "a7", null);
      // Sent back with a conflict: in In progress, its badge kept; not a Done card.
      yield* seed(dir, "back", "in_progress", "a0", "conflict");
      const refused = yield* Effect.exit(Cards.move("plain", "merge", "b0"));
      expect(refused._tag).toBe("Failure");
    }),
  );
  await boot(
    dir,
    Effect.gen(function* () {
      for (const id of ["queued", "merging", "waiting", "failed", "conflict"]) {
        const card = yield* read(id);
        expect(card.column).toBe("merge");
        // Its place in the queue and why are kept.
        expect(card).toMatchObject({ mergeState: id, mergeReason: `r-${id}`, mergeQueuedAt: 5, mergeQueuedBy: "pipeline" });
      }
      // The queue's order: rank kept (unique in Done, so in the empty Merge too).
      expect((yield* read("waiting")).rank).toBe("a2");
      for (const id of ["merged", "reverted", "plain"]) expect((yield* read(id)).column).toBe("done");
      expect(yield* read("merged")).toMatchObject({ mergeState: "merged", mergedSha: "s".repeat(40) });
      expect(yield* read("back")).toMatchObject({ column: "in_progress", mergeState: "conflict" });
      // The column takes cards now.
      yield* Cards.move("plain", "merge", "b0");
      expect((yield* read("plain")).column).toBe("merge");
    }),
  );
  // Idempotent: a second boot changes nothing.
  await boot(
    dir,
    Effect.gen(function* () {
      expect((yield* read("queued")).column).toBe("merge");
      expect((yield* read("merged")).column).toBe("done");
    }),
  );
});

test("Merge → Done keeps the merge state; leaving them both for a work column clears it", async () => {
  const dir = freshDir();
  await boot(
    dir,
    Effect.gen(function* () {
      yield* seed(dir, "c", "in_progress", "a0", null);
      yield* Cards.move("c", "merge", "a0");
      yield* Cards.enqueueMerge("c", "owner");
      yield* Cards.setMerge("c", { state: "merged", reason: null, mergedSha: "s".repeat(40) });
      yield* Cards.move("c", "done", "a0");
      expect(yield* read("c")).toMatchObject({ column: "done", mergeState: "merged", mergeQueuedBy: "owner" });
      yield* Cards.move("c", "backlog", "a0");
      expect(yield* read("c")).toMatchObject({ column: "backlog", mergeState: null, mergedSha: "s".repeat(40) });
    }),
  );
});
