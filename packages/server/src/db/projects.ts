import { Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { deriveProjectKey, isBoardIcon, Project, type ProjectKind } from "@aftermath/contracts";
import { cardWorktreesDir } from "../git/worktree-location.js";
import { ensureGeneralDir } from "../general-dir.js";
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

/*
 * UI v3 P8a (0088): each project's archive time and icon, read apart from its row (as the keys) so a
 * database before 0088 still reads its projects.
 */
type Extras = { readonly archivedAt: string | null; readonly icon: string | null };
const extras = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly id: string; readonly a: string | null; readonly i: string | null }>`
    SELECT id, archived_at AS a, icon AS i FROM projects`;
  return new Map(rows.map((r) => [r.id, { archivedAt: r.a, icon: r.i } satisfies Extras] as const));
}).pipe(Effect.orElseSucceed(() => new Map<string, Extras>()));

/** Cached `cardWorktreesDir(realpathOrSelf(path))` per project path to avoid sync `realpathSync` on every workspace build. */
const worktreesDirCache = new Map<string, string>();
const worktreesDirOf = (path: string): string => {
  const cached = worktreesDirCache.get(path);
  if (cached !== undefined) return cached;
  const resolved = cardWorktreesDir(realpathOrSelf(path));
  // Bound cache size in case temporary test paths accumulate.
  if (worktreesDirCache.size >= 512) worktreesDirCache.clear();
  worktreesDirCache.set(path, resolved);
  return resolved;
};

/*
 * Project-free daily chats (0092): `kind` read apart from the core SELECT so databases before 0092
 * still read projects as `'project'`.
 */
const kinds = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly id: string; readonly kind: string | null }>`SELECT id, kind FROM projects`;
  return new Map<string, ProjectKind>(rows.map((r) => [r.id, r.kind === "general" ? "general" : "project"] as const));
}).pipe(Effect.orElseSucceed(() => new Map<string, ProjectKind>()));

const withKey = (
  p: Project,
  all: ReadonlyMap<string, string>,
  more: ReadonlyMap<string, Extras> = new Map(),
  kindMap: ReadonlyMap<string, ProjectKind> = new Map(),
): Project => {
  const key = all.get(p.id);
  const extra = more.get(p.id);
  const kind = kindMap.get(p.id);
  // AFT-584: where its worktrees are made (outside the project folder).
  const located: Project = {
    ...p,
    ...(kind === "general" ? { kind } : {}),
    worktreesDir: worktreesDirOf(p.path),
    ...(extra?.archivedAt === null || extra?.archivedAt === undefined ? {} : { archivedAt: extra.archivedAt }),
    ...(extra?.icon === null || extra?.icon === undefined || !isBoardIcon(extra.icon) ? {} : { icon: extra.icon }),
  };
  return key === undefined ? located : { ...located, cardKey: key };
};

/**
 * A new project's key, derived from its name, unless it has one (a no-op before 0081). The keys are
 * read again before each try: when another project added at the same moment took the derived key,
 * the UPDATE breaks the unique index, and the next try derives past it, so the project never stays
 * keyless.
 */
export const ensureKey = (p: Project, all: ReadonlyMap<string, string>) =>
  Effect.gen(function* () {
    if (all.has(p.id)) return;
    const sql = yield* SqlClient.SqlClient;
    let taken = all;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (taken.has(p.id)) return;
      const key = deriveProjectKey(p.name, [...taken.values()]);
      const ok = yield* sql`UPDATE projects SET card_key = ${key} WHERE id = ${p.id} AND card_key IS NULL`.pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (ok) return;
      taken = yield* keys;
    }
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
    return withKey(row, yield* keys, yield* extras, yield* kinds);
  }).pipe(Effect.orDie);

export const list = (opts?: { readonly includeGeneral?: boolean }) =>
  Effect.gen(function* () {
    const rows = yield* all(undefined);
    const k = yield* keys;
    const more = yield* extras;
    const kindMap = yield* kinds;
    const mapped = rows.map((r) => withKey(r, k, more, kindMap));
    return opts?.includeGeneral === true ? mapped : mapped.filter((p) => p.kind !== "general");
  }).pipe(Effect.orDie);

/** Lazily ensures the single built-in General workspace row exists for project-free daily chats. */
export const ensureGeneral = (dir?: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const physical = ensureGeneralDir(dir);
    const existing = yield* sql<{ readonly id: string; readonly path: string }>`SELECT id, path FROM projects WHERE kind = 'general' LIMIT 1`;
    if (existing[0] !== undefined) {
      if (existing[0].path !== physical) {
        const collision = yield* sql<{ readonly id: string }>`SELECT id FROM projects WHERE path = ${physical} AND id != ${existing[0].id} LIMIT 1`;
        if (collision.length === 0) {
          yield* sql`UPDATE projects SET path = ${physical} WHERE id = ${existing[0].id}`.pipe(Effect.ignore);
        } else {
          ensureGeneralDir(existing[0].path);
        }
      }
      const row = yield* Effect.fromOption(yield* byId(existing[0].id));
      return withKey(row, yield* keys, yield* extras, yield* kinds);
    }
    // Avoid UNIQUE(path) collision if a regular project happens to be registered at `physical`.
    const collision = yield* sql<{ readonly id: string }>`SELECT id FROM projects WHERE path = ${physical} LIMIT 1`;
    const targetPath = collision.length === 0 ? physical : ensureGeneralDir(`${physical}-workspace`);
    const id = crypto.randomUUID();
    yield* sql`INSERT INTO projects (id, name, path, created_at, kind)
      VALUES (${id}, 'General', ${targetPath}, ${new Date().toISOString()}, 'general')
      ON CONFLICT DO NOTHING`;
    const found = yield* sql<{ readonly id: string }>`SELECT id FROM projects WHERE kind = 'general' LIMIT 1`;
    const targetId = found[0]?.id ?? id;
    const row = yield* Effect.fromOption(yield* byId(targetId));
    return withKey(row, yield* keys, yield* extras, yield* kinds);
  }).pipe(Effect.orDie);

export const get = (id: string) =>
  Effect.gen(function* () {
    const row = yield* byId(id);
    if (Option.isNone(row)) return row;
    return Option.some(withKey(row.value, yield* keys, yield* extras, yield* kinds));
  }).pipe(Effect.orDie);

/** UI v3 P8a: archives (now) or restores the project's board. */
export const setArchived = (id: string, archived: boolean) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    archived
      ? sql`UPDATE projects SET archived_at = COALESCE(archived_at, ${new Date().toISOString()}) WHERE id = ${id}`
      : sql`UPDATE projects SET archived_at = NULL WHERE id = ${id}`,
  ).pipe(Effect.asVoid, Effect.orDie);

/** UI v3 P8a: the board's icon (null: none). */
export const setIcon = (id: string, icon: string | null) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql`UPDATE projects SET icon = ${icon} WHERE id = ${id}`).pipe(Effect.asVoid, Effect.orDie);

/** UI v3 P8a: the archived projects' ids (the dispatcher pulls none of their cards). */
export const archivedIds = Effect.map(extras, (m) => new Set([...m].flatMap(([id, e]) => (e.archivedAt === null ? [] : [id]))));

/** UI v3 P8a: the project at `path` (a realpath), if any. */
export const getByPath = (path: string) =>
  Effect.gen(function* () {
    const row = yield* byPath(path);
    if (Option.isNone(row)) return row;
    return Option.some(withKey(row.value, yield* keys, yield* extras, yield* kinds));
  }).pipe(Effect.orDie);

/**
 * UI v3 P8a: a new project at `path` (none may be there: the caller checked) named `name`, with
 * `cardKey` when no other project holds it (else derived from the name). Returns it.
 */
export const insertNew = (p: { readonly name: string; readonly path: string; readonly cardKey: string | null; readonly icon: string | null }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const id = crypto.randomUUID();
    const taken = [...(yield* keys).values()];
    yield* sql`INSERT INTO projects (id, name, path, created_at) VALUES (${id}, ${p.name}, ${p.path}, ${new Date().toISOString()})`;
    const key = deriveProjectKey(p.cardKey ?? p.name, taken);
    yield* sql`UPDATE projects SET card_key = ${key} WHERE id = ${id} AND card_key IS NULL`.pipe(Effect.ignore);
    if (p.icon !== null) yield* sql`UPDATE projects SET icon = ${p.icon} WHERE id = ${id}`.pipe(Effect.ignore);
    const row = yield* Effect.fromOption(yield* byId(id));
    return withKey(row, yield* keys, yield* extras, yield* kinds);
  }).pipe(Effect.orDie);

/** Deletes the project's row; its cards, threads and the rest of its rows go with it (ON DELETE CASCADE). */
export const remove = (id: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql`DELETE FROM projects WHERE id = ${id} AND kind != 'general'`).pipe(Effect.asVoid, Effect.orDie);
