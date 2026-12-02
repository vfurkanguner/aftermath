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
  threads.created_at AS createdAt, threads.updated_at AS updatedAt,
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

const { usage: _usage, worktree: _worktree, ...rowFields } = ThreadRow.fields;
const UsageCount = Schema.NullOr(Schema.Number);
const StoredRow = Schema.Struct({
  ...rowFields,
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
    ...rest
  } = stored;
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
      `SELECT ${COLUMNS} FROM ${FROM} WHERE threads.project_id = ? ORDER BY threads.updated_at DESC, threads.rowid DESC`,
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
