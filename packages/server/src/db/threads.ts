import { Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { AgentId, PermissionMode, type SandboxMode, Thread, WORKTREE_ORIGINS } from "@aftermath/contracts";
import { toTotals } from "./usage.js";
import { bindChatThread } from "./worktrees.js";

/**
 * A thread as stored: no derived `status`, no queue (its own tables, `queued-messages.ts`), plus
 * the session and always-allow list.
 */
const { status: _status, queue: _queue, queuePaused: _queuePaused, ...threadFields } = Thread.fields;
export const ThreadRow = Schema.Struct({
  ...threadFields,
  agentSessionId: Schema.NullOr(Schema.String),
  alwaysAllowedTools: Schema.fromJsonString(Schema.Array(Schema.String)),
});
export type ThreadRow = Omit<Thread, "status" | "queue" | "queuePaused"> & {
  readonly agentSessionId: string | null;
  readonly alwaysAllowedTools: ReadonlyArray<string>;
};

/** With the thread's usage totals (`thread_usage`, kept by migration 0005's triggers); NULL without usage. */
const COLUMNS = `threads.id AS id, threads.project_id AS projectId, threads.title AS title,
  threads.agent AS agent, threads.model AS model, threads.permission_mode AS permissionMode,
  threads.agent_session_id AS agentSessionId, threads.always_allowed_tools AS alwaysAllowedTools,
  threads.account_id AS accountId, threads.sandbox AS sandbox,
  threads.created_at AS createdAt, threads.updated_at AS updatedAt, threads.pinned_at AS pinnedAt,
  (SELECT COALESCE(MAX(m.seq), 0) FROM messages m WHERE m.thread_id = threads.id) AS lastSeq,
  tu.turns AS usageTurns, tu.input_tokens AS usageInputTokens, tu.output_tokens AS usageOutputTokens,
  tu.cache_read_tokens AS usageCacheReadTokens, tu.cache_known_input_tokens AS usageCacheKnownInputTokens,
  tu.cost_usd AS usageCostUsd, tu.unknown_cost_turns AS usageUnknownCostTurns,
  wt.branch AS worktreeBranch, wt.card_id AS worktreeCardId, wt.origin AS worktreeOrigin,
  wt.base_dirty AS worktreeBaseDirty`;
/**
 * With the thread's worktree (phase 6, `worktrees.thread_id` is unique): branch, card, origin
 * and the dirty-base flag only, never a path.
 */
const FROM = `threads LEFT JOIN thread_usage tu ON tu.thread_id = threads.id
  LEFT JOIN worktrees wt ON wt.thread_id = threads.id`;

const { usage: _usage, worktree: _worktree, pinnedAt: _pinnedAt, ...rowFields } = ThreadRow.fields;
const UsageCount = Schema.NullOr(Schema.Number);
const StoredRow = Schema.Struct({
  ...rowFields,
  pinnedAt: Schema.NullOr(Schema.String),
  usageTurns: UsageCount,
  usageInputTokens: UsageCount,
  usageOutputTokens: UsageCount,
  usageCacheReadTokens: UsageCount,
  usageCacheKnownInputTokens: UsageCount,
  usageCostUsd: UsageCount,
  usageUnknownCostTurns: UsageCount,
  worktreeBranch: Schema.NullOr(Schema.String),
  worktreeCardId: Schema.NullOr(Schema.String),
  worktreeOrigin: Schema.NullOr(Schema.Literals(WORKTREE_ORIGINS)),
  /** SQLite hands the flag back as 0 or 1. */
  worktreeBaseDirty: Schema.NullOr(Schema.Int),
});

const toRow = (stored: typeof StoredRow.Type): ThreadRow => {
  const {
    usageTurns,
    usageInputTokens,
    usageOutputTokens,
    usageCacheReadTokens,
    usageCacheKnownInputTokens,
    usageCostUsd,
    usageUnknownCostTurns,
    worktreeBranch,
    worktreeCardId,
    worktreeOrigin,
    worktreeBaseDirty,
    pinnedAt,
    ...fields
  } = stored;
  const rest: ThreadRow = pinnedAt === null ? fields : { ...fields, pinnedAt };
  const row: ThreadRow =
    worktreeBranch === null
      ? rest
      : {
          ...rest,
          worktree: {
            branch: worktreeBranch,
            cardId: worktreeCardId,
            origin: worktreeOrigin ?? "card",
            baseDirty: (worktreeBaseDirty ?? 0) !== 0,
          },
        };
  if (usageTurns === null) return row;
  return {
    ...row,
    usage: toTotals({
      turns: usageTurns,
      inputTokens: usageInputTokens ?? 0,
      outputTokens: usageOutputTokens ?? 0,
      cacheReadTokens: usageCacheReadTokens ?? 0,
      cacheKnownInputTokens: usageCacheKnownInputTokens ?? 0,
      costUsd: usageCostUsd,
      unknownCostTurns: usageUnknownCostTurns ?? 0,
    }),
  };
};

const query = (text: string, params: ReadonlyArray<string>) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(text, params));

const byId = SqlSchema.findOneOption({
  Request: Schema.String,
  Result: StoredRow,
  execute: (id) => query(`SELECT ${COLUMNS} FROM ${FROM} WHERE threads.id = ?`, [id]),
});
const byProject = SqlSchema.findAll({
  Request: Schema.String,
  Result: StoredRow,
  execute: (projectId) =>
    query(
      // Pinned chats first (the sidebar's top), each part by activity.
      `SELECT ${COLUMNS} FROM ${FROM} WHERE threads.project_id = ?
        ORDER BY threads.pinned_at IS NULL, threads.updated_at DESC, threads.rowid DESC`,
      [projectId],
    ),
});

export const get = (id: string) => byId(id).pipe(Effect.map(Option.map(toRow)), Effect.orDie);

export const listByProject = (projectId: string) =>
  byProject(projectId).pipe(Effect.map((rows) => rows.map(toRow)), Effect.orDie);

export const insert = (t: {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly agent: AgentId;
  readonly model: string;
  readonly permissionMode: PermissionMode;
  /** The thread's account, fixed for its life; the caller has resolved and checked it. */
  readonly accountId: string;
  /**
   * Phase 10 T12: a worktree chat's fresh `active` worktree row. Bound in the SAME transaction
   * as the insert (`Worktrees.bindChatThread`), so the thread never exists unbound (a send
   * could otherwise run in the root); a row that cannot be bound rolls the insert back (a
   * defect, like any failed insert). Absent: a root or card thread, the insert unchanged.
   */
  readonly bindWorktreeId?: string | undefined;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = new Date().toISOString();
    const write = sql`INSERT INTO threads (id, project_id, title, agent, model, permission_mode, account_id, created_at, updated_at)
      VALUES (${t.id}, ${t.projectId}, ${t.title}, ${t.agent}, ${t.model}, ${t.permissionMode}, ${t.accountId}, ${now}, ${now})`;
    const worktreeId = t.bindWorktreeId;
    if (worktreeId === undefined) {
      yield* write;
    } else {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* write;
          if (!(yield* bindChatThread(worktreeId, t.id))) {
            return yield* Effect.die(new Error("worktree chat bind refused"));
          }
        }),
      );
    }
    return toRow(yield* Effect.fromOption(yield* byId(t.id)));
  }).pipe(Effect.orDie);

const update = (run: (sql: SqlClient.SqlClient, now: string) => Effect.Effect<unknown, unknown>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* run(sql, new Date().toISOString());
  }).pipe(Effect.asVoid, Effect.orDie);

/*
 * Write functions below (rename, setPermissionMode, setSessionId, clearSessionId,
 * addAlwaysAllowed, touch):
 * writing to a missing id is a silent no-op, so callers must check with `get` first.
 */
/**
 * Does not bump `updated_at`: the sidebar orders threads by activity (creation, then
 * each turn's end via `touch`), never by a rename or a settings change.
 */
export const rename = (id: string, title: string) =>
  update((sql) => sql`UPDATE threads SET title = ${title} WHERE id = ${id}`);

/** Does not bump `updated_at`: a settings change must not reorder the sidebar. */
export const setPermissionMode = (id: string, mode: PermissionMode) =>
  update((sql) => sql`UPDATE threads SET permission_mode = ${mode} WHERE id = ${id}`);

/** Does not bump `updated_at`: a settings change must not reorder the sidebar. Read at each turn. */
export const setSandbox = (id: string, mode: SandboxMode) =>
  update((sql) => sql`UPDATE threads SET sandbox = ${mode} WHERE id = ${id}`);

/** Does not bump `updated_at`: a session id is bookkeeping, not thread activity. */
export const setSessionId = (id: string, sessionId: string) =>
  update((sql) => sql`UPDATE threads SET agent_session_id = ${sessionId} WHERE id = ${id}`);

/** Forgets a session the agent no longer has; the next turn starts fresh. No `updated_at` bump. */
export const clearSessionId = (id: string) =>
  update((sql) => sql`UPDATE threads SET agent_session_id = NULL WHERE id = ${id}`);

/** Idempotent: the tool name is added to the list at most once. */
export const addAlwaysAllowed = (id: string, toolName: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const row = yield* byId(id);
        if (row._tag === "None" || row.value.alwaysAllowedTools.includes(toolName)) return;
        const next = JSON.stringify([...row.value.alwaysAllowedTools, toolName]);
        yield* sql`UPDATE threads SET always_allowed_tools = ${next} WHERE id = ${id}`;
      }),
    );
  }).pipe(Effect.orDie);

export const touch = (id: string) =>
  update((sql, now) => sql`UPDATE threads SET updated_at = ${now} WHERE id = ${id}`);

/**
 * Pins (keeping an existing pin's time) or unpins. Does not bump `updated_at`: pinning moves the
 * chat by its pin, not as activity.
 */
export const setPinned = (id: string, pinned: boolean) =>
  update((sql, now) =>
    pinned
      ? sql`UPDATE threads SET pinned_at = COALESCE(pinned_at, ${now}) WHERE id = ${id}`
      : sql`UPDATE threads SET pinned_at = NULL WHERE id = ${id}`,
  );

/**
 * Moves the thread to another account. Does not bump `updated_at`. The session id stays: the
 * caller has copied its transcript into the new account's config dir (or the next turn's resume
 * misses and starts fresh).
 */
export const setAccount = (id: string, accountId: string) =>
  update((sql) => sql`UPDATE threads SET account_id = ${accountId} WHERE id = ${id}`);

/** Whether the thread is any card's chat (its implement thread, or a review run's). */
export const isCardThread = (id: string) =>
  query(
    `SELECT 1 AS hit FROM cards WHERE thread_id = ? UNION SELECT 1 FROM card_runs WHERE thread_id = ? LIMIT 1`,
    [id, id],
  ).pipe(
    Effect.map((rows) => rows.length > 0),
    Effect.orDie,
  );

/** The board columns whose card still runs on its chat (`DeleteThread` refuses those). */
const ACTIVE_CARD_COLUMNS = "('in_progress','review','test')";

/**
 * The card the thread is the chat of (its implement thread, or a review run's) while that card is
 * In progress, Review or Test; none otherwise.
 */
export const activeCardOf = (id: string) =>
  query(
    `SELECT id FROM cards WHERE thread_id = ? AND column_id IN ${ACTIVE_CARD_COLUMNS}
     UNION SELECT c.id FROM card_runs r JOIN cards c ON c.id = r.card_id
       WHERE r.thread_id = ? AND c.column_id IN ${ACTIVE_CARD_COLUMNS}
     LIMIT 1`,
    [id, id],
  ).pipe(
    Effect.map((rows) => {
      const first = rows[0] as { readonly id?: unknown } | undefined;
      return typeof first?.id === "string" ? Option.some(first.id) : Option.none<string>();
    }),
    Effect.orDie,
  );

/**
 * Deletes the thread. Its events, attachment rows, queue, usage, bookmarks and search entries go
 * with it (foreign keys and triggers); a card or worktree that named it keeps its row with the link
 * cleared. A card's images sent in it go back to pending first (in the same transaction), so the
 * card keeps them and sends them to its next chat. Attachment files left on disk are swept at the
 * next boot.
 */
export const remove = (id: string) =>
  update((sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`UPDATE attachments SET thread_id = NULL, turn_id = NULL
          WHERE thread_id = ${id} AND id IN (SELECT attachment_id FROM card_attachments)`;
        yield* sql`DELETE FROM threads WHERE id = ${id}`;
      }),
    ),
  );
