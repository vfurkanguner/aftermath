import { Effect, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { Project } from "@aftermath/contracts";

const COLUMNS = "id, name, path, created_at AS createdAt";

const byPath = SqlSchema.findOneOption({
  Request: Schema.String,
  Result: Project,
  execute: (path) => Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.unsafe(`SELECT ${COLUMNS} FROM projects WHERE path = ?`, [path])),
});
const byId = SqlSchema.findOneOption({
  Request: Schema.String,
  Result: Project,
  execute: (id) => Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.unsafe(`SELECT ${COLUMNS} FROM projects WHERE id = ?`, [id])),
});
const all = SqlSchema.findAll({
  Request: Schema.Void,
  Result: Project,
  execute: () => Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.unsafe(`SELECT ${COLUMNS} FROM projects ORDER BY created_at ASC, rowid ASC`)),
});

/** Returns the existing row when `path` already exists. */
export const insertOrGet = (p: { readonly name: string; readonly path: string }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO projects (id, name, path, created_at)
      VALUES (${crypto.randomUUID()}, ${p.name}, ${p.path}, ${new Date().toISOString()})
      ON CONFLICT(path) DO NOTHING`;
    const row = yield* byPath(p.path);
    return yield* Effect.fromOption(row);
  }).pipe(Effect.orDie);

export const list = () => all(undefined).pipe(Effect.orDie);

export const get = (id: string) => byId(id).pipe(Effect.orDie);
