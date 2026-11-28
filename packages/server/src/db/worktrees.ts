import { Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

/** A card's worktree as stored. `baseDirty`: the root had uncommitted changes when it was made. */
export const WorktreeRow = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  cardId: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(Schema.String),
  path: Schema.String,
  branch: Schema.String,
  baseRef: Schema.NullOr(Schema.String),
  baseSha: Schema.String,
  baseDirty: Schema.Boolean,
  state: Schema.Literals(["active", "removed"]),
  createdAt: Schema.String,
  removedAt: Schema.NullOr(Schema.String),
});
export type WorktreeRow = typeof WorktreeRow.Type;

/** SQLite hands the flag back as 0 or 1. */
const StoredRow = Schema.Struct({ ...WorktreeRow.fields, baseDirty: Schema.Int });
const toRow = (stored: typeof StoredRow.Type): WorktreeRow => ({ ...stored, baseDirty: stored.baseDirty !== 0 });

const COLUMNS = `id, project_id AS projectId, card_id AS cardId, thread_id AS threadId, path, branch,
  base_ref AS baseRef, base_sha AS baseSha, base_dirty AS baseDirty, state,
  created_at AS createdAt, removed_at AS removedAt`;

const lookup = (column: "id" | "thread_id" | "card_id") => {
  const find = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: StoredRow,
    execute: (value) =>
      Effect.flatMap(SqlClient.SqlClient, (sql) =>
        sql.unsafe(`SELECT ${COLUMNS} FROM worktrees WHERE ${column} = ?`, [value]),
      ),
  });
  return (value: string) => find(value).pipe(Effect.map(Option.map(toRow)));
};
const byId = lookup("id");
const byThreadId = lookup("thread_id");
const byCardId = lookup("card_id");

export const insert = (w: {
  readonly id: string;
  readonly projectId: string;
  readonly cardId: string | null;
  readonly threadId: string | null;
  readonly path: string;
  readonly branch: string;
  readonly baseRef: string | null;
  readonly baseSha: string;
  readonly baseDirty: boolean;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = new Date().toISOString();
    yield* sql`INSERT INTO worktrees (id, project_id, card_id, thread_id, path, branch, base_ref, base_sha, base_dirty, state, created_at)
      VALUES (${w.id}, ${w.projectId}, ${w.cardId}, ${w.threadId}, ${w.path}, ${w.branch}, ${w.baseRef}, ${w.baseSha},
        ${w.baseDirty ? 1 : 0}, 'active', ${now})`;
    return yield* Effect.fromOption(yield* byId(w.id));
  }).pipe(Effect.orDie);

const byProjectRows = SqlSchema.findAll({
  Request: Schema.String,
  Result: StoredRow,
  execute: (projectId) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql.unsafe(`SELECT ${COLUMNS} FROM worktrees WHERE project_id = ? AND card_id IS NOT NULL`, [projectId]),
    ),
});

/** Every card worktree of a project (the board snapshot's second query). */
export const listByProject = (projectId: string) =>
  byProjectRows(projectId).pipe(
    Effect.map((rows) => rows.map(toRow)),
    Effect.orDie,
  );

export const byThread = (threadId: string) => byThreadId(threadId).pipe(Effect.orDie);

export const byCard = (cardId: string) => byCardId(cardId).pipe(Effect.orDie);

/** Writing to a missing id is a silent no-op. */
export const bindThread = (id: string, threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE worktrees SET thread_id = ${threadId} WHERE id = ${id}`;
  }).pipe(Effect.asVoid, Effect.orDie);

export const markRemoved = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE worktrees SET state = 'removed', removed_at = ${new Date().toISOString()} WHERE id = ${id}`;
  }).pipe(Effect.asVoid, Effect.orDie);

/** Recreate or re-entry after a removal: the same row, active again. */
export const markActive = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE worktrees SET state = 'active', removed_at = NULL WHERE id = ${id}`;
  }).pipe(Effect.asVoid, Effect.orDie);
