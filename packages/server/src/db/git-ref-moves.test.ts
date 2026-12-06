import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB_FILE } from "@aftermath/contracts";
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node";
import { Effect, Layer } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "./client.js";
import * as GitRefMoves from "./git-ref-moves.js";
import { migrations } from "./migrations.js";
import * as Projects from "./projects.js";

/** C2 §4: migration 0035 and the ref-move log. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "git-ref-moves-"));
  dirs.push(dir);
  return dir;
};

const boot = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie));

const bootBefore0035 = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < "0035"));
  const layer = Layer.provideMerge(
    SqliteMigrator.layer({ loader: Migrator.fromRecord(earlier) }),
    SqliteClient.layer({ filename: join(dataDir, DB_FILE) }),
  );
  return Effect.runPromise(body.pipe(Effect.provide(layer), Effect.scoped, Effect.orDie));
};

const A = "a".repeat(40);
const B = "b".repeat(40);

test("0035 follows 0034, numbered without gaps", () => {
  const keys = Object.keys(migrations);
  expect(keys[keys.indexOf("0034_run_stop") + 1]).toBe("0035_git_ref_moves");
  keys.forEach((key, i) => expect(key.slice(0, 4)).toBe(String(i + 1).padStart(4, "0")));
});

test("an existing database gains the table; running the migration again changes nothing", async () => {
  const dir = freshDir();
  const projectId = await bootBefore0035(
    dir,
    Projects.insertOrGet({ name: "p", path: join(dir, "proj") }).pipe(Effect.map((p) => p.id)),
  );
  await boot(
    dir,
    Effect.gen(function* () {
      yield* GitRefMoves.record({ projectId, ref: "refs/heads/main", oldSha: A, newSha: B, reason: "sync" });
      // Idempotent: the migration body again leaves the table and its rows.
      yield* migrations["0035_git_ref_moves"];
      const last = yield* GitRefMoves.last(projectId);
      expect(last).toMatchObject({ projectId, ref: "refs/heads/main", oldSha: A, newSha: B, reason: "sync" });
    }),
  );
});

test("last is the newest move; a discarded move is gone; rows go with their project", async () => {
  const dir = freshDir();
  await boot(
    dir,
    Effect.gen(function* () {
      const p = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      expect(yield* GitRefMoves.last(p.id)).toBeNull();
      yield* GitRefMoves.record({ projectId: p.id, ref: "refs/heads/main", oldSha: A, newSha: B, reason: "sync" }, 10);
      const undo = yield* GitRefMoves.record({ projectId: p.id, ref: "refs/heads/main", oldSha: B, newSha: A, reason: "undo" }, 20);
      expect(yield* GitRefMoves.last(p.id)).toEqual({
        id: undo,
        projectId: p.id,
        ref: "refs/heads/main",
        oldSha: B,
        newSha: A,
        reason: "undo",
        at: 20,
      });
      yield* GitRefMoves.discard(undo);
      expect(yield* GitRefMoves.last(p.id)).toMatchObject({ reason: "sync", at: 10 });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM projects WHERE id = ${p.id}`;
      const rows = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM git_ref_moves`;
      expect(rows[0]?.n).toBe(0);
    }),
  );
});

test("C3: a merge reads back as merge:<cardId>, a reason this build does not know as other; lastMergeOf finds the card's merge", async () => {
  const dir = freshDir();
  await boot(
    dir,
    Effect.gen(function* () {
      const p = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      yield* GitRefMoves.record({ projectId: p.id, ref: "refs/heads/main", oldSha: A, newSha: B, reason: "sync" }, 10);
      const merge = yield* GitRefMoves.record(
        { projectId: p.id, ref: "refs/heads/main", oldSha: B, newSha: A, reason: GitRefMoves.mergeReason("card-1") },
        20,
      );
      expect(yield* GitRefMoves.last(p.id)).toMatchObject({ id: merge, reason: "merge:card-1" });
      expect(yield* GitRefMoves.lastMergeOf(p.id, "card-1", 0)).toMatchObject({ id: merge, oldSha: B, newSha: A, reason: "merge:card-1" });
      expect(yield* GitRefMoves.lastMergeOf(p.id, "card-1", 20)).toMatchObject({ id: merge });
      // Logged before the card was queued again: an earlier merge of the card, not this one.
      expect(yield* GitRefMoves.lastMergeOf(p.id, "card-1", 21)).toBeNull();
      expect(yield* GitRefMoves.lastMergeOf(p.id, "card-2", 0)).toBeNull();
      const sql = yield* SqlClient.SqlClient;
      // C3 §3: a revert reads back as `revert:<cardId>` and is not the card's merge.
      yield* GitRefMoves.record(
        { projectId: p.id, ref: "refs/heads/main", oldSha: A, newSha: B, reason: GitRefMoves.revertReason("card-1") },
        25,
      );
      expect((yield* GitRefMoves.last(p.id))?.reason).toBe("revert:card-1");
      expect(yield* GitRefMoves.lastMergeOf(p.id, "card-1", 0)).toMatchObject({ id: merge });
      // A newer build's reasons and a bare `merge:` or `revert:` are not syncs.
      for (const reason of ["rebase", "merge:", "revert:"]) {
        yield* sql`INSERT INTO git_ref_moves (project_id, ref, old_sha, new_sha, reason, at)
          VALUES (${p.id}, 'refs/heads/main', ${A}, ${B}, ${reason}, 30)`;
        expect((yield* GitRefMoves.last(p.id))?.reason).toBe("other");
      }
    }),
  );
});
