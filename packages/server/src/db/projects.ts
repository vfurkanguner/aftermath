import { Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { Project } from "@aftermath/contracts";
import { ensureProjectKey } from "./card-keys.js";

// Card keys (0080): `card_key` is NULL only between a project's insert and `ensureProjectKey`.
const ProjectRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  path: Schema.String,
  createdAt: Schema.String,
  cardKey: Schema.NullOr(Schema.String),
});
const toProject = (r: typeof ProjectRow.Type): Project =>
  r.cardKey === null
    ? { id: r.id, name: r.name, path: r.path, createdAt: r.createdAt }
    : { id: r.id, name: r.name, path: r.path, createdAt: r.createdAt, cardKey: r.cardKey };

const COLUMNS = "id, name, path, created_at AS createdAt, card_key AS cardKey";

const byPath = SqlSchema.findOneOption({
  Request: Schema.String,
  Result: ProjectRow,
  execute: (path) => Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.unsafe(`SELECT ${COLUMNS} FROM projects WHERE path = ?`, [path])),
});
const byId = SqlSchema.findOneOption({
  Request: Schema.String,
  Result: ProjectRow,
  execute: (id) => Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.unsafe(`SELECT ${COLUMNS} FROM projects WHERE id = ?`, [id])),
});
const all = SqlSchema.findAll({
  Request: Schema.Void,
  Result: ProjectRow,
  execute: () => Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.unsafe(`SELECT ${COLUMNS} FROM projects ORDER BY created_at ASC, rowid ASC`)),
});

/** Returns the existing row when `path` already exists. A new project gets its card key from its name. */
export const insertOrGet = (p: { readonly name: string; readonly path: string }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO projects (id, name, path, created_at)
      VALUES (${crypto.randomUUID()}, ${p.name}, ${p.path}, ${new Date().toISOString()})
      ON CONFLICT(path) DO NOTHING`;
    const inserted = yield* Effect.fromOption(yield* byPath(p.path));
    if (inserted.cardKey !== null) return toProject(inserted);
    yield* ensureProjectKey(inserted.id, inserted.name);
    return toProject(yield* Effect.fromOption(yield* byPath(p.path)));
  }).pipe(Effect.orDie);

export const list = () => all(undefined).pipe(Effect.map((rows) => rows.map(toProject)), Effect.orDie);

export const get = (id: string) => byId(id).pipe(Effect.map((o) => o.pipe(Option.map(toProject))), Effect.orDie);
