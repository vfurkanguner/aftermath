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

/*
 * AFT-565: migration 0084 (`cards.attention` gains `needs-decision`) rebuilds `cards`. Its
 * `DROP TABLE cards` runs with foreign keys on, so every table that depends on `cards` would lose
 * its rows to `ON DELETE CASCADE` (or `SET NULL`): card comments, goal plans, prechecks, the card
 * transitions Metrics reads, runs, activity, attachments and worktree links must all survive it,
 * and so must the table's own indexes and triggers made after the last rebuild.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const bootBefore0084 = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < "0084"));
  const layer = Layer.provideMerge(
    SqliteMigrator.layer({ loader: Migrator.fromRecord(earlier) }),
    SqliteClient.layer({ filename: join(dataDir, DB_FILE) }),
  );
  return Effect.runPromise(body.pipe(Effect.provide(layer), Effect.scoped, Effect.orDie));
};
const boot = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie));

const DEPENDENTS = [
  "card_runs",
  "card_attachments",
  "worktrees",
  "card_activity",
  "goal_plans",
  "card_transitions",
  "card_prechecks",
  "card_comments",
] as const;

/** Each dependent table's rows (sorted JSON), and `cards`' own indexes and triggers. */
const snapshot = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows: Record<string, ReadonlyArray<string>> = {};
  for (const table of DEPENDENTS) {
    rows[table] = (yield* sql.unsafe<Record<string, unknown>>(`SELECT * FROM ${table}`)).map((r) => JSON.stringify(r)).sort();
  }
  const objects = (yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE tbl_name = 'cards' AND type IN ('index', 'trigger') AND name NOT LIKE 'sqlite_%'`)
    .map((r) => r.name)
    .sort();
  return { rows, objects };
});

test("0084 keeps every row that depends on a card, and the cards table's indexes and triggers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "card-needs-decision-schema-"));
  dirs.push(dir);
  const before = await bootBefore0084(
    dir,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = new Date().toISOString();
      yield* sql`INSERT INTO projects (id, name, path, created_at) VALUES ('p1', 'p', ${join(dir, "proj")}, ${now})`;
      yield* sql`INSERT INTO cards (id, project_id, column_id, rank, title, description, agent, model, permission_mode, account_id, created_at, updated_at)
        VALUES ('card-1', 'p1', 'in_progress', 'a0', 'goal', '', 'claude', 'm', 'auto', 'claude-default', ${now}, ${now})`;
      yield* sql`UPDATE cards SET column_id = 'review', attention = 'review-error' WHERE id = 'card-1'`;
      yield* sql`INSERT INTO card_runs (id, card_id, seq, kind, state, title_snapshot, description_snapshot, content_rev, requested_at)
        VALUES ('run-1', 'card-1', 1, 'first', 'completed', 'goal', '', 1, ${now})`;
      yield* sql`INSERT INTO attachments (id, name, mime, kind, size, file_name, created_at, account_id)
        VALUES ('a1', 'f.png', 'image/png', 'image', 1, 'a1.png', ${now}, 'claude-default')`;
      yield* sql`INSERT INTO card_attachments (card_id, attachment_id, position) VALUES ('card-1', 'a1', 0)`;
      yield* sql`INSERT INTO worktrees (id, project_id, card_id, path, branch, base_sha, base_dirty, state, created_at)
        VALUES ('wt-1', 'p1', 'card-1', '/x', 'aftermath/x', 'abc', 0, 'active', ${now})`;
      yield* sql`INSERT INTO card_activity (id, card_id, at, text) VALUES ('act-1', 'card-1', ${now}, 'line')`;
      yield* sql`INSERT INTO goal_plans (goal_id, project_id, state, updated_at) VALUES ('card-1', 'p1', 'draft', ${now})`;
      yield* sql`INSERT INTO card_prechecks (id, card_id, project_id, run_id, started_at, outcome) VALUES ('pc-1', 'card-1', 'p1', 'run-1', ${now}, 'passed')`;
      yield* sql`INSERT INTO card_comments (id, card_id, author_kind, body, created_at) VALUES ('cm-1', 'card-1', 'owner', 'keep it', ${now})`;
      return yield* snapshot;
    }),
  );
  // Every dependent table holds a row (card_transitions: the 0058 triggers wrote them).
  for (const table of DEPENDENTS) expect(before.rows[table]!.length, table).toBeGreaterThan(0);
  await boot(
    dir,
    Effect.gen(function* () {
      const after = yield* snapshot;
      // 0110 gave `worktrees` a column.
      const since0110 = (rows: ReadonlyArray<string>) => rows.map((row) => row.replace(',"repo_thread_id":null', ""));
      expect({ ...after.rows, worktrees: since0110(after.rows.worktrees!) }).toEqual(before.rows);
      // Every pre-0084 index and trigger survived the 0084 rebuild (later migrations may add new indexes).
      for (const obj of before.objects) expect(after.objects).toContain(obj);
      expect(after.objects).toContain("cards_transitions_attention");
      // The new attention is accepted, and the transition trigger still records it.
      yield* Cards.setAttention("card-1", "needs-decision", "Keep the old columns?");
      expect(Option.getOrThrow(yield* Cards.get("card-1")).attention).toBe("needs-decision");
      const sql = yield* SqlClient.SqlClient;
      const logged = yield* sql<{ readonly value: string | null }>`
        SELECT value FROM card_transitions WHERE card_id = 'card-1' AND field = 'attention' ORDER BY rowid DESC LIMIT 1`;
      expect(logged[0]?.value).toBe("needs-decision");
      // Run again: nothing changes.
      yield* migrations["0084_card_needs_decision"];
      expect((yield* snapshot).rows.card_comments).toEqual(before.rows.card_comments);
    }),
  );
});
