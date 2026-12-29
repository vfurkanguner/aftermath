import { Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { WORKTREE_ORIGINS, type WorktreeOrigin } from "@aftermath/contracts";

/**
 * A card's worktree as stored. `baseDirty`: the root had uncommitted changes when it was made.
 * Only `active` is a folder a turn or a terminal may use. `creating` / `removing`: a git step
 * in flight (left behind by a quit, the next boot reconciles them). `removal-failed`: a removal
 * stopped part-way, so the tree may be half-deleted. `stale`: a create that never finished.
 */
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
  state: Schema.Literals(["creating", "active", "removing", "removed", "removal-failed", "stale"]),
  createdAt: Schema.String,
  removedAt: Schema.NullOr(Schema.String),
  /** Phase 10 T12: a card's run made it, or a worktree chat's first send (`cardId` stays null). */
  origin: Schema.Literals(WORKTREE_ORIGINS),
  /** 0110: the thread that works here beside its own folder (this row is another repository's). */
  repoThreadId: Schema.NullOr(Schema.String),
});
export type WorktreeRow = typeof WorktreeRow.Type;

/** SQLite hands the flag back as 0 or 1. */
const StoredRow = Schema.Struct({ ...WorktreeRow.fields, baseDirty: Schema.Int });
const toRow = (stored: typeof StoredRow.Type): WorktreeRow => ({ ...stored, baseDirty: stored.baseDirty !== 0 });

const COLUMNS = `id, project_id AS projectId, card_id AS cardId, thread_id AS threadId, path, branch,
  base_ref AS baseRef, base_sha AS baseSha, base_dirty AS baseDirty, state,
  created_at AS createdAt, removed_at AS removedAt, origin, repo_thread_id AS repoThreadId`;
/** `COLUMNS` qualified by the alias `w`, for a join whose other table shares column names. */
const W_COLUMNS = `w.id, w.project_id AS projectId, w.card_id AS cardId, w.thread_id AS threadId, w.path, w.branch,
  w.base_ref AS baseRef, w.base_sha AS baseSha, w.base_dirty AS baseDirty, w.state,
  w.created_at AS createdAt, w.removed_at AS removedAt, w.origin, w.repo_thread_id AS repoThreadId`;

/**
 * A worktree nobody owns any more (ruling 11.6.20): a card's whose card was deleted, or a chat's
 * that no thread is bound to (a rolled-back create that could not be undone, or a quit before
 * the bind). Never a live chat's worktree: its `card_id` is always null.
 */
const ORPHANED = `((origin = 'card' AND card_id IS NULL) OR (origin = 'chat' AND thread_id IS NULL AND repo_thread_id IS NULL))`;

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
const byCardId = lookup("card_id");

/**
 * The worktree bound to the thread, or else (pipeline, 0023) the card's worktree when the thread
 * is a review run's own (`card_runs.thread_id`): a review runs in its card's worktree.
 */
const byThreadRows = SqlSchema.findOneOption({
  Request: Schema.String,
  Result: StoredRow,
  execute: (threadId) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql.unsafe(
        `SELECT ${COLUMNS} FROM worktrees WHERE thread_id = ?1
         UNION ALL
         SELECT ${W_COLUMNS} FROM worktrees w
           JOIN card_runs r ON r.card_id = w.card_id WHERE r.thread_id = ?1 AND r.kind = 'review'
         LIMIT 1`,
        [threadId],
      ),
    ),
});
const byThreadId = (threadId: string) => byThreadRows(threadId).pipe(Effect.map(Option.map(toRow)));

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
  readonly state?: "creating" | "active" | "stale";
  /** Absent: `card` (every phase-6 caller). */
  readonly origin?: WorktreeOrigin;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = new Date().toISOString();
    // An orphaned row that is gone from disk (removed, or a create that never came to be) still
    // holds its path, which is UNIQUE. A new worktree that reuses the slug takes the path: the
    // old row keeps its thread link but releases the path (a tombstone no git call ever reads;
    // the state is `removed`, so turns and terminals refuse it anyway). A live chat's removed
    // worktree keeps its path (Recreate re-attaches it there); `heldPaths` keeps slugs off it.
    yield* sql.unsafe(
      `UPDATE worktrees SET path = path || '#released:' || id, state = 'removed',
        removed_at = COALESCE(removed_at, ?)
      WHERE path = ? AND ${ORPHANED} AND state IN ('removed', 'stale')`,
      [now, w.path],
    );
    yield* sql`INSERT INTO worktrees (id, project_id, card_id, thread_id, path, branch, base_ref, base_sha, base_dirty, state, created_at, origin)
      VALUES (${w.id}, ${w.projectId}, ${w.cardId}, ${w.threadId}, ${w.path}, ${w.branch}, ${w.baseRef}, ${w.baseSha},
        ${w.baseDirty ? 1 : 0}, ${w.state ?? "active"}, ${now}, ${w.origin ?? "card"})`;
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

const notRemovedRows = SqlSchema.findAll({
  Request: Schema.String,
  Result: StoredRow,
  execute: (projectId) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql.unsafe(`SELECT ${COLUMNS} FROM worktrees WHERE project_id = ? AND state <> 'removed' ORDER BY created_at`, [projectId]),
    ),
});

/** UI v3 Worktrees: every worktree of a project not yet removed, a card's or a chat's, oldest first. */
export const listNotRemoved = (projectId: string) =>
  notRemovedRows(projectId).pipe(
    Effect.map((rows) => rows.map(toRow)),
    Effect.orDie,
  );

const orphanRows = SqlSchema.findAll({
  Request: Schema.String,
  Result: StoredRow,
  execute: (projectId) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql.unsafe(
        `SELECT ${COLUMNS} FROM worktrees WHERE project_id = ? AND state <> 'removed' AND ${ORPHANED}
          ORDER BY created_at`,
        [projectId],
      ),
    ),
});

/**
 * Orphaned worktrees of the project whose folder may still be on disk: a deleted card's, or a
 * chat's with no thread (`ORPHANED`). Never a live chat's worktree (ruling 11.6.20).
 */
export const listOrphans = (projectId: string) =>
  orphanRows(projectId).pipe(
    Effect.map((rows) => rows.map(toRow)),
    Effect.orDie,
  );

const cardRows = SqlSchema.findAll({
  Request: Schema.Void,
  Result: StoredRow,
  execute: () =>
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql.unsafe(`SELECT ${COLUMNS} FROM worktrees WHERE card_id IS NOT NULL AND state <> 'removed'`),
    ),
});

/** Every card worktree of every project this server knows that may still be on disk (the orphan sweep's own set). */
export const listCardWorktrees = () =>
  cardRows(undefined).pipe(
    Effect.map((rows) => rows.map(toRow)),
    Effect.orDie,
  );

const unsettledRows = SqlSchema.findAll({
  Request: Schema.Void,
  Result: StoredRow,
  execute: () =>
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql.unsafe(`SELECT ${COLUMNS} FROM worktrees WHERE state IN ('creating','removing')`),
    ),
});

/** Rows a quit left mid-create or mid-removal (boot reconciles them). */
export const listUnsettled = () =>
  unsettledRows(undefined).pipe(
    Effect.map((rows) => rows.map(toRow)),
    Effect.orDie,
  );

export const get = (id: string) => byId(id).pipe(Effect.orDie);

const heldRows = SqlSchema.findAll({
  Request: Schema.String,
  Result: Schema.Struct({ path: Schema.String, state: Schema.String }),
  execute: (projectId) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql.unsafe(
        `SELECT path, state FROM worktrees WHERE project_id = ?
          AND (state NOT IN ('removed', 'stale') OR (origin = 'chat' AND COALESCE(thread_id, repo_thread_id) IS NOT NULL))`,
        [projectId],
      ),
    ),
});

/**
 * Paths a row still holds (a live, creating, removing or half-removed worktree, a card's or a
 * deleted card's), plus every path of a chat bound to a thread whatever its state (its removed
 * worktree is re-attached there by Recreate; a card's own slug is kept by `cards.slug`): a new
 * slug never lands on one, even while git no longer shows it (a removal that has deleted the
 * folder and branch but not yet written `removed`).
 */
export const heldPaths = (projectId: string) =>
  heldRows(projectId).pipe(
    Effect.map((rows) => rows.map((r) => r.path)),
    Effect.orDie,
  );

const pathRow = SqlSchema.findOneOption({
  Request: Schema.String,
  Result: Schema.Struct({ state: Schema.String }),
  execute: (path) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`SELECT state FROM worktrees WHERE path = ?`, [path])),
});

/** The state of the row holding `path`, if any. */
export const stateAtPath = (path: string) => pathRow(path).pipe(Effect.map(Option.map((r) => r.state)), Effect.orDie);

export const byThread = (threadId: string) => byThreadId(threadId).pipe(Effect.orDie);

export const byCard = (cardId: string) => byCardId(cardId).pipe(Effect.orDie);

/** Writing to a missing id is a silent no-op. */
export const bindThread = (id: string, threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE worktrees SET thread_id = ${threadId} WHERE id = ${id}`;
  }).pipe(Effect.asVoid, Effect.orDie);

/**
 * Phase 10 T12: binds a fresh worktree chat's row to its thread. Compare-and-set: only an
 * `active` chat row that no thread holds yet changes. Called inside the thread's insert
 * transaction (`Threads.insert`), so the thread never exists unbound. True when it changed.
 */
export const bindChatThread = (id: string, threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ id: string }>`UPDATE worktrees SET thread_id = ${threadId}
      WHERE id = ${id} AND origin = 'chat' AND thread_id IS NULL AND card_id IS NULL AND state = 'active'
      RETURNING id`;
    return rows.length > 0;
  });

const byRepoThreadRows = SqlSchema.findAll({
  Request: Schema.String,
  Result: StoredRow,
  execute: (threadId) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`SELECT ${COLUMNS} FROM worktrees WHERE repo_thread_id = ? ORDER BY created_at, rowid`, [threadId])),
});

/** 0110: the thread's worktrees in the project's other repositories. */
export const reposOfThread = (threadId: string) => byRepoThreadRows(threadId).pipe(Effect.map((rows) => rows.map(toRow)), Effect.orDie);

/** Gives a fresh worktree to the thread as one of its other repositories'; false when it holds one there already. */
export const bindRepoThread = (id: string, threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ id: string }>`UPDATE OR IGNORE worktrees SET repo_thread_id = ${threadId}
      WHERE id = ${id} AND origin = 'chat' AND thread_id IS NULL AND repo_thread_id IS NULL AND state = 'active' RETURNING id`;
    return rows.length > 0;
  }).pipe(Effect.orDie);

export type WorktreeRowState = WorktreeRow["state"];

/**
 * Compare-and-set of a row's state: only a row in one of `from` changes. `removed` stamps
 * `removed_at`; any other state clears it. True when the row changed.
 */
export const setState = (
  id: string,
  from: WorktreeRowState | ReadonlyArray<WorktreeRowState>,
  to: WorktreeRowState,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const states = typeof from === "string" ? [from] : from;
    const removedAt = to === "removed" ? new Date().toISOString() : null;
    const rows = yield* sql.unsafe<{ id: string }>(
      `UPDATE worktrees SET state = ?, removed_at = ? WHERE id = ? AND state IN (${states.map(() => "?").join(", ")}) RETURNING id`,
      [to, removedAt, id, ...states],
    );
    return rows.length > 0;
  }).pipe(Effect.orDie);

/** Recreate or re-entry after a removal: the same row, active again (from any state). */
export const markActive = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE worktrees SET state = 'active', removed_at = NULL WHERE id = ${id}`;
  }).pipe(Effect.asVoid, Effect.orDie);

/**
 * C3 §2a: the merge queue sent the card back with its base branch merged in: its diffs and gates
 * (`changedFiles(path, baseSha)`) then read only the card's own change against that target sha.
 */
export const setBaseSha = (id: string, baseSha: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE worktrees SET base_sha = ${baseSha} WHERE id = ${id}`;
  }).pipe(Effect.asVoid, Effect.orDie);

/** A `creating` row whose add was rolled back: nothing of it exists on disk. */
export const deleteCreating = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM worktrees WHERE id = ${id} AND state IN ('creating','stale')`;
  }).pipe(Effect.asVoid, Effect.orDie);

const activeRows = SqlSchema.findAll({
  Request: Schema.Void,
  Result: StoredRow,
  execute: () =>
    Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`SELECT ${COLUMNS} FROM worktrees WHERE state = 'active'`)),
});

/** Every `active` worktree of every project (AFT-584: the boot move out of project folders). */
export const listActive = () =>
  activeRows(undefined).pipe(
    Effect.map((rows) => rows.map(toRow)),
    Effect.orDie,
  );

/** AFT-584: the row's worktree was moved (`git worktree move`); false when the row changed meanwhile. */
export const setPath = (id: string, from: string, to: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ id: string }>`UPDATE worktrees SET path = ${to} WHERE id = ${id} AND path = ${from} RETURNING id`;
    return rows.length === 1;
  }).pipe(Effect.orDie);
