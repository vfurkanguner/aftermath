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

/**
 * The PreToolUse hook's synchronous copy (project id → paths), for its `isOutsideCwd` routing only.
 * `list` fills it; `add` and `remove` drop it once written, so a removed folder stops counting for
 * the hook at once. A missing copy counts as no folder (fail closed: every outside write is routed
 * to the gate, whose `list` fills it again). The generation keeps a `list` that read before a
 * write from storing its stale rows after it. Project ids are UUIDs, so one map serves every db.
 */
const snapshots = new Map<string, ReadonlyArray<string>>();
const generations = new Map<string, number>();

const invalidate = (projectId: string): void => {
  generations.set(projectId, (generations.get(projectId) ?? 0) + 1);
  snapshots.delete(projectId);
};

/** The hook's copy of the project's remembered folders; undefined until `list` runs after a change. */
export const cachedPaths = (projectId: string): ReadonlyArray<string> | undefined => snapshots.get(projectId);

/** The project's remembered folders, oldest first. */
export const list = (projectId: string): Effect.Effect<ReadonlyArray<AllowedPath>, never, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const generation = generations.get(projectId) ?? 0;
    const rows = yield* sql<{ readonly path: string; readonly created_at: string }>`
      SELECT path, created_at FROM project_allowed_paths
      WHERE project_id = ${projectId} ORDER BY created_at ASC, path ASC`;
    if ((generations.get(projectId) ?? 0) === generation) snapshots.set(projectId, rows.map((row) => row.path));
    return rows.map((row) => ({ path: row.path, createdAt: row.created_at }));
  }).pipe(Effect.orDie);

/** Remembers `path` for the project; a no-op when it is already remembered. */
export const add = (projectId: string, path: string): Effect.Effect<void, never, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT OR IGNORE INTO project_allowed_paths (project_id, path, created_at)
      VALUES (${projectId}, ${path}, ${new Date().toISOString()})`;
    invalidate(projectId);
  }).pipe(Effect.orDie);

/** Forgets `path` for the project; a no-op when it is not remembered. */
export const remove = (projectId: string, path: string): Effect.Effect<void, never, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM project_allowed_paths WHERE project_id = ${projectId} AND path = ${path}`;
    invalidate(projectId);
  }).pipe(Effect.orDie);
