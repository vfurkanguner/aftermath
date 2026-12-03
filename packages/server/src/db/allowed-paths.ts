import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/**
 * Auto-mode approvals: a project's remembered folders ("Always allow this folder"), one row per
 * `(project, path)`. The approval gate reads them on every ask (never cached), so a removed folder
 * stops applying at once.
 */

export interface AllowedPath {
  readonly path: string;
  readonly createdAt: string;
}

/** The project's remembered folders, oldest first. */
export const list = (projectId: string): Effect.Effect<ReadonlyArray<AllowedPath>, never, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly path: string; readonly created_at: string }>`
      SELECT path, created_at FROM project_allowed_paths
      WHERE project_id = ${projectId} ORDER BY created_at ASC, path ASC`;
    return rows.map((row) => ({ path: row.path, createdAt: row.created_at }));
  }).pipe(Effect.orDie);

/** Remembers `path` for the project; a no-op when it is already remembered. */
export const add = (projectId: string, path: string): Effect.Effect<void, never, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT OR IGNORE INTO project_allowed_paths (project_id, path, created_at)
      VALUES (${projectId}, ${path}, ${new Date().toISOString()})`;
  }).pipe(Effect.orDie);

/** Forgets `path` for the project; a no-op when it is not remembered. */
export const remove = (projectId: string, path: string): Effect.Effect<void, never, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM project_allowed_paths WHERE project_id = ${projectId} AND path = ${path}`;
  }).pipe(Effect.orDie);
