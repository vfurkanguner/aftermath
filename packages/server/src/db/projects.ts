import { Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { deriveProjectKey, Project } from "@aftermath/contracts";
import { cardWorktreesDir } from "../git/worktree-location.js";
import { realpathOrSelf } from "../sandbox/policy.js";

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

/*
 * Card keys (0081): every project's key, read apart from its row so a database before 0081 (the
 * migration tests boot one) still reads its projects, keyless.
 */
const keys = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly id: string; readonly k: string | null }>`SELECT id, card_key AS k FROM projects`;
  return new Map(rows.flatMap((r) => (r.k === null ? [] : [[r.id, r.k] as const])));
}).pipe(Effect.orElseSucceed(() => new Map<string, string>()));

const withKey = (p: Project, all: ReadonlyMap<string, string>): Project => {
  const key = all.get(p.id);
  // AFT-584: where its worktrees are made (outside the project folder).
  const located: Project = { ...p, worktreesDir: cardWorktreesDir(realpathOrSelf(p.path)) };
  return key === undefined ? located : { ...located, cardKey: key };
};

/** A new project's key, derived from its name, unless it has one (a no-op before 0081). */
const ensureKey = (p: Project, all: ReadonlyMap<string, string>) =>
  Effect.gen(function* () {
    if (all.has(p.id)) return;
    const sql = yield* SqlClient.SqlClient;
    const key = deriveProjectKey(p.name, [...all.values()]);
    yield* sql`UPDATE projects SET card_key = ${key} WHERE id = ${p.id} AND card_key IS NULL`;
  }).pipe(Effect.ignore);

/** Returns the existing row when `path` already exists. A new project gets its card key from its name. */
export const insertOrGet = (p: { readonly name: string; readonly path: string }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO projects (id, name, path, created_at)
      VALUES (${crypto.randomUUID()}, ${p.name}, ${p.path}, ${new Date().toISOString()})
      ON CONFLICT(path) DO NOTHING`;
    const row = yield* Effect.fromOption(yield* byPath(p.path));
    yield* ensureKey(row, yield* keys);
    return withKey(row, yield* keys);
  }).pipe(Effect.orDie);

export const list = () =>
  Effect.gen(function* () {
    const rows = yield* all(undefined);
    const k = yield* keys;
    return rows.map((r) => withKey(r, k));
  }).pipe(Effect.orDie);

export const get = (id: string) =>
  Effect.gen(function* () {
    const row = yield* byId(id);
    if (Option.isNone(row)) return row;
    return Option.some(withKey(row.value, yield* keys));
  }).pipe(Effect.orDie);
