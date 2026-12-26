import { Data, Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import {
  AgentId,
  AttachmentRef,
  BOARD_COLUMNS,
  BoardColumn,
  CardAttention,
  CardKindSchema,
  CardPriority,
  CardType,
  type CardKind,
  MERGE_STATES,
  MergeQueuedBy,
  MergeState,
  PermissionMode,
  RiskLevel,
  SandboxSkips,
  TrackerSource,
} from "@aftermath/contracts";

/** The card's stored `attention` flag (`CARD_ATTENTIONS`): set by boot recovery, a failed run and a test run. */
export { CardAttention };

/** A card as stored. `contentRev` counts title/description edits; a run snapshots it. */
export const CardRow = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  /**
   * Card keys (0081): the card's number in its project (never reused) and its key, the project's
   * key and that number ("AFT-12"; it follows a renamed project key).
   */
  number: Schema.Int,
  key: Schema.String,
  column: BoardColumn,
  rank: Schema.String,
  title: Schema.String,
  description: Schema.String,
  contentRev: Schema.Int,
  agent: AgentId,
  model: Schema.String,
  permissionMode: PermissionMode,
  accountId: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  slug: Schema.NullOr(Schema.String),
  attention: Schema.NullOr(CardAttention),
  lastError: Schema.NullOr(Schema.String),
  /**
   * Agent card tools (0015): the run (null for a chat or an owner turn) and the thread of the
   * agent that made this card with `board_create_card`, and that agent's id; all null for the
   * owner's cards. The thread decides which agent may manage it.
   */
  createdByRunId: Schema.NullOr(Schema.String),
  createdByThreadId: Schema.NullOr(Schema.String),
  createdByAgent: Schema.NullOr(AgentId),
  /**
   * Scheduled tasks (0039): who made the card when no agent did (`scheduled task “Daily report”`),
   * and the scheduled run that made it (a restart never makes it twice). Null otherwise.
   */
  createdByLabel: Schema.NullOr(Schema.String),
  createdByTaskRun: Schema.NullOr(Schema.String),
  /**
   * Pipeline (0023): automatic returns to In progress (a review's `changes`, a failed test) since
   * the owner last moved, resumed, retried or replied; bounded by `board.autoRounds`.
   */
  autoRounds: Schema.Int,
  /**
   * C1 dispatcher (0027): the ids of the cards of the same project this card waits on, in the
   * order they were given (`kanban/dependencies.ts` checks them). A deleted card leaves every list.
   */
  dependsOn: Schema.fromJsonString(Schema.Array(Schema.String)),
  /**
   * C1 dispatcher (0029): the remote account of the last non-owner who wrote this card's prompt;
   * null when only the owner did. The dispatcher starts such a card as that non-owner.
   */
  nonOwnerAuthor: Schema.NullOr(Schema.String),
  /**
   * C3 merge queue (0036): the card's merge state (null: never queued, or it crossed the Done
   * boundary since), why it waits / failed / what is running, when it was queued (epoch ms, the
   * queue's order), by whom, and the merge commit that reached its base branch.
   */
  mergeState: Schema.NullOr(MergeState),
  mergeReason: Schema.NullOr(Schema.String),
  mergeQueuedAt: Schema.NullOr(Schema.Number),
  mergeQueuedBy: Schema.NullOr(MergeQueuedBy),
  mergedSha: Schema.NullOr(Schema.String),
  /**
   * Harness-caused failures (0040): the key of the card's last harness failure (null: none since
   * it last passed) and how many identical ones in a row (`kanban/harness-failures.ts`).
   */
  harnessReason: Schema.NullOr(Schema.String),
  harnessCount: Schema.Int,
  /** How many tests the last passing merge check skipped in the sandbox (`sandbox_skips.count`; 0: none). */
  sandboxSkipCount: Schema.Int,
  /**
   * Follow-up kinds (0053): `follow-up` / `follow-up-batch` for the harness's follow-up cards
   * (null: an ordinary card); the keys of the findings a follow-up card holds (`followUpKey`, for
   * dedupe); an archived follow-up card's weekly card.
   */
  kind: Schema.NullOr(CardKindSchema),
  followUpKeys: Schema.fromJsonString(Schema.Array(Schema.String)),
  followUpOf: Schema.NullOr(Schema.String),
  /** Goals (0055): a child card's goal (null: no goal). Two levels only (`kanban/goals.ts`). */
  parentId: Schema.NullOr(Schema.String),
  /**
   * P7b (0085): the board column the card sits in within its stage (`resolveCardColumn`); null or
   * absent: the stage's first column. Cleared whenever the card changes stage (`move`).
   */
  columnDefId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /**
   * Risk policy (0062): the level the policy gave the card's change at its last review's start
   * (JSON `ChangeRisk`, `kanban/risk-policy.ts`; null: never read), and the owner's raise.
   */
  risk: Schema.NullOr(Schema.String),
  riskRaised: Schema.NullOr(RiskLevel),
  /**
   * Card fields (0065): the card's priority, its type (null: not set yet, its agent infers it) and
   * a bug card's recorded regression test (JSON `BugProof`; null: none).
   */
  priority: CardPriority,
  cardType: Schema.NullOr(CardType),
  bugProof: Schema.NullOr(Schema.String),
  /**
   * AFT-609 (0089): the card's recorded acceptance tests (JSON `AcceptanceTests`; null or absent:
   * none) and the owner's gate on them (1: the agent stops for the owner's OK; 0 or absent: off).
   */
  acceptance: Schema.optionalKey(Schema.NullOr(Schema.String)),
  acceptanceGate: Schema.optionalKey(Schema.Number),
  /**
   * Ticket import (0071): where the card came from (null: Aftermath), the ticket's key and its
   * link. One card per (project, source, key).
   */
  source: Schema.NullOr(TrackerSource),
  sourceKey: Schema.NullOr(Schema.String),
  sourceUrl: Schema.NullOr(Schema.String),
  /**
   * Cloud 4b (0076): the paired account that made the card over a remote link, and its name as
   * this host stored it then; null: this Mac's own window (the host owner), an agent or a task.
   */
  createdByAccountId: Schema.NullOr(Schema.String),
  createdByAccountName: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type CardRow = typeof CardRow.Type;

/** Another card of the column already holds this rank (concurrent drops or creates). */
export class RankTaken extends Data.TaggedError("RankTaken")<{}> {}
/** Another card of the project already holds this slug. */
export class SlugTaken extends Data.TaggedError("SlugTaken")<{}> {}

/** Turns a rank or slug unique violation into its typed error; every other DB failure is a defect. */
const typedUnique = <A, E, R>(self: Effect.Effect<A, E | SqlError, R>) =>
  self.pipe(
    Effect.catch((e): Effect.Effect<never, RankTaken | SlugTaken> => {
      const err = e as { _tag?: string; reason?: { _tag?: string; constraint?: string } };
      const unique = err._tag === "SqlError" && err.reason?._tag === "UniqueViolation";
      const constraint = unique ? (err.reason?.constraint ?? "") : "";
      if (constraint.includes("rank")) return Effect.fail(new RankTaken());
      if (constraint.includes("slug")) return Effect.fail(new SlugTaken());
      return Effect.die(e);
    }),
  );

const COLUMNS = `id, project_id AS projectId,
  COALESCE(number, 0) AS number,
  COALESCE((SELECT p.card_key FROM projects p WHERE p.id = cards.project_id), 'CARD') || '-' || COALESCE(number, 0) AS key,
  column_id AS "column", rank, title, description,
  content_rev AS contentRev, agent, model, permission_mode AS permissionMode, account_id AS accountId,
  thread_id AS threadId, slug, attention, last_error AS lastError,
  created_by_run_id AS createdByRunId, created_by_thread_id AS createdByThreadId, created_by_agent AS createdByAgent,
  created_by_label AS createdByLabel, created_by_task_run AS createdByTaskRun,
  auto_rounds AS autoRounds, COALESCE(depends_on, '[]') AS dependsOn, non_owner_author AS nonOwnerAuthor,
  merge_state AS mergeState, merge_reason AS mergeReason, merge_queued_at AS mergeQueuedAt,
  merge_queued_by AS mergeQueuedBy, merged_sha AS mergedSha,
  harness_reason AS harnessReason, harness_count AS harnessCount,
  CASE WHEN sandbox_skips IS NOT NULL AND json_valid(sandbox_skips)
    THEN COALESCE(json_extract(sandbox_skips, '$.count'), 0) ELSE 0 END AS sandboxSkipCount,
  kind, COALESCE(follow_up_keys, '[]') AS followUpKeys, follow_up_of AS followUpOf,
  parent_id AS parentId, column_def_id AS columnDefId, risk, risk_raised AS riskRaised,
  COALESCE(priority, CASE WHEN kind IN ('follow-up', 'follow-up-batch') THEN 'low' ELSE 'medium' END) AS priority,
  card_type AS cardType, bug_proof AS bugProof,
  acceptance, COALESCE(acceptance_gate, 0) AS acceptanceGate,
  source, source_key AS sourceKey, source_url AS sourceUrl,
  created_by_account_id AS createdByAccountId, created_by_account_name AS createdByAccountName, created_at AS createdAt, updated_at AS updatedAt`;

const query = (text: string, params: ReadonlyArray<string | number | null> = []) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(text, params));

/*
 * The board's ordered read: one index range scan, `ORDER BY column_id, rank` (the order of the
 * unique `(project_id, column_id, rank)` index, so no sort), then grouped into board order in
 * memory. The SQL guarantees the order within a column; the grouping is ours, so no SQLite
 * version can reorder it. `rank` sorts bytewise, so `fractional-indexing` keys order correctly.
 */
const LIST_SQL = `SELECT ${COLUMNS} FROM cards WHERE project_id = ? ORDER BY column_id, rank COLLATE BINARY`;

const byProject = SqlSchema.findAll({
  Request: Schema.String,
  Result: CardRow,
  execute: (projectId) => query(LIST_SQL, [projectId]),
});
const byId = SqlSchema.findOneOption({
  Request: Schema.String,
  Result: CardRow,
  execute: (id) => query(`SELECT ${COLUMNS} FROM cards WHERE id = ?`, [id]),
});
const byTicketQuery = SqlSchema.findOneOption({
  Request: Schema.Struct({ projectId: Schema.String, source: Schema.String, key: Schema.String }),
  Result: CardRow,
  execute: (r) =>
    query(`SELECT ${COLUMNS} FROM cards WHERE project_id = ? AND source = ? AND source_key = ? LIMIT 1`, [r.projectId, r.source, r.key]),
});
const byThreadId = SqlSchema.findOneOption({
  Request: Schema.String,
  Result: CardRow,
  execute: (threadId) => query(`SELECT ${COLUMNS} FROM cards WHERE thread_id = ?`, [threadId]),
});
const ranksIn = SqlSchema.findAll({
  Request: Schema.Struct({ projectId: Schema.String, column: BoardColumn }),
  Result: Schema.Struct({ rank: Schema.String }),
  execute: ({ projectId, column }) =>
    query("SELECT rank FROM cards WHERE project_id = ? AND column_id = ? ORDER BY rank COLLATE BINARY", [
      projectId,
      column,
    ]),
});
const imageRows = (cardId: string, unsentOnly: boolean) =>
  query(
    `SELECT a.id AS id, a.name AS name, a.mime AS mime, a.kind AS kind, a.size AS size
     FROM card_attachments ca JOIN attachments a ON a.id = ca.attachment_id
     WHERE ca.card_id = ?${unsentOnly ? " AND a.thread_id IS NULL" : ""}
     ORDER BY ca.position`,
    [cardId],
  );
const images_ = SqlSchema.findAll({
  Request: Schema.Struct({ cardId: Schema.String, unsentOnly: Schema.Boolean }),
  Result: AttachmentRef,
  execute: ({ cardId, unsentOnly }) => imageRows(cardId, unsentOnly),
});

/** Every card of the project, in column order, then rank. At most `BOARD_CARDS_MAX` rows. */
export const listByProject = (projectId: string) =>
  byProject(projectId).pipe(
    Effect.map((rows) => BOARD_COLUMNS.flatMap((column) => rows.filter((r) => r.column === column))),
    Effect.orDie,
  );

/** The columns a queue position counts in (`queuePositions`): In progress, then Review. */
const QUEUE_COLUMNS: ReadonlyArray<BoardColumn> = ["in_progress", "review"];

const queueRows = SqlSchema.findAll({
  Request: Schema.String,
  Result: CardRow,
  execute: (projectId) =>
    query(
      `SELECT ${COLUMNS} FROM cards WHERE project_id = ? AND column_id IN (?, ?) ORDER BY column_id, rank COLLATE BINARY`,
      [projectId, ...QUEUE_COLUMNS],
    ),
});
const rowsByIds = SqlSchema.findAll({
  Request: Schema.Struct({ projectId: Schema.String, ids: Schema.Array(Schema.String) }),
  Result: CardRow,
  execute: ({ projectId, ids }) =>
    query(
      `SELECT ${COLUMNS} FROM cards WHERE project_id = ? AND column_id NOT IN (?, ?) AND id IN (${ids.map(() => "?").join(", ")})`,
      [projectId, ...QUEUE_COLUMNS, ...ids],
    ),
});

/**
 * What the card chats' states of a project need, in board order: the cards `ids` names (the
 * card chats), wherever they are, and every card of In progress and Review (their queue order
 * gives the queue positions). Not the rest of the board: Done, Backlog and Todo cards with no
 * card chat are not read.
 */
export const cardChatRows = (projectId: string, ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const queue = yield* queueRows(projectId);
    const others = ids.length === 0 ? [] : yield* rowsByIds({ projectId, ids });
    const rows = [...queue, ...others];
    return BOARD_COLUMNS.flatMap((column) => rows.filter((r) => r.column === column));
  }).pipe(Effect.orDie);

export const get = (id: string) => byId(id).pipe(Effect.orDie);

export const byThread = (threadId: string) => byThreadId(threadId).pipe(Effect.orDie);

const byTaskRunId = SqlSchema.findOneOption({
  Request: Schema.String,
  Result: CardRow,
  execute: (runId) => query(`SELECT ${COLUMNS} FROM cards WHERE created_by_task_run = ? LIMIT 1`, [runId]),
});
/** Scheduled tasks: the card a scheduled run made, if it made one. */
export const byTaskRun = (runId: string) => byTaskRunId(runId).pipe(Effect.orDie);

export const insert = (c: {
  readonly id: string;
  readonly projectId: string;
  readonly column: BoardColumn;
  readonly rank: string;
  readonly title: string;
  readonly description: string;
  readonly agent: AgentId;
  readonly model: string;
  readonly permissionMode: PermissionMode;
  /** The card's account; the caller has resolved and checked it. */
  readonly accountId: string;
  /** Set for a card an agent makes with the board tools (see `CardRow.createdBy*`). */
  readonly createdBy?: { readonly runId: string | null; readonly threadId: string; readonly agent: AgentId };
  /**
   * Scheduled tasks: see `CardRow.createdByLabel` / `createdByTaskRun`. `runId` null: made by the
   * board itself, not by a scheduled task's run (only the label is stored).
   */
  readonly createdByTask?: { readonly label: string; readonly runId: string | null };
  /** 2026-12-08: a harness follow-up card's kind and its findings' keys. */
  readonly kind?: CardKind;
  readonly followUpKeys?: ReadonlyArray<string>;
  /** Goals (2026-12-11): the child card's goal; the caller checked the two-level rules. */
  readonly parentId?: string | null;
  /** Card fields: absent → Low for a follow-up card, else Medium (`defaultPriority` decides the rest). */
  readonly priority?: CardPriority;
  readonly cardType?: CardType | null;
  /** Ticket import: the tracker, key and link of an imported ticket. */
  readonly ticket?: { readonly source: TrackerSource; readonly key: string; readonly url: string | null };
  /** UI v3 P8b "Add to board": the GitHub issue the card was made from (its link only; no ticket). */
  readonly link?: string;
  /** Cloud 4b: the paired account that made it over a remote link (absent: this Mac's own window). */
  readonly createdByAccount?: { readonly accountId: string; readonly name: string };
  /** 0101: starts marked (`keepSandboxed`). */
  readonly keepSandboxed?: boolean;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = new Date().toISOString();
    const by = c.createdBy;
    const task = c.createdByTask;
    const account = c.createdByAccount;
    // Card keys: the project's next number, taken in the same transaction as the insert (a failed
    // insert gives it back; a deleted card never does). Never below the project's highest number:
    // a sequence left behind its cards (2026-12-22: 635 with AFT-638 on the board, a project row
    // restored older than its cards) would otherwise hit `cards_project_number` on every create.
    yield* sql.withTransaction(Effect.gen(function* () {
    const taken = yield* sql<{ readonly n: number }>`UPDATE projects SET next_card_number = MAX(next_card_number,
        (SELECT COALESCE(MAX(number), 0) + 1 FROM cards WHERE cards.project_id = projects.id)) + 1
      WHERE id = ${c.projectId} RETURNING next_card_number - 1 AS n`;
    const number = taken[0]?.n ?? null;
    yield* sql`INSERT INTO cards (id, project_id, number, column_id, rank, title, description, agent, model, permission_mode, account_id,
        created_by_run_id, created_by_thread_id, created_by_agent, created_by_label, created_by_task_run, kind, follow_up_keys,
        parent_id, priority, card_type, source, source_key, source_url, created_by_account_id, created_by_account_name, keep_sandboxed, created_at, updated_at)
      VALUES (${c.id}, ${c.projectId}, ${number}, ${c.column}, ${c.rank}, ${c.title}, ${c.description}, ${c.agent}, ${c.model}, ${c.permissionMode}, ${c.accountId},
        ${by?.runId ?? null}, ${by?.threadId ?? null}, ${by?.agent ?? null}, ${task?.label ?? null}, ${task?.runId ?? null},
        ${c.kind ?? null}, ${c.followUpKeys === undefined || c.followUpKeys.length === 0 ? null : JSON.stringify(c.followUpKeys)},
        ${c.parentId ?? null}, ${c.priority ?? (c.kind === "follow-up" || c.kind === "follow-up-batch" ? "low" : "medium")}, ${c.cardType ?? null},
        ${c.ticket?.source ?? null}, ${c.ticket?.key ?? null}, ${c.ticket?.url ?? c.link ?? null},
        ${account?.accountId ?? null}, ${account?.name ?? null}, ${c.keepSandboxed === true ? 1 : 0}, ${now}, ${now})`;
    }));
    return yield* Effect.fromOption(yield* byId(c.id));
  }).pipe(typedUnique, Effect.orDie);

const writeRaw = (run: (sql: SqlClient.SqlClient, now: string) => Effect.Effect<unknown, SqlError>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* run(sql, new Date().toISOString());
  }).pipe(Effect.asVoid);
const write = (run: (sql: SqlClient.SqlClient, now: string) => Effect.Effect<unknown, SqlError>) =>
  writeRaw(run).pipe(Effect.orDie);

/*
 * Writing to a missing id is a silent no-op (as in `threads.ts`): callers check with `get`.
 */

/**
 * Edits the given fields (`undefined` leaves one alone). `content_rev` goes up by one when the
 * title or description actually changes, so a run's snapshot can tell it is stale.
 */
export const update = (
  id: string,
  fields: {
    readonly title?: string;
    readonly description?: string;
    readonly agent?: AgentId;
    readonly model?: string;
    readonly permissionMode?: PermissionMode;
    /** The caller refuses a change once the card has a thread (`AccountInvalid{ in-use }`). */
    readonly accountId?: string;
  },
) =>
  write((sql, now) =>
    sql.unsafe(
      `UPDATE cards SET
         content_rev = content_rev + CASE WHEN (?1 IS NOT NULL AND ?1 <> title)
                                           OR (?2 IS NOT NULL AND ?2 <> description) THEN 1 ELSE 0 END,
         title = COALESCE(?1, title), description = COALESCE(?2, description),
         agent = COALESCE(?3, agent), model = COALESCE(?4, model),
         permission_mode = COALESCE(?5, permission_mode), account_id = COALESCE(?8, account_id),
         updated_at = ?6
       WHERE id = ?7`,
      [
        fields.title ?? null,
        fields.description ?? null,
        fields.agent ?? null,
        fields.model ?? null,
        fields.permissionMode ?? null,
        now,
        id,
        fields.accountId ?? null,
      ],
    ),
  );

/**
 * A root chat moved to another account: the cards it hangs (made by it, or by one of its card
 * chats, as `parentFor` places them) take that account too, whatever their column or thread. A
 * live run keeps the account it started on; the next run moves its card chat (`engine.start`).
 * Returns the cards that changed, with their projects (none: nothing to move).
 */
export const followRootAccount = (rootThreadId: string, accountId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.unsafe<{ readonly id: string; readonly projectId: string }>(
      `UPDATE cards SET account_id = ?1, updated_at = ?2
       WHERE account_id <> ?1 AND created_by_thread_id IN (
         SELECT id FROM threads WHERE id = ?3 OR parent_thread_id = ?3)
       RETURNING id, project_id AS projectId`,
      [accountId, new Date().toISOString(), rootThreadId],
    );
  }).pipe(Effect.orDie);

/**
 * A chat of a card on another account than its card's: the card's account is the one its runs
 * use (the card is the source of truth), so the chat is moved there.
 */
export type StrayCardChat = { readonly threadId: string; readonly cardId: string; readonly accountId: string };

/**
 * Every chat of a card, with the card's account: its card thread, the threads of its runs (review,
 * and any other run that had its own), and a sub-chat under its card thread (none today: a parent
 * is always a root; read so an older one is never left behind).
 */
const CARD_CHATS = `
  SELECT c.id AS cardId, c.account_id AS accountId, c.thread_id AS threadId FROM cards c WHERE c.thread_id IS NOT NULL
  UNION SELECT c.id, c.account_id, r.thread_id FROM card_runs r JOIN cards c ON c.id = r.card_id WHERE r.thread_id IS NOT NULL
  UNION SELECT c.id, c.account_id, t.id FROM threads t JOIN cards c ON c.thread_id = t.parent_thread_id`;

const strayChats = (cardFilter: string, params: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.unsafe<StrayCardChat>(
      `WITH chats AS (${CARD_CHATS})
       SELECT ch.threadId AS threadId, ch.cardId AS cardId, ch.accountId AS accountId
       FROM chats ch JOIN threads t ON t.id = ch.threadId
       WHERE t.account_id <> ch.accountId AND ch.cardId IN (${cardFilter})
       ORDER BY ch.cardId, ch.threadId`,
      params,
    );
  }).pipe(Effect.orDie);

/**
 * The chats of a root chat's cards (those `followRootAccount` moves) whose account is not their
 * card's: what a root chat's move still has to move.
 */
export const strayChatsOfRoot = (rootThreadId: string) =>
  strayChats(
    `SELECT id FROM cards WHERE created_by_thread_id IN (SELECT id FROM threads WHERE id = ? OR parent_thread_id = ?)`,
    [rootThreadId, rootThreadId],
  );

/** The card's chats whose account is not the card's. */
export const strayChatsOfCard = (cardId: string) => strayChats(`?`, [cardId]);

/**
 * The card the thread is a chat of (as `CARD_CHATS` reads them), with the card's account; none
 * for any other thread.
 */
export const cardOfChat = (threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<{ readonly cardId: string; readonly projectId: string; readonly accountId: string }>(
      `SELECT id AS cardId, project_id AS projectId, account_id AS accountId FROM cards WHERE thread_id = ?1
       UNION ALL SELECT c.id, c.project_id, c.account_id FROM card_runs r JOIN cards c ON c.id = r.card_id WHERE r.thread_id = ?1
       UNION ALL SELECT c.id, c.project_id, c.account_id FROM threads t JOIN cards c ON c.thread_id = t.parent_thread_id WHERE t.id = ?1
       LIMIT 1`,
      [threadId],
    );
    return Option.fromNullishOr(rows[0]);
  }).pipe(Effect.orDie);

/**
 * The card takes the account its chat was moved to from the card chat's own picker (the card is
 * the source of truth; `update` refuses that once the card has a thread). Returns whether it changed.
 */
export const setAccount = (id: string, accountId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<{ readonly id: string }>(
      `UPDATE cards SET account_id = ?1, updated_at = ?2 WHERE id = ?3 AND account_id <> ?1 RETURNING id`,
      [accountId, new Date().toISOString(), id],
    );
    return rows.length > 0;
  }).pipe(Effect.orDie);

/**
 * Fails with `RankTaken` when another card of the column holds the rank. C3: a move across the
 * Merge/Done boundary (out of Merge or Done to a work column, or into them from one) clears the
 * merge-queue state, whatever route moved it, so a card that left the queue is out of it (an
 * in-flight merge re-checks the column before its move) and one entering Merge starts clean
 * (`enqueueMerge` queues it). Merge → Done (the harness, once the merge landed) keeps it, so a Done
 * card shows "Merged as …". `merged_sha` stays.
 */
export const move = (id: string, column: BoardColumn, rank: string) =>
  writeRaw(
    (sql, now) => sql`UPDATE cards SET
        merge_state = CASE WHEN (column_id IN ('merge','done')) <> (${column} IN ('merge','done')) THEN NULL ELSE merge_state END,
        merge_reason = CASE WHEN (column_id IN ('merge','done')) <> (${column} IN ('merge','done')) THEN NULL ELSE merge_reason END,
        merge_queued_at = CASE WHEN (column_id IN ('merge','done')) <> (${column} IN ('merge','done')) THEN NULL ELSE merge_queued_at END,
        merge_queued_by = CASE WHEN (column_id IN ('merge','done')) <> (${column} IN ('merge','done')) THEN NULL ELSE merge_queued_by END,
        harness_reason = CASE WHEN column_id <> ${column} THEN NULL ELSE harness_reason END,
        harness_count = CASE WHEN column_id <> ${column} THEN 0 ELSE harness_count END,
        column_def_id = CASE WHEN column_id <> ${column} THEN NULL ELSE column_def_id END,
        column_id = ${column}, rank = ${rank}, updated_at = ${now}
      WHERE id = ${id}`,
  ).pipe(typedUnique);

/** P7b: the board column the card sits in within its stage (null: the stage's first). */
export const setColumnDef = (id: string, columnDefId: string | null) =>
  write((sql) => sql`UPDATE cards SET column_def_id = ${columnDefId} WHERE id = ${id}`);

/** The merge states that are in the queue (`queueOrder`); `enqueueMerge` leaves these alone. */
export const MERGE_QUEUE_STATES: ReadonlyArray<(typeof MERGE_STATES)[number]> = ["queued", "merging", "waiting"];

/**
 * C3 §1: queues a card in Merge for merging (`queued`, now, by whom). A card outside Merge, already
 * in the queue (queued, merging, waiting), already merged (2026-12-07: on main, never queued again
 * until it goes back to work, which clears the state), or `cancelled` by the owner (until the owner moves it
 * again, which clears that), is left alone. Returns whether it was queued.
 */
export const enqueueMerge = (id: string, by: MergeQueuedBy) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<{ readonly id: string }>(
      `UPDATE cards SET merge_state = 'queued', merge_reason = NULL, merge_queued_at = ?1, merge_queued_by = ?2,
         updated_at = ?3
       WHERE id = ?4 AND column_id = 'merge' AND (attention IS NULL OR attention <> 'cancelled')
         AND (merge_state IS NULL OR merge_state NOT IN (${[...MERGE_QUEUE_STATES, "merged"].map((s) => `'${s}'`).join(", ")}))
       RETURNING id`,
      [Date.now(), by, new Date().toISOString(), id],
    );
    return rows.length > 0;
  }).pipe(Effect.orDie);

/**
 * C3: sets the card's merge state and its reason; `mergedSha` (when given) records the merge
 * commit, else the recorded one stays.
 */
export const setMerge = (
  id: string,
  m: { readonly state: MergeState; readonly reason: string | null; readonly mergedSha?: string },
) =>
  write(
    (sql, now) => sql`UPDATE cards SET merge_state = ${m.state}, merge_reason = ${m.reason},
        merged_sha = COALESCE(${m.mergedSha ?? null}, merged_sha), updated_at = ${now}
      WHERE id = ${id}`,
  );

/** 2026-12-07: the card leaves the merge queue's books (nothing to merge): no merge state, no reason. */
export const clearMerge = (id: string) =>
  write(
    (sql, now) => sql`UPDATE cards SET merge_state = NULL, merge_reason = NULL, merge_queued_at = NULL,
        merge_queued_by = NULL, updated_at = ${now}
      WHERE id = ${id}`,
  );

/**
 * A card owns one thread for life: sets it only while the card has none. Returns whether it
 * was set (false: the card already has a thread, or is gone).
 */
export const setThread = (id: string, threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql`UPDATE cards SET thread_id = ${threadId}, updated_at = ${new Date().toISOString()}
      WHERE id = ${id} AND thread_id IS NULL RETURNING id`;
    return rows.length > 0;
  }).pipe(Effect.orDie);

/** Fails with `SlugTaken` when another card of the project holds the slug. */
export const setSlug = (id: string, slug: string | null) =>
  writeRaw((sql) => sql`UPDATE cards SET slug = ${slug} WHERE id = ${id}`).pipe(typedUnique);

export const setAttention = (id: string, attention: CardAttention | null, lastError: string | null) =>
  write(
    (sql, now) =>
      sql`UPDATE cards SET attention = ${attention}, last_error = ${lastError}, updated_at = ${now} WHERE id = ${id}`,
  );

/** One rule file the owner let through (0028 `rule_files_accepted`): path and content hash. */
const AcceptedRuleFiles = Schema.Array(Schema.Struct({ path: Schema.String, sha256: Schema.NullOr(Schema.String) }));
export type AcceptedRuleFiles = typeof AcceptedRuleFiles.Type;
const decodeAccepted = Schema.decodeUnknownOption(Schema.fromJsonString(AcceptedRuleFiles));

/**
 * C0 §3: records the rule files (path and content hash) the owner let through by moving the card
 * on from a `rule-file` stop; later gates skip exactly these contents.
 */
export const setRuleFilesAccepted = (id: string, files: AcceptedRuleFiles) =>
  write(
    (sql, now) =>
      sql`UPDATE cards SET rule_files_accepted = ${JSON.stringify(files)}, updated_at = ${now} WHERE id = ${id}`,
  );

/** The rule files the owner let through; none when never set or unreadable (fail closed). */
export const ruleFilesAccepted = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly raw: string | null }>`SELECT rule_files_accepted AS raw FROM cards WHERE id = ${id}`;
    const raw = rows[0]?.raw ?? null;
    if (raw === null) return [] as AcceptedRuleFiles;
    const decoded = decodeAccepted(raw);
    return decoded._tag === "Some" ? decoded.value : ([] as AcceptedRuleFiles);
  }).pipe(Effect.orDie);

/**
 * C1 unattended §7 (0031): sets the card's progress note (`board_set_progress`; the caller has
 * checked its length). An empty note clears it. `updated_at` moves, so an open drawer re-reads.
 */
export const setProgress = (id: string, text: string) =>
  write(
    (sql, now) => sql`UPDATE cards SET progress = ${text === "" ? null : text}, updated_at = ${now} WHERE id = ${id}`,
  );

/** Moves the card's `updated_at` (a comment was added: open drawers read the card again). */
export const touch = (id: string) => write((sql, now) => sql`UPDATE cards SET updated_at = ${now} WHERE id = ${id}`);

/** The card's progress note; null when none was written or the card is gone. */
export const progress = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly progress: string | null }>`SELECT progress FROM cards WHERE id = ${id}`;
    return rows[0]?.progress ?? null;
  }).pipe(Effect.orDie);

/** Risk policy: the level the policy gave the card's change (JSON `ChangeRisk`). */
export const setRisk = (id: string, json: string) =>
  write((sql, now) => sql`UPDATE cards SET risk = ${json}, updated_at = ${now} WHERE id = ${id}`);

/** Risk policy: the owner's raise (null: none). */
export const setRiskRaised = (id: string, raised: RiskLevel | null) =>
  write((sql, now) => sql`UPDATE cards SET risk_raised = ${raised}, updated_at = ${now} WHERE id = ${id}`);

/** Card fields: the card's priority. */
export const setPriority = (id: string, priority: CardPriority) =>
  write((sql, now) => sql`UPDATE cards SET priority = ${priority}, updated_at = ${now} WHERE id = ${id}`);

/** Card fields: the card's type (null: not set). */
export const setCardType = (id: string, type: CardType | null) =>
  write((sql, now) => sql`UPDATE cards SET card_type = ${type}, updated_at = ${now} WHERE id = ${id}`);

/** Ticket import: the project's card for this ticket (any column, archived included), if any. */
export const byTicket = (projectId: string, source: TrackerSource, key: string) =>
  byTicketQuery({ projectId, source, key }).pipe(Effect.map(Option.getOrNull), Effect.orDie);

/** Ticket import: sets (or, with null, clears) the card's ticket. */
export const setTicket = (
  id: string,
  ticket: { readonly source: TrackerSource; readonly key: string; readonly url: string | null } | null,
) =>
  write(
    (sql, now) =>
      sql`UPDATE cards SET source = ${ticket?.source ?? null}, source_key = ${ticket?.key ?? null},
        source_url = ${ticket?.url ?? null}, updated_at = ${now} WHERE id = ${id}`,
  );

/** Card fields: a bug card's regression test (JSON `BugProof`; null clears it). */
export const setBugProof = (id: string, json: string | null) =>
  write((sql, now) => sql`UPDATE cards SET bug_proof = ${json}, updated_at = ${now} WHERE id = ${id}`);

/** AFT-609: the card's acceptance tests (JSON `AcceptanceTests`; null clears them). */
export const setAcceptance = (id: string, json: string | null) =>
  write((sql, now) => sql`UPDATE cards SET acceptance = ${json}, updated_at = ${now} WHERE id = ${id}`);

/** AFT-609: the owner's gate on the card's acceptance tests. */
export const setAcceptanceGate = (id: string, on: boolean) =>
  write((sql, now) => sql`UPDATE cards SET acceptance_gate = ${on ? 1 : 0}, updated_at = ${now} WHERE id = ${id}`);

/**
 * Card fields (aging): when each of `ids` last entered To do (epoch ms), from its transitions
 * (`card_transitions`, 0058). A card with none is absent.
 */
export const todoSince = (ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const out = new Map<string, number>();
    if (ids.length === 0) return out;
    const rows = yield* query(
      `SELECT card_id AS cardId, MAX(at) AS at FROM card_transitions
       WHERE field = 'column' AND value = 'todo' AND card_id IN (${ids.map(() => "?").join(", ")}) GROUP BY card_id`,
      ids,
    );
    for (const r of rows as ReadonlyArray<{ readonly cardId: unknown; readonly at: unknown }>) {
      const ms = typeof r.at === "string" ? Date.parse(r.at) : Number.NaN;
      if (typeof r.cardId === "string" && !Number.isNaN(ms)) out.set(r.cardId, ms);
    }
    return out;
  }).pipe(Effect.orDie);

/** When each of `ids` last entered `column` (ISO, from `card_transitions`); a card with none is absent. */
const lastEnteredAt = (ids: ReadonlyArray<string>, column: string) =>
  Effect.gen(function* () {
    const out = new Map<string, string>();
    if (ids.length === 0) return out;
    const rows = yield* query(
      `SELECT card_id AS cardId, MAX(at) AS at FROM card_transitions
       WHERE field = 'column' AND value = ? AND card_id IN (${ids.map(() => "?").join(", ")}) GROUP BY card_id`,
      [column, ...ids],
    );
    for (const r of rows as ReadonlyArray<{ readonly cardId: unknown; readonly at: unknown }>) {
      if (typeof r.cardId === "string" && typeof r.at === "string") out.set(r.cardId, r.at);
    }
    return out;
  });

/**
 * Owner 2026-12-14: when each of `ids` last moved into Done (ISO, its last `column` → `done`
 * transition; a merged card enters Done when it merges). A card in Done with no such transition
 * (it got there before transitions were recorded) falls back to a time no later write moves: its
 * last run's end, else when it was made (never `updated_at`, which an archive toggle or a field
 * edit bumps, and would send an old card to the top of Done). A card not in Done with none is absent.
 */
export const doneSince = (ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const out = yield* lastEnteredAt(ids, "done");
    const missing = ids.filter((id) => !out.has(id));
    if (missing.length === 0) return out;
    const rows = yield* query(
      `SELECT c.id AS cardId,
         COALESCE((SELECT MAX(r.ended_at) FROM card_runs r WHERE r.card_id = c.id), c.created_at) AS at
       FROM cards c WHERE c.column_id = 'done' AND c.id IN (${missing.map(() => "?").join(", ")})`,
      missing,
    );
    for (const r of rows as ReadonlyArray<{ readonly cardId: unknown; readonly at: unknown }>) {
      if (typeof r.cardId === "string" && typeof r.at === "string") out.set(r.cardId, r.at);
    }
    return out;
  }).pipe(Effect.orDie);

/** Sets the card's automatic round count (`auto_rounds`, never negative). */
export const setAutoRounds = (id: string, n: number) =>
  write((sql, now) => sql`UPDATE cards SET auto_rounds = ${n}, updated_at = ${now} WHERE id = ${id}`);

/**
 * Clears the card's harness streak when it is one of `where`'s (its key starts with `<where>: `):
 * that step just passed, so a later failure there is not "identical in a row".
 */
export const clearHarnessAt = (id: string, where: string) =>
  write(
    (sql, now) => sql`UPDATE cards SET harness_reason = NULL, harness_count = 0, updated_at = ${now}
      WHERE id = ${id} AND harness_reason IS NOT NULL AND substr(harness_reason, 1, ${where.length + 2}) = ${`${where}: `}`,
  );

/**
 * Sets the card's harness-failure streak (0040); `reason` null with `count` 0 clears it. A move to
 * another column clears it too (`move`): the card left the step that failed.
 */
export const setHarness = (id: string, reason: string | null, count: number) =>
  write(
    (sql, now) => sql`UPDATE cards SET harness_reason = ${reason}, harness_count = ${count}, updated_at = ${now} WHERE id = ${id}`,
  );

const decodeSandboxSkips = Schema.decodeUnknownOption(Schema.fromJsonString(SandboxSkips));

/** The tests the card's last passing merge check skipped in the sandbox (0040); null: none, or unreadable. */
export const sandboxSkips = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly skips: string | null }>`SELECT sandbox_skips AS skips FROM cards WHERE id = ${id}`;
    const raw = rows[0]?.skips ?? null;
    return raw === null ? null : Option.getOrNull(decodeSandboxSkips(raw));
  }).pipe(Effect.orDie);

/** Stores (or, with null or no skip, clears) the card's sandbox skips. */
export const setSandboxSkips = (id: string, skips: SandboxSkips | null) =>
  write((sql, now) => {
    const json = skips === null || skips.count === 0 ? null : JSON.stringify(skips);
    return sql`UPDATE cards SET sandbox_skips = ${json}, updated_at = ${now} WHERE id = ${id}`;
  });

/**
 * Finds the open card (not in Done) of the project with exactly this title: the one "Harness: …"
 * card a repeated harness failure opens or updates.
 */
export const openByTitle = (projectId: string, title: string) =>
  byProject(projectId).pipe(
    Effect.map((rows) => Option.fromNullishOr(rows.find((r) => r.title === title && r.column !== "done"))),
    Effect.orDie,
  );

/**
 * When the project's latest Done card titled `title` moved into Done (its last `column` → `done`
 * transition, 0058), or none. Not `updated_at`: any later write (a progress note, a thread, a
 * follow-up link) bumps that, and a build made after the real move would read as older than the
 * fix (`builtBeforeLastFix`, harness card -7 review). A card with no transition falls back to it.
 */
export const lastDoneAtByTitle = (projectId: string, title: string) =>
  Effect.gen(function* () {
    const done = (yield* byProject(projectId)).filter((r) => r.title === title && r.column === "done");
    if (done.length === 0) return Option.none<string>();
    const moved = yield* lastEnteredAt(
      done.map((r) => r.id),
      "done",
    );
    return Option.fromNullishOr(
      done
        .map((r) => moved.get(r.id) ?? r.updatedAt)
        .sort()
        .at(-1),
    );
  }).pipe(Effect.orDie);

/**
 * Sets the cards this card depends on (`dependsOn`; the caller has checked them with
 * `checkDependsOn` under the project lock). An empty list clears it.
 */
/** 2026-12-08: a follow-up card's finding keys (dedupe), replaced whole. */
export const setFollowUpKeys = (id: string, keys: ReadonlyArray<string>) =>
  write((sql) => sql`UPDATE cards SET follow_up_keys = ${keys.length === 0 ? null : JSON.stringify(keys)} WHERE id = ${id}`);

/**
 * 2026-12-08: the weekly batch archives a Backlog follow-up card (the `cancelled` attention, with
 * `message`) and links it to the weekly card that collected it.
 */
export const archiveIntoBatch = (id: string, batchId: string, message: string) =>
  write((sql, now) =>
    sql`UPDATE cards SET attention = 'cancelled', last_error = ${message}, follow_up_of = ${batchId}, updated_at = ${now}
      WHERE id = ${id} AND column_id = 'backlog'`,
  );

/**
 * Follow-ups G: a collected follow-up card the owner restored from Archived becomes an ordinary
 * Backlog card (no kind, no keys, no weekly card): next week's batch never collects it again.
 */
export const clearFollowUp = (id: string) =>
  write(
    (sql, now) =>
      sql`UPDATE cards SET kind = NULL, follow_up_keys = NULL, follow_up_of = NULL, updated_at = ${now} WHERE id = ${id}`,
  );

export const setNonOwnerAuthor = (cardId: string, accountId: string) =>
  write((sql) => sql`UPDATE cards SET non_owner_author = ${accountId} WHERE id = ${cardId}`);

/**
 * 0101: from here on the card's runs are sandboxed whatever its thread says: a remote person or a
 * sandboxed agent wrote text its agent gets. Sticky, like `nonOwnerAuthor`. Written before (or in
 * one transaction with) that text, so no run reads the text without it.
 */
export const keepSandboxed = (cardId: string) =>
  write((sql) => sql`UPDATE cards SET keep_sandboxed = 1 WHERE id = ${cardId}`);

/** Whether the card's runs must be sandboxed: `keepSandboxed`, or a remote non-owner wrote its prompt. */
export const mustSandbox = (cardId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM cards
      WHERE id = ${cardId} AND (keep_sandboxed = 1 OR non_owner_author IS NOT NULL)`;
    return (rows[0]?.n ?? 0) > 0;
  }).pipe(Effect.orDie);

/**
 * Whether any of these cards is confined, so a card made from their text must be too: it must be
 * sandboxed, its own thread is sandboxed, the thread that made it is sandboxed or gone, or the
 * card itself is gone.
 */
export const anyConfined = (cardIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const id of new Set(cardIds)) {
      const rows = yield* sql<{ readonly free: number }>`SELECT
          (c.keep_sandboxed = 0 AND c.non_owner_author IS NULL
            AND (c.thread_id IS NULL OR own.sandbox IS NULL OR own.sandbox = 'off')
            AND (c.created_by_thread_id IS NULL OR COALESCE(maker.sandbox, 'on') = 'off')) AS free
        FROM cards c
        LEFT JOIN threads own ON own.id = c.thread_id
        LEFT JOIN threads maker ON maker.id = c.created_by_thread_id
        WHERE c.id = ${id}`;
      if (rows[0]?.free !== 1) return true;
    }
    return false;
  }).pipe(Effect.orDie);

export const setDependsOn = (cardId: string, ids: ReadonlyArray<string>) =>
  write(
    (sql, now) =>
      sql`UPDATE cards SET depends_on = ${ids.length === 0 ? null : JSON.stringify(ids)}, updated_at = ${now}
        WHERE id = ${cardId}`,
  );

/**
 * The card's runs and image links cascade; its thread and worktree row survive (SET NULL). It
 * also leaves every other card's `depends_on` (a card waiting on it becomes pickable), in the
 * same transaction.
 */
export const remove = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`UPDATE cards SET depends_on = (
            SELECT CASE WHEN COUNT(*) = 0 THEN NULL ELSE json_group_array(d.value) END
            FROM (SELECT value FROM json_each(cards.depends_on) WHERE value <> ${id} ORDER BY key) d)
          WHERE depends_on IS NOT NULL
            AND EXISTS (SELECT 1 FROM json_each(cards.depends_on) WHERE value = ${id})`;
        // Goals: a deleted goal's cards stay, as ordinary cards (no foreign key does it).
        yield* sql`UPDATE cards SET parent_id = NULL WHERE parent_id = ${id}`;
        yield* sql`DELETE FROM cards WHERE id = ${id}`;
      }),
    );
  }).pipe(Effect.orDie);
export { remove as delete };

/** Goals: how many cards belong to the goal (any column, archived ones included; not its follow-up child). */
export const childCount = (goalId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Follow-ups 5.3: the goal's follow-up child (the harness's) never counts toward its cap.
    const rows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM cards WHERE parent_id = ${goalId} AND (kind IS NULL OR kind != 'follow-up')`;
    return Number(rows[0]?.n ?? 0);
  }).pipe(Effect.orDie);

/** The ranks of one column, in order: what a new rank is generated between. */
export const neighbours = (projectId: string, column: BoardColumn) =>
  ranksIn({ projectId, column }).pipe(
    Effect.map((rows) => rows.map((r) => r.rank)),
    Effect.orDie,
  );

/** "Needs you": the projects that have at least one card (one indexed scan). */
export const projectIdsWithCards = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ projectId: string }>`SELECT DISTINCT project_id AS projectId FROM cards`;
    return rows.map((r) => r.projectId);
  }).pipe(Effect.orDie);

export const countByProject = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM cards WHERE project_id = ${projectId}`;
    return Number(rows[0]?.n ?? 0);
  }).pipe(Effect.orDie);

/*
 * Card images. They are ordinary attachments, pending (unbound) until a run sends them;
 * `Attachments.pendingOlderThan` skips every linked one, so they never expire. "Sent" means
 * the attachment is bound to a thread (`attachments.thread_id`), so an image the boot recovery
 * returns to pending is unsent again and is offered again. `card_attachments.sent_run_id` only
 * records which run sent it, as history.
 */

/** The card's images in order, sent or not. */
export const images = (cardId: string) => images_({ cardId, unsentOnly: false }).pipe(Effect.orDie);

/** Images not bound to a thread (never sent, or returned to pending), in order. */
export const unsentImages = (cardId: string) => images_({ cardId, unsentOnly: true }).pipe(Effect.orDie);

/**
 * Appends at the end, in one statement that also checks the attachment is still there and
 * pending (the sweep's guarded delete and this link cannot both win). One attachment belongs to
 * at most one card. Returns whether a link was added: false for a repeat, an image of another
 * card, a sent or swept attachment. A missing card fails the foreign key (a defect).
 */
export const addImage = (cardId: string, attachmentId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql`INSERT OR IGNORE INTO card_attachments (card_id, attachment_id, position)
      SELECT ${cardId}, a.id, COALESCE((SELECT MAX(position) FROM card_attachments WHERE card_id = ${cardId}), -1) + 1
      FROM attachments a WHERE a.id = ${attachmentId} AND a.thread_id IS NULL
      RETURNING attachment_id`;
    return rows.length > 0;
  }).pipe(Effect.orDie);

/**
 * Unlinks an image that has not been sent; the attachment itself goes back to plain pending and
 * the sweep expires it. Returns whether a link was removed (false: sent, not linked or gone).
 */
export const removeImage = (cardId: string, attachmentId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql`DELETE FROM card_attachments WHERE card_id = ${cardId} AND attachment_id = ${attachmentId}
      AND EXISTS (SELECT 1 FROM attachments a WHERE a.id = attachment_id AND a.thread_id IS NULL) RETURNING attachment_id`;
    return rows.length > 0;
  }).pipe(Effect.orDie);

/** Records which run sent these images (history; "sent" itself is the thread binding). */
export const markSent = (ids: ReadonlyArray<string>, runId: string) =>
  Effect.gen(function* () {
    if (ids.length === 0) return;
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe(
      `UPDATE card_attachments SET sent_run_id = ?
       WHERE card_id = (SELECT card_id FROM card_runs WHERE id = ?)
         AND attachment_id IN (${ids.map(() => "?").join(", ")})`,
      [runId, runId, ...ids],
    );
  }).pipe(Effect.orDie);

/** Image counts per card of a project (cards without images are absent). */
export const imageCounts = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ cardId: string; n: number }>`SELECT ca.card_id AS cardId, COUNT(*) AS n
      FROM card_attachments ca JOIN cards c ON c.id = ca.card_id
      WHERE c.project_id = ${projectId} GROUP BY ca.card_id`;
    return new Map(rows.map((r) => [r.cardId, Number(r.n)] as const));
  }).pipe(Effect.orDie);

/**
 * UI v3 P8b "On the board": the project's cards made from these links (`source_url`), link →
 * card id (the newest when several). Archived cards count; a deleted card's row is gone.
 */
export const byLinks = (projectId: string, urls: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (urls.length === 0) return new Map<string, string>();
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly id: string; readonly url: string }>`SELECT id, source_url AS url FROM cards
      WHERE project_id = ${projectId} AND source_url IN ${sql.in([...urls])} ORDER BY created_at`;
    return new Map(rows.map((r) => [r.url, r.id]));
  }).pipe(Effect.orDie);
