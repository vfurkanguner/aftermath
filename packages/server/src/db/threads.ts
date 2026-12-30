import { Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { AgentId, type EventBody, PermissionMode, type SandboxMode, Thread, ThreadTriage, WORKTREE_ORIGINS } from "@aftermath/contracts";
import { readPulls, shownPulls } from "./thread-pulls.js";
import type { CardThreadState, CreatorFacts } from "./thread-tree.js";
import { toTotals } from "./usage.js";
import { bindChatThread } from "./worktrees.js";
import { named } from "./repo-names.js";

/**
 * A thread as stored: no derived `status`, no queue (its own tables, `queued-messages.ts`), plus
 * the session and always-allow list.
 */
const { status: _status, queue: _queue, queuePaused: _queuePaused, queueResumesAt: _queueResumesAt, switchesTo: _switchesTo, ...threadFields } = Thread.fields;
export const ThreadRow = Schema.Struct({
  ...threadFields,
  agentSessionId: Schema.NullOr(Schema.String),
  alwaysAllowedTools: Schema.fromJsonString(Schema.Array(Schema.String)),
});
export type ThreadRow = Omit<Thread, "status" | "queue" | "queuePaused" | "queueResumesAt" | "switchesTo"> & {
  readonly agentSessionId: string | null;
  readonly alwaysAllowedTools: ReadonlyArray<string>;
};

/** With the thread's usage totals (`thread_usage`, kept by migration 0005's triggers); NULL without usage. */
const COLUMNS = `threads.id AS id, threads.project_id AS projectId, threads.title AS title,
  threads.agent AS agent, threads.model AS model, threads.effort AS effort, threads.permission_mode AS permissionMode,
  threads.agent_session_id AS agentSessionId, threads.always_allowed_tools AS alwaysAllowedTools,
  threads.account_id AS accountId, threads.sandbox AS sandbox,
  threads.created_at AS createdAt, threads.updated_at AS updatedAt, threads.pinned_at AS pinnedAt, threads.position AS position,
  threads.parent_thread_id AS parentThreadId, threads.hidden_at AS hiddenAt, threads.origin AS origin,
  card.id AS cardId, card.title AS cardTitle, card.column_id AS cardColumn, card.attention AS cardAttention,
  threads.last_seq AS lastSeq,
  threads.last_turn_errored AS lastTurnErrored,
  tu.turns AS usageTurns, tu.input_tokens AS usageInputTokens, tu.output_tokens AS usageOutputTokens,
  tu.cache_read_tokens AS usageCacheReadTokens, tu.cache_known_input_tokens AS usageCacheKnownInputTokens,
  tu.cost_usd AS usageCostUsd, tu.unknown_cost_turns AS usageUnknownCostTurns,
  wt.branch AS worktreeBranch, wt.card_id AS worktreeCardId, wt.origin AS worktreeOrigin,
  wt.base_dirty AS worktreeBaseDirty,
  threads.scheduled_task_id AS scheduledTaskId, st.title AS scheduledTaskTitle, threads.unattended AS unattendedFlag,
  threads.move_state AS moveState, threads.moved_to AS movedTo,
  threads.archived_at AS archivedAt, threads.pinned_files AS pinnedFiles,
  (SELECT json_group_array(json_object('id', r.id, 'path', r.path)) FROM (SELECT rp.id, rp.path FROM worktrees rw JOIN projects rp ON rp.id = rw.project_id
    WHERE rw.repo_thread_id = threads.id ORDER BY rw.created_at, rw.rowid) r) AS furtherRepos,
  (SELECT path FROM projects WHERE id = threads.project_id) AS projectPath,
  (SELECT tp.body FROM thread_pulls tp WHERE tp.thread_id = threads.id) AS pullsBody,
  threads.triage AS triage, threads.shared_at AS sharedAt, starter.id AS starterId, starter.name AS starterName,
  (SELECT b.id FROM bots b WHERE b.thread_id = threads.id) AS botId,
  (SELECT json_group_array(bp.account_id) FROM bot_people bp JOIN bots b ON b.id = bp.bot_id WHERE b.thread_id = threads.id) AS botPeople`;
/**
 * With the thread's worktree (phase 6, `worktrees.thread_id` is unique): branch, card, origin
 * and the dirty-base flag only, never a path. With the card whose main thread it is
 * (`cards.thread_id` is unique), for a card chat's row.
 */
const FROM = `threads LEFT JOIN thread_usage tu ON tu.thread_id = threads.id
  LEFT JOIN worktrees wt ON wt.thread_id = threads.id
  LEFT JOIN cards card ON card.thread_id = threads.id
  LEFT JOIN scheduled_tasks st ON st.id = threads.scheduled_task_id
  LEFT JOIN remote_accounts starter ON starter.id = threads.created_by`;

const {
  lastTurnErrored: _lastTurnErrored,
  usage: _usage,
  worktree: _worktree,
  pinnedAt: _pinnedAt,
  position: _position,
  hidden: _hidden,
  card: _card,
  origin: _origin,
  scheduledTask: _scheduledTask,
  unattended: _unattended,
  move: _move,
  archivedAt: _archivedAt,
  pinnedFiles: _pinnedFiles,
  triage: _triage,
  private: _private,
  startedBy: _startedBy,
  bot: _bot,
  people: _people,
  effort: _effort,
  repos: _repos,
  pulls: _pulls,
  ...rowFields
} = ThreadRow.fields;
const UsageCount = Schema.NullOr(Schema.Number);
const StoredRow = Schema.Struct({
  ...rowFields,
  pinnedAt: Schema.NullOr(Schema.String),
  position: Schema.NullOr(Schema.Number),
  /** `LAST_TURN_ERRORED`: 1, 0, or NULL (no ended turn). */
  lastTurnErrored: Schema.NullOr(Schema.Number),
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
  /** Epoch ms the thread left the sidebar; NULL while shown. */
  hiddenAt: Schema.NullOr(Schema.Number),
  cardId: Schema.NullOr(Schema.String),
  cardTitle: Schema.NullOr(Schema.String),
  cardColumn: Schema.NullOr(Schema.String),
  cardAttention: Schema.NullOr(Schema.String),
  /** 0037: `aftermath`, or `terminal` for an imported Claude Code session. */
  origin: Schema.String,
  /** 0039: the scheduled task whose run opened the chat (its title: NULL once the task is deleted). */
  scheduledTaskId: Schema.NullOr(Schema.String),
  scheduledTaskTitle: Schema.NullOr(Schema.String),
  /** 0039: 1 while a scheduled chat runs unattended (until the owner writes in it). */
  unattendedFlag: Schema.Int,
  /** 0048 thread move: `moving|moved|arriving`, NULL for a normal thread; the peer as JSON. */
  moveState: Schema.NullOr(Schema.String),
  movedTo: Schema.NullOr(Schema.String),
  /** 0086: when the owner archived the chat; NULL while not archived. */
  archivedAt: Schema.NullOr(Schema.String),
  /** 0086: the pinned files as a JSON array of paths; NULL when none. */
  pinnedFiles: Schema.NullOr(Schema.String),
  /** 0093 (AFT-642): the effort the next turn runs with; NULL: the model's default. */
  effort: Schema.NullOr(Schema.String),
  /** 0095: the owner's Later or Done mark as JSON (`ThreadTriage`); NULL when not marked. */
  triage: Schema.NullOr(Schema.String),
  /** 0097: when it was shared with the project; NULL: the owner's and its starter's only. */
  sharedAt: Schema.NullOr(Schema.String),
  starterId: Schema.NullOr(Schema.String),
  starterName: Schema.NullOr(Schema.String),
  botId: Schema.NullOr(Schema.String),
  botPeople: Schema.fromJsonString(Schema.Array(Schema.String)),
  /** 0110: the other repositories it works in, as JSON (`[]`: none). */
  /** 0111: the pull requests opened from it (`StoredPulls` as JSON). */
  pullsBody: Schema.NullOr(Schema.String),
  furtherRepos: Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String, path: Schema.String }))),
  projectPath: Schema.String,
});

const decodeTriage = Schema.decodeUnknownOption(Schema.fromJsonString(ThreadTriage));

/** 0086: the stored pinned files, read leniently (anything but an array of strings reads as none). */
const pinnedFilesOf = (stored: string | null): ReadonlyArray<string> => {
  if (stored === null) return [];
  try {
    const raw: unknown = JSON.parse(stored);
    return Array.isArray(raw) ? raw.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
};

/** 0048: the stored move state and peer, read leniently (a malformed peer reads as unknown). */
const moveOf = (state: string | null, peer: string | null): ThreadRow["move"] => {
  if (state !== "moving" && state !== "moved" && state !== "arriving") return undefined;
  let parsed: { name: string; hostId: string | null } | null = null;
  try {
    const raw: unknown = peer === null ? null : JSON.parse(peer);
    if (typeof raw === "object" && raw !== null && typeof (raw as { name?: unknown }).name === "string") {
      const hostId = (raw as { hostId?: unknown }).hostId;
      parsed = { name: (raw as { name: string }).name, hostId: typeof hostId === "string" ? hostId : null };
    }
  } catch {
    parsed = null;
  }
  return { state, peer: parsed };
};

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
    position,
    hiddenAt,
    cardId,
    cardTitle,
    cardColumn,
    cardAttention,
    origin,
    scheduledTaskId,
    scheduledTaskTitle,
    unattendedFlag,
    moveState,
    movedTo,
    lastTurnErrored,
    archivedAt,
    pinnedFiles,
    effort,
    triage: storedTriage,
    sharedAt,
    starterId,
    starterName,
    botId,
    botPeople,
    furtherRepos,
    projectPath,
    pullsBody,
    ...fields
  } = stored;
  const move = moveOf(moveState, movedTo);
  // An archived chat is out of the sidebar like a hidden one (every sidebar list reads `hidden`).
  const hidden = hiddenAt !== null || archivedAt !== null;
  const pins = pinnedFilesOf(pinnedFiles);
  const pulls = pullsBody === null ? null : readPulls(pullsBody);
  // Read leniently: a mark this version cannot read is no mark.
  const triage = storedTriage === null ? undefined : Option.getOrUndefined(decodeTriage(storedTriage));
  const base: typeof fields & Pick<ThreadRow, "position" | "archivedAt" | "pinnedFiles" | "effort" | "triage" | "private" | "startedBy" | "repos" | "pulls" | "bot" | "people"> = {
    ...fields,
    ...(triage === undefined ? {} : { triage }),
    ...(position === null ? {} : { position }),
    ...(furtherRepos.length === 0 ? {} : { repos: named([{ id: fields.projectId, path: projectPath }, ...furtherRepos]).map(({ id, name }) => ({ id, name })) }),
    ...(pulls === null ? {} : { pulls: shownPulls(pulls) }),
    ...(sharedAt === null ? { private: true as const } : {}),
    ...(botId === null ? {} : { bot: botId }),
    ...(botPeople.length === 0 ? {} : { people: botPeople }),
    ...(starterId === null ? {} : { startedBy: { accountId: starterId, name: starterName ?? "" } }),
    ...(effort === null || effort === "" ? {} : { effort }),
    ...(archivedAt === null ? {} : { archivedAt }),
    ...(pins.length === 0 ? {} : { pinnedFiles: pins }),
  };
  const moved: ThreadRow = move === undefined ? { ...base, hidden } : { ...base, hidden, move };
  const shown: ThreadRow = lastTurnErrored === 1 ? { ...moved, lastTurnErrored: true } : moved;
  const imported: ThreadRow = origin === "terminal" ? { ...shown, origin: "terminal" } : shown;
  const scheduled: ThreadRow =
    scheduledTaskId === null || scheduledTaskTitle === null
      ? imported
      : { ...imported, scheduledTask: { id: scheduledTaskId, title: scheduledTaskTitle } };
  const tree: ThreadRow = unattendedFlag === 0 ? scheduled : { ...scheduled, unattended: true };
  const withCard: ThreadRow =
    cardId === null
      ? tree
      : { ...tree, card: { id: cardId, title: cardTitle ?? "", column: cardColumn ?? "", attention: cardAttention } };
  const rest: ThreadRow = pinnedAt === null ? withCard : { ...withCard, pinnedAt };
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
const allRows = SqlSchema.findAll({
  Request: Schema.Void,
  Result: StoredRow,
  execute: () =>
    query(
      `SELECT ${COLUMNS} FROM ${FROM}
        ORDER BY threads.pinned_at IS NULL, threads.updated_at DESC, threads.rowid DESC`,
      [],
    ),
});

export const get = (id: string) => byId(id).pipe(Effect.map(Option.map(toRow)), Effect.orDie);

export const listByProject = (projectId: string) =>
  byProject(projectId).pipe(Effect.map((rows) => rows.map(toRow)), Effect.orDie);

export const listAll = () =>
  allRows(undefined).pipe(Effect.map((rows) => rows.map(toRow)), Effect.orDie);

export const insert = (t: {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly agent: AgentId;
  readonly model: string;
  /** AFT-642: the effort its turns run with; absent: the model's default. */
  readonly effort?: string | undefined;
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
  /** The root chat it hangs under (`parentFor`); default null, a root. */
  readonly parentThreadId?: string | null | undefined;
  /** 0097: everyone on the project reads it from its insert (the board's chats); default: unshared. */
  readonly shared?: boolean | undefined;
  /** 0097: the remote account that starts it; absent: the owner. */
  readonly startedBy?: string | undefined;
  /** Out of the sidebar from its insert (a review chat, say); default false. */
  readonly hidden?: boolean | undefined;
  /** The thread's sandbox from its first turn; default "on" (card and review chats). */
  readonly sandbox?: SandboxMode | undefined;
  /**
   * Scheduled tasks: a run's chat (its task, unattended from its insert, and the task's turn cap
   * while unattended). Absent: none of it.
   */
  readonly scheduled?: { readonly taskId: string; readonly maxTurns: number | null } | undefined;
  /**
   * AFT-630: unattended from its insert with no scheduled task (a runner machine's chat for another
   * Mac's card run): its turns get the card-turn profile. Implied by `scheduled`.
   */
  readonly unattended?: boolean | undefined;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = new Date().toISOString();
    const parent = t.parentThreadId ?? null;
    const hiddenAt = t.hidden === true ? Date.now() : null;
    const sandbox: SandboxMode = t.sandbox ?? "on";
    const sched = t.scheduled;
    const write = sql`INSERT INTO threads (id, project_id, title, agent, model, effort, permission_mode, account_id, created_at, updated_at,
        parent_thread_id, hidden_at, sandbox, scheduled_task_id, unattended, max_turns, shared_at, created_by)
      VALUES (${t.id}, ${t.projectId}, ${t.title}, ${t.agent}, ${t.model}, ${t.effort ?? null}, ${t.permissionMode}, ${t.accountId}, ${now}, ${now},
        ${parent}, ${hiddenAt}, ${sandbox}, ${sched?.taskId ?? null}, ${sched === undefined && t.unattended !== true ? 0 : 1}, ${sched?.maxTurns ?? null},
        ${t.shared === true ? now : null}, ${t.startedBy ?? null})`;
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

/** One imported turn: its events in order (agent import, `outside-sessions/history.ts`). */
export interface ImportedTurn {
  readonly turnId: string;
  /** ISO time of the turn's first message in the transcript; every row of the turn carries it. */
  readonly at: string;
  readonly bodies: ReadonlyArray<EventBody>;
}

/**
 * Agent import (0037): a root chat continued from a Claude Code session started outside
 * Aftermath. The thread (`origin = 'terminal'`, `agent_session_id` = the session its next turn
 * resumes, `origin_session_id` = the outside session's own id) and its history rows (`imported = 1`,
 * seqs from 1) are written in ONE transaction: a chat never exists without its history. A chat
 * already made from the same outside session (checked in the transaction; the unique index
 * `threads_origin_session` backs it) is returned instead, and nothing is written.
 */
export const insertImported = (t: {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly agent: AgentId;
  readonly model: string;
  readonly permissionMode: PermissionMode;
  readonly accountId: string;
  readonly sandbox: SandboxMode;
  readonly sessionId: string;
  readonly originSessionId: string;
  readonly turns: ReadonlyArray<ImportedTurn>;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = new Date().toISOString();
    const id = yield* sql.withTransaction(
      Effect.gen(function* () {
        const taken = yield* sql<{ readonly id: string }>`SELECT id FROM threads WHERE origin_session_id = ${t.originSessionId} OR agent_session_id = ${t.originSessionId} LIMIT 1`;
        if (taken[0] !== undefined) return taken[0].id;
        yield* sql`INSERT INTO threads (id, project_id, title, agent, model, permission_mode, account_id, created_at, updated_at,
            parent_thread_id, hidden_at, sandbox, agent_session_id, origin, origin_session_id)
          VALUES (${t.id}, ${t.projectId}, ${t.title}, ${t.agent}, ${t.model}, ${t.permissionMode}, ${t.accountId}, ${now}, ${now},
            NULL, NULL, ${t.sandbox}, ${t.sessionId}, 'terminal', ${t.originSessionId})`;
        let seq = 0;
        for (const turn of t.turns) {
          for (const body of turn.bodies) {
            seq += 1;
            yield* sql`INSERT INTO messages (thread_id, seq, turn_id, type, body, at, imported)
              VALUES (${t.id}, ${seq}, ${turn.turnId}, ${body.type}, ${JSON.stringify(body)}, ${turn.at}, 1)`;
          }
        }
        return t.id;
      }),
    );
    return toRow(yield* Effect.fromOption(yield* byId(id)));
  }).pipe(Effect.orDie);

/**
 * Every session id a thread holds (`agent_session_id`) or came from (`origin_session_id`): an
 * outside session already linked to a chat is not listed again.
 */
export const linkedSessionIds = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly a: string | null; readonly o: string | null }>`
      SELECT agent_session_id AS a, origin_session_id AS o FROM threads
      WHERE agent_session_id IS NOT NULL OR origin_session_id IS NOT NULL`;
    const ids = new Set<string>();
    for (const row of rows) {
      if (row.a !== null) ids.add(row.a);
      if (row.o !== null) ids.add(row.o);
    }
    return ids as ReadonlySet<string>;
  }).pipe(Effect.orDie);

/** A chat holding a session: its own (`agent_session_id`) or the outside one it came from. */
export interface SessionHolder {
  readonly id: string;
  readonly projectId: string;
  readonly accountId: string;
}

/**
 * The chat that holds `sessionId`, as the session its next turn resumes or as the outside session
 * it was imported from (an imported chat that forked holds both). Null when none does. Any project:
 * the caller checks that it is the project (and account) it asked for.
 */
export const sessionHolder = (sessionId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<SessionHolder>`
      SELECT id, project_id AS projectId, account_id AS accountId FROM threads
      WHERE agent_session_id = ${sessionId} OR origin_session_id = ${sessionId}
      ORDER BY created_at DESC, rowid DESC LIMIT 1`;
    return rows[0] ?? null;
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

/** AFT-642: the next turn's effort (null: the model's default). Does not bump `updated_at`. Read at each turn. */
export const setEffort = (id: string, effort: string | null) =>
  update((sql) => sql`UPDATE threads SET effort = ${effort} WHERE id = ${id}`);

/** Does not bump `updated_at`: a settings change must not reorder the sidebar. Read at each turn. */
export const setSandbox = (id: string, mode: SandboxMode) =>
  update((sql) => sql`UPDATE threads SET sandbox = ${mode} WHERE id = ${id}`);

/** Does not bump `updated_at`: a session id is bookkeeping, not thread activity. */
export const setSessionId = (id: string, sessionId: string) =>
  update((sql) => sql`UPDATE threads SET agent_session_id = ${sessionId} WHERE id = ${id}`);

/** Forgets a session the agent no longer has; the next turn starts fresh. No `updated_at` bump. */
export const clearSessionId = (id: string) =>
  update((sql) => sql`UPDATE threads SET agent_session_id = NULL WHERE id = ${id}`);

/** AFT-651: the switch a pending context handoff comes from. */
export interface HandoffPending {
  readonly fromAgent: AgentId;
  readonly fromModel: string;
}

/**
 * AFT-651: switches the thread's agent, model, effort and account, drops its session (the old
 * agent's; the next turn starts fresh) and marks the handoff pending, in one statement. Does not
 * bump `updated_at`. A pending handoff from an earlier switch keeps its origin (the chat's turns
 * are still the old agent's).
 */
export const switchAgent = (
  id: string,
  p: { readonly agent: AgentId; readonly model: string; readonly effort: string | null; readonly accountId: string; readonly pending: HandoffPending },
) =>
  update(
    (sql) => sql`UPDATE threads SET agent = ${p.agent}, model = ${p.model}, effort = ${p.effort}, account_id = ${p.accountId},
      agent_session_id = NULL, handoff_pending = COALESCE(handoff_pending, ${JSON.stringify(p.pending)}) WHERE id = ${id}`,
  );

/**
 * The next turn starts a new session of the same agent and is handed the thread's turns (a message
 * edited, a fork, a summing up). A switch still waiting to be handed over keeps its own record.
 */
export const restartSession = (id: string, pending: HandoffPending) =>
  update(
    (sql) => sql`UPDATE threads SET agent_session_id = NULL,
      handoff_pending = COALESCE(handoff_pending, ${JSON.stringify(pending)}) WHERE id = ${id}`,
  );

/** AFT-651: the same agent's other model, from the next turn (the session goes on). */
export const setModel = (id: string, model: string, effort: string | null) =>
  update((sql) => sql`UPDATE threads SET model = ${model}, effort = ${effort} WHERE id = ${id}`);

/** AFT-651: the switch whose handoff the next turn delivers; null when none waits. */
export const handoffPendingOf = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly h: string | null }>`SELECT handoff_pending AS h FROM threads WHERE id = ${id}`;
    const raw = rows[0]?.h ?? null;
    if (raw === null) return null;
    try {
      const v = JSON.parse(raw) as HandoffPending;
      return typeof v.fromAgent === "string" && typeof v.fromModel === "string" ? v : null;
    } catch {
      return null;
    }
  }).pipe(Effect.orDie);

/** AFT-651: the handoff reached the new agent (its turn ran). */
export const clearHandoffPending = (id: string) =>
  update((sql) => sql`UPDATE threads SET handoff_pending = NULL WHERE id = ${id}`);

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

/** Bumps the thread's activity and its parent's: a sub-chat's turn is activity under its root. */
export const touch = (id: string) =>
  update(
    (sql, now) => sql`UPDATE threads SET updated_at = ${now}
      WHERE id = ${id} OR id = (SELECT parent_thread_id FROM threads WHERE id = ${id})`,
  );

/** Bumps only the thread's parent (none: a no-op), as when a sub-chat is made under it. */
export const touchParentOf = (id: string) =>
  update(
    (sql, now) => sql`UPDATE threads SET updated_at = ${now}
      WHERE id = (SELECT parent_thread_id FROM threads WHERE id = ${id})`,
  );

/**
 * Pins (keeping an existing pin's time) or unpins. Does not bump `updated_at`: pinning moves the
 * chat by its pin, not as activity. Only a shown root is pinned: pinning a nested or hidden thread
 * is a no-op. It leaves its place by hand when it changes parts (`place` gives it one there).
 */
export const setPinned = (id: string, pinned: boolean) =>
  update((sql, now) =>
    pinned
      ? sql`UPDATE threads SET pinned_at = COALESCE(pinned_at, ${now}),
            position = CASE WHEN pinned_at IS NULL THEN NULL ELSE position END
          WHERE id = ${id} AND parent_thread_id IS NULL AND hidden_at IS NULL`
      : sql`UPDATE threads SET pinned_at = NULL, position = CASE WHEN pinned_at IS NULL THEN position END WHERE id = ${id}`,
  );

/**
 * A part's new order: `order` as given, and between its threads those it lacks that had a place,
 * each still after the one it followed.
 */
export const mergeOrder = (placed: ReadonlyArray<string>, order: ReadonlyArray<string>): ReadonlyArray<string> => {
  const out = [...new Set(order)];
  placed.forEach((id, i) => {
    if (!out.includes(id)) out.splice(i === 0 ? 0 : out.indexOf(placed[i - 1]!) + 1, 0, id);
  });
  return out;
};

/**
 * `PlaceThread`: pins or unpins the thread and numbers its part of the list as `order` has it. Ids
 * of other parts, and of threads gone, are passed over. Nothing changes for a thread that cannot be
 * in that part. Does not bump `updated_at`.
 */
export const place = (id: string, pinned: boolean, order: ReadonlyArray<string>) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* setPinned(id, pinned);
        const rows = yield* sql<{ readonly id: string; readonly position: number | null; readonly pinned: number }>`
          SELECT id, position, pinned_at IS NOT NULL AS pinned FROM threads
          WHERE hidden_at IS NULL AND archived_at IS NULL ORDER BY position, id`;
        const part = new Map(rows.filter((r) => (r.pinned !== 0) === pinned).map((r) => [r.id, r.position]));
        if (!part.has(id)) return;
        const placed = [...part].filter(([, position]) => position !== null).map(([key]) => key);
        const next = mergeOrder(placed, order.filter((key) => part.has(key)));
        yield* Effect.forEach(
          next.map((key, i) => [key, i + 1] as const).filter(([key, position]) => part.get(key) !== position),
          ([key, position]) => sql`UPDATE threads SET position = ${position} WHERE id = ${key}`,
          { discard: true },
        );
      }),
    ),
  ).pipe(Effect.orDie);

/**
 * UI v3 P8d: archives (keeping an earlier archive time) or unarchives. Archiving unpins, as hiding
 * does. Does not bump `updated_at`.
 */
export const setArchived = (id: string, archived: boolean) =>
  update((sql, now) =>
    archived
      ? sql`UPDATE threads SET archived_at = COALESCE(archived_at, ${now}), pinned_at = NULL, position = NULL WHERE id = ${id}`
      : sql`UPDATE threads SET archived_at = NULL WHERE id = ${id}`,
  );

/** The owner's Later or Done mark (null clears it), stamped now; a shown root only, as a pin. No `updated_at` bump. */
export const setTriage = (id: string, mark: { readonly state: ThreadTriage["state"]; readonly until?: string | undefined } | null) =>
  update((sql, now) =>
    mark === null
      ? sql`UPDATE threads SET triage = NULL WHERE id = ${id}`
      : sql`UPDATE threads SET triage = ${JSON.stringify({ state: mark.state, at: now, ...(mark.until === undefined ? {} : { until: mark.until }) })}
          WHERE id = ${id} AND parent_thread_id IS NULL AND hidden_at IS NULL`,
  );

/** 0097: shared with everyone on the project, or not. No `updated_at` bump. */
export const setShared = (id: string, shared: boolean) =>
  update((sql, now) =>
    shared
      ? sql`UPDATE threads SET shared_at = COALESCE(shared_at, ${now}) WHERE id = ${id}`
      : sql`UPDATE threads SET shared_at = NULL WHERE id = ${id}`,
  );

/** UI v3 P8d: the pinned files, already checked (`validPinnedFile`); an empty list stores NULL. */
export const setPinnedFiles = (id: string, paths: ReadonlyArray<string>) =>
  update((sql) => sql`UPDATE threads SET pinned_files = ${paths.length === 0 ? null : JSON.stringify(paths)} WHERE id = ${id}`);

/** UI v3 P8d: moves the thread to another project; bumps `updated_at` (it shows at the top there). Other people are on that one, so it is no longer shared. */
export const setProject = (id: string, projectId: string) =>
  update((sql, now) => sql`UPDATE threads SET project_id = ${projectId}, shared_at = NULL, updated_at = ${now} WHERE id = ${id}`);

/** UI v3 P8d: whether any thread hangs under this one (`parent_thread_id`). */
export const hasChildren = (id: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql<{ n: number }>`SELECT COUNT(*) AS n FROM threads WHERE parent_thread_id = ${id}`.pipe(
      Effect.map((rows) => (rows[0]?.n ?? 0) > 0),
    ),
  ).pipe(Effect.orDie);

/**
 * Moves the thread to another account. Does not bump `updated_at`. The session id stays: the
 * caller has copied its transcript into the new account's config dir (or the next turn's resume
 * misses and starts fresh).
 */
export const setAccount = (id: string, accountId: string) =>
  update((sql) => sql`UPDATE threads SET account_id = ${accountId} WHERE id = ${id}`);

/** Whether the thread is any card's chat (its implement thread, or a review run's). */
/**
 * Scheduled tasks: whether the thread runs unattended (a scheduled run's chat the owner has not
 * written in), and its turn cap then. A missing thread is attended.
 */
export const unattendedOf = (id: string) =>
  query(`SELECT unattended, max_turns AS maxTurns FROM threads WHERE id = ?`, [id]).pipe(
    Effect.map((rows) => {
      const row = rows[0] as { readonly unattended?: unknown; readonly maxTurns?: unknown } | undefined;
      const unattended = row?.unattended === 1;
      const maxTurns = unattended && typeof row?.maxTurns === "number" && row.maxTurns > 0 ? row.maxTurns : null;
      return { unattended, maxTurns };
    }),
    Effect.orDie,
  );

/** Scheduled tasks: the owner wrote in the chat; it is an ordinary owner chat from now on. True when it changed. */
export const clearUnattended = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly id: string }>`UPDATE threads SET unattended = 0, max_turns = NULL
      WHERE id = ${id} AND unattended = 1 RETURNING id`;
    return rows.length > 0;
  }).pipe(Effect.orDie);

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
 * card keeps them and sends them to its next chat. Its sub-chats are hidden first, then unlinked by
 * `ON DELETE SET NULL`. Attachment files left on disk are swept at the next boot.
 */
export const remove = (id: string) =>
  update((sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        // Hidden and unpinned, as `setHidden` does (a sub-chat shown again never comes back pinned).
        yield* sql`UPDATE threads SET hidden_at = COALESCE(hidden_at, ${Date.now()}), pinned_at = NULL, position = NULL
          WHERE parent_thread_id = ${id}`;
        yield* sql`UPDATE attachments SET thread_id = NULL, turn_id = NULL
          WHERE thread_id = ${id} AND id IN (SELECT attachment_id FROM card_attachments)`;
        yield* sql`DELETE FROM threads WHERE id = ${id}`;
      }),
    ),
  );

/**
 * Hides or shows the threads; returns only the rows whose state changed (with their parent, so
 * the caller knows which roots to refresh). Does not bump `updated_at`.
 * Hiding also unpins (`pinned_at` cleared), so a thread shown again never comes back pinned.
 */
export const setHidden = (
  ids: ReadonlyArray<string>,
  hidden: boolean,
): Effect.Effect<
  ReadonlyArray<{ readonly id: string; readonly parentThreadId: string | null }>,
  never,
  SqlClient.SqlClient
> => {
  if (ids.length === 0) return Effect.succeed([]);
  const marks = ids.map(() => "?").join(", ");
  const text = hidden
    ? `UPDATE threads SET hidden_at = ?, pinned_at = NULL, position = NULL WHERE id IN (${marks}) AND hidden_at IS NULL
       RETURNING id, parent_thread_id AS parentThreadId`
    : `UPDATE threads SET hidden_at = NULL WHERE id IN (${marks}) AND hidden_at IS NOT NULL
       RETURNING id, parent_thread_id AS parentThreadId`;
  const params: ReadonlyArray<string | number> = hidden ? [Date.now(), ...ids] : ids;
  return Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(text, params)).pipe(
    Effect.map((rows) =>
      (rows as ReadonlyArray<{ readonly id: string; readonly parentThreadId: string | null }>).map((r) => ({
        id: r.id,
        parentThreadId: r.parentThreadId,
      })),
    ),
    Effect.orDie,
  );
};

/**
 * What `parentFor` needs about a thread that creates another: its own parent, and whether it is a
 * card's chat (`isCardThread`'s test) or an orphaned card thread. Null when it does not exist.
 */
export const creatorFacts = (
  threadId: string,
): Effect.Effect<(CreatorFacts & { readonly projectId: string }) | null, never, SqlClient.SqlClient> =>
  query(
    `SELECT t.id AS id, t.parent_thread_id AS parentThreadId, t.project_id AS projectId,
       (EXISTS (SELECT 1 FROM cards WHERE thread_id = t.id)
         OR EXISTS (SELECT 1 FROM card_runs WHERE thread_id = t.id)
         OR EXISTS (SELECT 1 FROM worktrees WHERE thread_id = t.id AND origin = 'card')) AS cardish
     FROM threads t WHERE t.id = ?`,
    [threadId],
  ).pipe(
    Effect.map((rows) => {
      const row = rows[0] as
        | { readonly id: string; readonly parentThreadId: string | null; readonly projectId: string; readonly cardish: number }
        | undefined;
      return row === undefined ? null : { id: row.id, parentThreadId: row.parentThreadId, projectId: row.projectId, cardish: row.cardish !== 0 };
    }),
    Effect.orDie,
  );

/**
 * The project's card threads (`cards.thread_id`) and review threads (`card_runs.thread_id`, only
 * those that still exist), each with its card and that card's column.
 */
export const cardThreadStates = (
  projectId: string,
): Effect.Effect<ReadonlyArray<CardThreadState>, never, SqlClient.SqlClient> =>
  query(
    `SELECT t.id AS threadId, c.id AS cardId, 'card' AS kind, c.column_id AS "column",
       t.parent_thread_id AS parentThreadId, t.hidden_at IS NOT NULL AS hidden
     FROM cards c JOIN threads t ON t.id = c.thread_id WHERE c.project_id = ?
     UNION
     SELECT t.id, c.id, 'review', c.column_id, t.parent_thread_id, t.hidden_at IS NOT NULL
     FROM card_runs r JOIN cards c ON c.id = r.card_id JOIN threads t ON t.id = r.thread_id
     WHERE c.project_id = ?`,
    [projectId, projectId],
  ).pipe(
    Effect.map((rows) =>
      (
        rows as ReadonlyArray<{
          readonly threadId: string;
          readonly cardId: string;
          readonly kind: "card" | "review";
          readonly column: string;
          readonly parentThreadId: string | null;
          readonly hidden: number;
        }>
      ).map((r) => ({
        threadId: r.threadId,
        cardId: r.cardId,
        kind: r.kind,
        column: r.column,
        parentThreadId: r.parentThreadId,
        hidden: r.hidden !== 0,
      })),
    ),
    Effect.orDie,
  );

/** The card's main thread and its review threads (those that still exist). */
export const cardThreadIds = (cardId: string): Effect.Effect<ReadonlyArray<string>, never, SqlClient.SqlClient> =>
  query(
    `SELECT thread_id AS id FROM cards WHERE id = ? AND thread_id IS NOT NULL
     UNION
     SELECT r.thread_id FROM card_runs r JOIN threads t ON t.id = r.thread_id WHERE r.card_id = ?`,
    [cardId, cardId],
  ).pipe(
    Effect.map((rows) => (rows as ReadonlyArray<{ readonly id: string }>).map((r) => r.id)),
    Effect.orDie,
  );
