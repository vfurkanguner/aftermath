import type { CardStackEntry } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Board Workflow v2.1 (`card_stacks`, 0104): force-push-free stacked branch relationships for
 * single-parent `dependsOn` cards. Cascades cleanly on project/card deletion (M8).
 */

export const CARD_STACKS_DDL: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS card_stacks (
    card_id TEXT PRIMARY KEY REFERENCES cards(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    parent_card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    parent_synced_sha TEXT NOT NULL,
    stack_root_id TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS card_stacks_parent ON card_stacks (parent_card_id)`,
  `CREATE INDEX IF NOT EXISTS card_stacks_root ON card_stacks (project_id, stack_root_id)`,
];

/** Migration `0104_card_stacks`. Idempotent. */
export const cardStacksMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of CARD_STACKS_DDL) yield* sql.unsafe(statement);
});

interface Row {
  readonly card_id: string;
  readonly project_id: string;
  readonly parent_card_id: string;
  readonly parent_synced_sha: string;
  readonly stack_root_id: string;
  readonly updated_at: string;
}

const fromRow = (r: Row): CardStackEntry => ({
  cardId: r.card_id,
  projectId: r.project_id,
  parentCardId: r.parent_card_id,
  parentSyncedSha: r.parent_synced_sha,
  stackRootId: r.stack_root_id,
  updatedAt: r.updated_at,
});

export const upsertStackEntry = (e: CardStackEntry) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT OR REPLACE INTO card_stacks
      (card_id, project_id, parent_card_id, parent_synced_sha, stack_root_id, updated_at)
      VALUES (${e.cardId}, ${e.projectId}, ${e.parentCardId}, ${e.parentSyncedSha}, ${e.stackRootId}, ${e.updatedAt})`;
  }).pipe(Effect.orDie);

export const getStackEntry = (cardId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Row>`SELECT * FROM card_stacks WHERE card_id = ${cardId} LIMIT 1`;
    return rows[0] === undefined ? null : fromRow(rows[0]);
  }).pipe(Effect.orDie);

export const listChildren = (parentCardId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Row>`SELECT * FROM card_stacks WHERE parent_card_id = ${parentCardId} ORDER BY updated_at ASC`;
    return rows.map(fromRow);
  }).pipe(Effect.orDie);

export const listProjectStacks = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Row>`SELECT * FROM card_stacks WHERE project_id = ${projectId} ORDER BY updated_at ASC`;
    return rows.map(fromRow);
  }).pipe(Effect.orDie);

export const removeStackEntry = (cardId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM card_stacks WHERE card_id = ${cardId}`;
  }).pipe(Effect.orDie);
