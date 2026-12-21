import { Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { BOARD_COLUMNS, BoardColumn, CardRunKind, CardRunState, ReviewReport, TestReport, CardPriority } from "@aftermath/contracts";
import type { FailureClass } from "../kanban/failure-class.js";

/** A run as stored. The snapshots are what the run sent; `fromColumn`/`fromRank` is where Undo returns the card. */
export const CardRunRow = Schema.Struct({
  id: Schema.String,
  cardId: Schema.String,
  seq: Schema.Int,
  kind: CardRunKind,
  state: CardRunState,
  fromColumn: Schema.NullOr(BoardColumn),
  fromRank: Schema.NullOr(Schema.String),
  titleSnapshot: Schema.String,
  descriptionSnapshot: Schema.String,
  contentRev: Schema.Int,
  turnId: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  requestedAt: Schema.String,
  startsAt: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Schema.String),
  endedAt: Schema.NullOr(Schema.String),
  /** 0015: 0 for an owner-started run; an agent-started run is its parent's depth + 1. */
  depth: Schema.Int,
  /**
   * 0023: the run's own thread, set for a review run (a fresh thread, never the card's implement
   * thread in `cards.thread_id`); null for every other kind.
   */
  threadId: Schema.NullOr(Schema.String),
  /**
   * 0030: why a failed run failed (`kanban/failure-class.ts`'s `FailureClass`); null for every
   * other run. Read as a string: a class written by a newer build never fails the row.
   */
  failureClass: Schema.NullOr(Schema.String),
  /** 0030: retries spent in this run's retry chain (carried across the chain); 0 for a fresh run. */
  retryCount: Schema.Int,
  /** 0030: epoch ms before which this queued run must not start; null: no wait. */
  notBefore: Schema.NullOr(Schema.Number),
  /**
   * 0032: consecutive rate-limit requeues this run's chain already made (carried across the
   * chain); 0 for a fresh run or after any other kind of retry.
   */
  rateLimitStreak: Schema.Int,
});
export type CardRunRow = typeof CardRunRow.Type;

/** A live run with the card position that orders the queue. */
export const LiveRunRow = Schema.Struct({
  ...CardRunRow.fields,
  projectId: Schema.String,
  column: BoardColumn,
  rank: Schema.String,
  /** Card fields: the card's priority (the test queue serves higher priority first). */
  priority: Schema.optionalKey(CardPriority),
});
export type LiveRunRow = typeof LiveRunRow.Type;

const COLUMNS = `r.id AS id, r.card_id AS cardId, r.seq AS seq, r.kind AS kind, r.state AS state,
  r.from_column AS fromColumn, r.from_rank AS fromRank, r.title_snapshot AS titleSnapshot,
  r.description_snapshot AS descriptionSnapshot, r.content_rev AS contentRev, r.turn_id AS turnId,
  r.error AS error, r.requested_at AS requestedAt, r.starts_at AS startsAt,
  r.started_at AS startedAt, r.ended_at AS endedAt, r.depth AS depth, r.thread_id AS threadId,
  r.failure_class AS failureClass, r.retry_count AS retryCount, r.not_before AS notBefore,
  r.rate_limit_streak AS rateLimitStreak`;

/** The states `card_runs_live` covers. The literal list must match that index's predicate. */
const LIVE_STATES = "('pending','queued','running')";

const query = (text: string, params: ReadonlyArray<string | number | null> = []) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(text, params));

const byId = SqlSchema.findOneOption({
  Request: Schema.String,
  Result: CardRunRow,
  execute: (id) => query(`SELECT ${COLUMNS} FROM card_runs r WHERE r.id = ?`, [id]),
});
const latestOf = SqlSchema.findOneOption({
  Request: Schema.String,
  Result: CardRunRow,
  execute: (cardId) =>
    query(`SELECT ${COLUMNS} FROM card_runs r WHERE r.card_id = ? ORDER BY r.seq DESC LIMIT 1`, [cardId]),
});
const latestStartedOf = SqlSchema.findOneOption({
  Request: Schema.String,
  Result: CardRunRow,
  execute: (cardId) =>
    query(
      `SELECT ${COLUMNS} FROM card_runs r WHERE r.card_id = ? AND r.started_at IS NOT NULL AND r.kind <> 'review'
       ORDER BY r.seq DESC LIMIT 1`,
      [cardId],
    ),
});
const listOf = SqlSchema.findAll({
  Request: Schema.Struct({ cardId: Schema.String, limit: Schema.Int }),
  Result: CardRunRow,
  execute: ({ cardId, limit }) =>
    query(`SELECT ${COLUMNS} FROM card_runs r WHERE r.card_id = ? ORDER BY r.seq DESC LIMIT ?`, [cardId, limit]),
});
const columnRank =
  "CASE c.column_id " + BOARD_COLUMNS.map((col, i) => `WHEN '${col}' THEN ${i}`).join(" ") + " END";
const liveRows = SqlSchema.findAll({
  Request: Schema.Void,
  Result: LiveRunRow,
  execute: () =>
    query(
      `SELECT ${COLUMNS}, c.project_id AS projectId, c.column_id AS "column", c.rank AS rank,
         COALESCE(c.priority, 'medium') AS priority
       FROM card_runs r JOIN cards c ON c.id = r.card_id
       WHERE r.state IN ${LIVE_STATES}
       ORDER BY c.project_id, ${columnRank}, c.rank COLLATE BINARY, r.id`,
    ),
});

/**
 * Adds the card's next run (`seq` = the highest + 1), without a turn yet. The snapshots copy the title and description, so a run's row
 * is bounded by the description cap (`CARD_DESCRIPTION_MAX_BYTES`, enforced before `Cards.insert`/`update`).
 * `error` is a reason tag, never a path or card text.
 */
export const insert = (r: {
  readonly id: string;
  readonly cardId: string;
  readonly kind: CardRunKind;
  readonly state: CardRunState;
  readonly fromColumn: BoardColumn | null;
  readonly fromRank: string | null;
  readonly titleSnapshot: string;
  readonly descriptionSnapshot: string;
  readonly contentRev: number;
  readonly requestedAt?: string;
  readonly startsAt?: string | null;
  /** Default 0 (an owner-started run). */
  readonly depth?: number;
  /** Default 0 (a fresh chain); a retry carries its chain's count. */
  readonly retryCount?: number;
  /** Default null (no wait). */
  readonly notBefore?: number | null;
  /** 0032: who started it (`TurnCaller`); a restart requeues the run as them. */
  readonly caller?: string | null;
  /** 0032: the remote account that started it; null for this Mac. */
  readonly starterAccountId?: string | null;
  /** 0032: epoch ms when a restart-resume made this run; null for every other run. */
  readonly resumedAt?: number | null;
  /** Default 0; a rate-limit requeue carries its chain's streak. */
  readonly rateLimitStreak?: number;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const requestedAt = r.requestedAt ?? new Date().toISOString();
    yield* sql`INSERT INTO card_runs (id, card_id, seq, kind, state, from_column, from_rank, title_snapshot,
        description_snapshot, content_rev, requested_at, starts_at, depth, retry_count, not_before,
        caller, starter_account_id, resumed_at, rate_limit_streak)
      SELECT ${r.id}, ${r.cardId}, COALESCE(MAX(seq), 0) + 1, ${r.kind}, ${r.state}, ${r.fromColumn}, ${r.fromRank},
        ${r.titleSnapshot}, ${r.descriptionSnapshot}, ${r.contentRev}, ${requestedAt}, ${r.startsAt ?? null}, ${r.depth ?? 0},
        ${r.retryCount ?? 0}, ${r.notBefore ?? null}, ${r.caller ?? null}, ${r.starterAccountId ?? null},
        ${r.resumedAt ?? null}, ${r.rateLimitStreak ?? 0}
      FROM card_runs WHERE card_id = ${r.cardId}`;
    return yield* Effect.fromOption(yield* byId(r.id));
  }).pipe(Effect.orDie);

export const get = (id: string) => byId(id).pipe(Effect.orDie);

/** Fields `setState` may write. `undefined` leaves a field alone; `null` clears it. */
export interface RunFields {
  readonly turnId?: string | null;
  readonly error?: string | null;
  readonly startsAt?: string | null;
  readonly startedAt?: string | null;
  readonly endedAt?: string | null;
  /** What the run actually sent: written when the run starts, not when it was requested. */
  readonly titleSnapshot?: string;
  readonly descriptionSnapshot?: string;
  readonly contentRev?: number;
  /** A review run's own thread (`thread_id`), written when the run starts. */
  readonly threadId?: string | null;
  /** 0030: written with every `failed` (C1 §1). */
  readonly failureClass?: FailureClass | null;
  readonly retryCount?: number;
  readonly notBefore?: number | null;
}
const FIELD_COLUMNS: ReadonlyArray<readonly [keyof RunFields, string]> = [
  ["turnId", "turn_id"],
  ["error", "error"],
  ["startsAt", "starts_at"],
  ["startedAt", "started_at"],
  ["endedAt", "ended_at"],
  ["titleSnapshot", "title_snapshot"],
  ["descriptionSnapshot", "description_snapshot"],
  ["contentRev", "content_rev"],
  ["threadId", "thread_id"],
  ["failureClass", "failure_class"],
  ["retryCount", "retry_count"],
  ["notBefore", "not_before"],
];

/**
 * Compare-and-set: moves a run from `from` (one state or several) to `to` and writes the given
 * fields in one statement, only while the run is still in a `from` state. Returns whether it
 * changed: false means the run is gone or another actor moved it first (a lost race: a double
 * claim, or a late `completed` after `stopped`). Every state transition goes through here.
 */
export const setState = (
  id: string,
  from: CardRunState | ReadonlyArray<CardRunState>,
  to: CardRunState,
  fields: RunFields = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const froms = typeof from === "string" ? [from] : from;
    if (froms.length === 0) return false;
    const sets = ["state = ?"];
    const params: Array<string | number | null> = [to];
    for (const [key, column] of FIELD_COLUMNS) {
      const value = fields[key];
      if (value === undefined) continue;
      sets.push(`${column} = ?`);
      params.push(value);
    }
    const rows = yield* sql.unsafe(
      `UPDATE card_runs SET ${sets.join(", ")} WHERE id = ? AND state IN (${froms.map(() => "?").join(", ")}) RETURNING id`,
      [...params, id, ...froms],
    );
    return rows.length > 0;
  }).pipe(Effect.orDie);

/** The card's newest run. */
export const latest = (cardId: string) => latestOf(cardId).pipe(Effect.orDie);

/**
 * The card's newest run that actually started (has `started_at`), review runs aside: a review ran
 * on its own thread and never told the implement thread anything.
 */
export const latestStarted = (cardId: string) => latestStartedOf(cardId).pipe(Effect.orDie);

const previousStartedOf = SqlSchema.findOneOption({
  Request: Schema.Struct({ cardId: Schema.String, runId: Schema.String }),
  Result: CardRunRow,
  execute: ({ cardId, runId }) =>
    query(
      `SELECT ${COLUMNS} FROM card_runs r WHERE r.card_id = ? AND r.id <> ? AND r.started_at IS NOT NULL
         AND r.state NOT IN ${LIVE_STATES}
       ORDER BY r.seq DESC LIMIT 1`,
      [cardId, runId],
    ),
});

/**
 * C1 unattended §7: the card's newest run, any kind, that started and ended, other than `runId`
 * (the run about to start): the run whose failure the next prompt reports.
 */
export const previousStarted = (cardId: string, runId: string) =>
  previousStartedOf({ cardId, runId }).pipe(Effect.orDie);

/**
 * Cloud 4b (attribution): who started each of `runIds` over a remote link
 * (`card_runs.starter_account_id`), named as this host stores the account (`remote_accounts.name`),
 * by run id. A run of this Mac's own window (or of an account this host no longer knows) is left out.
 */
export const startersOf = (runIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (runIds.length === 0) return new Map<string, { readonly accountId: string; readonly name: string }>();
    const rows = (yield* query(
      `SELECT r.id AS id, a.id AS accountId, a.name AS name FROM card_runs r
         JOIN remote_accounts a ON a.id = r.starter_account_id
       WHERE r.id IN (${runIds.map(() => "?").join(", ")})`,
      [...runIds],
    )) as ReadonlyArray<{ id: string; accountId: string; name: string }>;
    return new Map(rows.map((r) => [r.id, { accountId: r.accountId, name: r.name }]));
  }).pipe(Effect.orDie);

/** Newest first. */
export const listForCard = (cardId: string, limit: number) => listOf({ cardId, limit }).pipe(Effect.orDie);

/**
 * Every pending, queued or running run: by project, then column order, then rank, then run id
 * (deterministic). Ranks compare only within a project, so the engine takes the queue order of
 * one project from this and never compares positions across projects.
 */
export const live = () => liveRows(undefined).pipe(Effect.orDie);

/**
 * Boot only: no run survives a restart. Turns every live run into `interrupted`
 * (`error = "app-restart"`) and flags its card, in one transaction. A run the owner had already
 * pressed Stop on (`stop_requested_at` set, the app died before its turn's end was recorded) ends
 * as that stop (`error = "user"`), so it is never resumed. Returns the runs (the engine may requeue
 * the `app-restart` ones once it is built, C1 §5), each with whether it was still `pending` (in its
 * undo window).
 */
export const interruptAllLive = (at: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const before = yield* sql.unsafe<{ readonly id: string; readonly state: string }>(
          `SELECT id, state FROM card_runs WHERE state IN ${LIVE_STATES} ORDER BY rowid`,
        );
        yield* sql.unsafe(
          `UPDATE cards SET attention = 'interrupted', updated_at = ?
           WHERE id IN (SELECT card_id FROM card_runs WHERE state IN ${LIVE_STATES})`,
          [at],
        );
        yield* sql.unsafe(
          `UPDATE card_runs SET state = 'interrupted', ended_at = ?,
             error = CASE WHEN stop_requested_at IS NULL THEN 'app-restart' ELSE 'user' END
           WHERE state IN ${LIVE_STATES}`,
          [at],
        );
        return before.map((row): InterruptedAtBoot => ({ id: row.id, pending: row.state === "pending" }));
      }),
    );
  }).pipe(Effect.orDie);

/** A run boot interrupted: `pending` when it was still in its undo window (C1 §5 follow-up). */
export interface InterruptedAtBoot {
  readonly id: string;
  readonly pending: boolean;
}

/**
 * The owner pressed Stop on this running run: recorded before its turn is interrupted, so a crash
 * before the turn's end is recorded never resumes it (`interruptAllLive`). Returns whether the run
 * was still running.
 */
export const markStopRequested = (id: string, atMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe(
      `UPDATE card_runs SET stop_requested_at = ? WHERE id = ? AND state = 'running' RETURNING id`,
      [atMs, id],
    );
    return rows.length > 0;
  }).pipe(Effect.orDie);

/** Takes back `markStopRequested` when the interrupt stopped nothing (the run keeps running). */
export const clearStopRequested = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe(`UPDATE card_runs SET stop_requested_at = NULL WHERE id = ? AND state = 'running'`, [id]);
  }).pipe(Effect.orDie);

/** A run a restart interrupted, as the engine's restart-resume reads it (C1 §5). */
export const RestartedRun = Schema.Struct({
  id: Schema.String,
  cardId: Schema.String,
  kind: CardRunKind,
  state: CardRunState,
  error: Schema.NullOr(Schema.String),
  depth: Schema.Int,
  retryCount: Schema.Int,
  /** 0033: the chain's consecutive rate-limit requeues; a restart-resume keeps it (the 12 cap). */
  rateLimitStreak: Schema.Int,
  /** 0030: a retry's or rate-limit pause's wait (epoch ms); a restart-resume keeps one still ahead. */
  notBefore: Schema.NullOr(Schema.Number),
  /** 0032: null for a run from before 0032 (never resumed). Read as a string: checked by the engine. */
  caller: Schema.NullOr(Schema.String),
  starterAccountId: Schema.NullOr(Schema.String),
  resumedAt: Schema.NullOr(Schema.Number),
  /** Where Undo returns the card: a run resumed in its undo window gets it back. */
  fromColumn: Schema.NullOr(BoardColumn),
  fromRank: Schema.NullOr(Schema.String),
});
export type RestartedRun = typeof RestartedRun.Type;

const restartedById = SqlSchema.findOneOption({
  Request: Schema.String,
  Result: RestartedRun,
  execute: (id) =>
    query(
      `SELECT id, card_id AS cardId, kind, state, error, depth, retry_count AS retryCount, not_before AS notBefore, caller,
         rate_limit_streak AS rateLimitStreak, starter_account_id AS starterAccountId, resumed_at AS resumedAt,
         from_column AS fromColumn, from_rank AS fromRank
       FROM card_runs WHERE id = ?`,
      [id],
    ),
});

/** One run's restart-resume fields (C1 §5). */
export const restarted = (id: string) => restartedById(id).pipe(Effect.orDie);

/**
 * The typed failure reason (phase 9) of the card's latest run, read from that run's own
 * `turn-failed` in its thread; null when the latest run did not fail with a reason (or has no
 * turn). Two indexed lookups: the card's newest run (`UNIQUE(card_id, seq)`), then its turn's
 * terminal (`messages_type_thread_turn`).
 */
export const latestFailureReason = (cardId: string, threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly reason: unknown }>`
      SELECT json_extract(m.body, '$.reason') AS reason
      FROM messages m
      WHERE m.type = 'turn-failed' AND m.thread_id = ${threadId}
        AND m.turn_id = (SELECT r.turn_id FROM card_runs r WHERE r.card_id = ${cardId} ORDER BY r.seq DESC LIMIT 1)
      LIMIT 1`;
    const reason = rows[0]?.reason;
    return typeof reason === "string" ? reason : null;
  }).pipe(Effect.orDie);

/** Batched failure-reason lookup for multiple failed `(cardId, threadId)` pairs in one query using `messages_type_thread_turn`. */
export const latestFailureReasons = (pairs: ReadonlyArray<{ readonly cardId: string; readonly threadId: string }>) =>
  Effect.gen(function* () {
    const out = new Map<string, string>();
    if (pairs.length === 0) return out;
    const sql = yield* SqlClient.SqlClient;
    const pairsJson = JSON.stringify(pairs);
    const rows = yield* sql<{ readonly cardId: string; readonly reason: unknown }>`
      WITH targets AS (
        SELECT json_extract(j.value, '$.cardId') AS card_id,
               json_extract(j.value, '$.threadId') AS thread_id
        FROM json_each(${pairsJson}) j
      ),
      newest AS (
        SELECT t.card_id, t.thread_id,
          (SELECT r.turn_id FROM card_runs r WHERE r.card_id = t.card_id ORDER BY r.seq DESC LIMIT 1) AS turn_id
        FROM targets t
      )
      SELECT n.card_id AS cardId, json_extract(m.body, '$.reason') AS reason
      FROM newest n
      JOIN messages m ON m.type = 'turn-failed' AND m.thread_id = n.thread_id AND m.turn_id = n.turn_id
      WHERE n.turn_id IS NOT NULL`;
    for (const row of rows) {
      if (typeof row.reason === "string" && !out.has(row.cardId)) out.set(row.cardId, row.reason);
    }
    return out;
  }).pipe(Effect.orDie);

const decodeReport = Schema.decodeUnknownOption(Schema.fromJsonString(TestReport));

/**
 * The card's test runs past its newest `keep` that kept a report (newest first by `seq`): their
 * kept report folders are the ones to delete (K-R10).
 */
export const testRunIdsPastNewest = (cardId: string, keep: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly id: string }>`
      SELECT id FROM card_runs WHERE card_id = ${cardId} AND kind = 'test' AND test_report IS NOT NULL
      ORDER BY seq DESC LIMIT -1 OFFSET ${keep}`;
    return rows.map((r) => r.id);
  }).pipe(Effect.orDie);

/**
 * Every thread a review run was bound to (live or ended): its own review thread. A review row
 * still naming its card's thread (cancelled before its thread was made) is not one.
 */
export const reviewThreadIds = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly threadId: string }>`
      SELECT DISTINCT r.thread_id AS threadId FROM card_runs r JOIN cards c ON c.id = r.card_id
      WHERE r.kind = 'review' AND r.thread_id IS NOT NULL AND (c.thread_id IS NULL OR r.thread_id <> c.thread_id)`;
    return rows.map((r) => r.threadId);
  }).pipe(Effect.orDie);

/** The ids of the card's test runs (their kept reports live under the data dir). */
export const testRunIds = (cardId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly id: string }>`SELECT id FROM card_runs WHERE card_id = ${cardId} AND kind = 'test'`;
    return rows.map((r) => r.id);
  }).pipe(Effect.orDie);

/** Stores a test run's report (written with the run's end, in the same transaction). */
export const setTestReport = (id: string, report: TestReport) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE card_runs SET test_report = ${JSON.stringify(report)} WHERE id = ${id}`;
  }).pipe(Effect.asVoid, Effect.orDie);

/**
 * The Merge and Done cards of a project whose newest test run passed: their passed count and duration (the
 * board's "Tests passed" note). One query per board read. Only the two numbers are read from the
 * report (`json_extract`): a report also lists every test (`results`), which the board never needs.
 * A row whose numbers are not non-negative integers is skipped.
 */
export const passedTestSummaries = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly cardId: string; readonly passed: unknown; readonly durationMs: unknown }>`
      SELECT r.card_id AS cardId,
        json_extract(r.test_report, '$.passed') AS passed,
        json_extract(r.test_report, '$.durationMs') AS durationMs
      FROM card_runs r JOIN cards c ON c.id = r.card_id
      WHERE c.project_id = ${projectId} AND c.column_id IN ('merge','done') AND r.kind = 'test' AND r.state = 'completed'
        AND r.test_report IS NOT NULL AND json_valid(r.test_report)
        AND r.seq = (SELECT MAX(r2.seq) FROM card_runs r2 WHERE r2.card_id = r.card_id AND r2.kind = 'test')`;
    const count = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
    const out = new Map<string, { readonly passed: number; readonly durationMs: number }>();
    for (const row of rows) {
      const passed = count(row.passed);
      const durationMs = count(row.durationMs);
      if (passed !== null && durationMs !== null) out.set(row.cardId, { passed, durationMs });
    }
    return out;
  }).pipe(Effect.orDie);

/** Single-card latest passed test summary (avoids scanning every Merge/Done card in the project for `cardView` / `detail`). */
export const passedTestSummaryForCard = (cardId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly state: string; readonly passed: unknown; readonly durationMs: unknown }>`
      SELECT r.state,
        CASE WHEN r.test_report IS NOT NULL AND json_valid(r.test_report) THEN json_extract(r.test_report, '$.passed') END AS passed,
        CASE WHEN r.test_report IS NOT NULL AND json_valid(r.test_report) THEN json_extract(r.test_report, '$.durationMs') END AS durationMs
      FROM card_runs r
      WHERE r.card_id = ${cardId} AND r.kind = 'test'
      ORDER BY r.seq DESC LIMIT 1`;
    const row = rows[0];
    const out = new Map<string, { readonly passed: number; readonly durationMs: number }>();
    if (
      row !== undefined &&
      row.state === "completed" &&
      typeof row.passed === "number" &&
      Number.isInteger(row.passed) &&
      row.passed >= 0 &&
      typeof row.durationMs === "number" &&
      Number.isInteger(row.durationMs) &&
      row.durationMs >= 0
    ) {
      out.set(cardId, { passed: row.passed, durationMs: row.durationMs });
    }
    return out;
  }).pipe(Effect.orDie);

/**
 * The reports of the project's newest whole-suite test runs (newest first, at most `limit`), for
 * the whole-suite time limit's history (`suiteRunSampleOf` picks the measured ones). A row that does
 * not decode is skipped.
 */
export const wholeSuiteReports = (projectId: string, limit: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly report: string }>`
      SELECT r.test_report AS report FROM card_runs r JOIN cards c ON c.id = r.card_id
      WHERE c.project_id = ${projectId} AND r.kind = 'test' AND r.test_report IS NOT NULL
        AND json_extract(r.test_report, '$.slot') = 'whole-suite'
        AND json_extract(r.test_report, '$.runMs') IS NOT NULL
      ORDER BY r.ended_at DESC LIMIT ${limit}`;
    const out: TestReport[] = [];
    for (const row of rows) {
      const report = decodeReport(row.report);
      if (Option.isSome(report)) out.push(report.value);
    }
    return out;
  }).pipe(Effect.orDie);

/** A failure's message without the baseline's prefix (`Also fails on main at …. `), first line only. */
const bareMessage = (message: string): string =>
  (message.replace(/^(?:Also fails|Passes) on main at [0-9a-f]+\. /, "").split("\n")[0] ?? "").trim();

/**
 * Harness 2026-12-14: the other cards of the project whose test run that ended since `sinceIso`
 * listed `name` failing (or pre-existing on main) with the same message, newest first, each once.
 */
export const cardsWithSameFailure = (p: {
  readonly projectId: string;
  readonly exceptCardId: string;
  readonly name: string;
  readonly message: string;
  readonly sinceIso: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly cardId: string; readonly title: string; readonly report: string }>`
      SELECT r.card_id AS cardId, c.title AS title, r.test_report AS report FROM card_runs r JOIN cards c ON c.id = r.card_id
      WHERE c.project_id = ${p.projectId} AND r.card_id <> ${p.exceptCardId} AND r.kind = 'test'
        AND r.test_report IS NOT NULL AND r.ended_at >= ${p.sinceIso}
      ORDER BY r.ended_at DESC LIMIT 200`;
    const want = bareMessage(p.message);
    const out: Array<{ readonly cardId: string; readonly title: string }> = [];
    for (const row of rows) {
      if (out.some((c) => c.cardId === row.cardId)) continue;
      const report = decodeReport(row.report);
      if (Option.isNone(report)) continue;
      const listed = [...report.value.failures, ...(report.value.preExisting ?? [])];
      if (listed.some((f) => f.name === p.name && bareMessage(f.message) === want)) out.push({ cardId: row.cardId, title: row.title });
    }
    return out as ReadonlyArray<{ readonly cardId: string; readonly title: string }>;
  }).pipe(Effect.orDie);

/**
 * The report of the card's newest test run that has one (a passed or failed suite), or none. A
 * row that does not decode (written by a newer build) reads as none.
 */
export const latestTestReport = (cardId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly report: string }>`
      SELECT test_report AS report FROM card_runs
      WHERE card_id = ${cardId} AND kind = 'test' AND test_report IS NOT NULL
      ORDER BY seq DESC LIMIT 1`;
    const raw = rows[0]?.report;
    return raw === undefined ? Option.none<TestReport>() : decodeReport(raw);
  }).pipe(Effect.orDie);

const byTurnOf = SqlSchema.findOneOption({
  Request: Schema.String,
  Result: CardRunRow,
  execute: (turnId) => query(`SELECT ${COLUMNS} FROM card_runs r WHERE r.turn_id = ? LIMIT 1`, [turnId]),
});

/** The run whose turn this is (a card run's, or a tracked owner reply's); none for any other turn. */
export const byTurn = (turnId: string) => byTurnOf(turnId).pipe(Effect.orDie);

const decodeReview = Schema.decodeUnknownOption(Schema.fromJsonString(ReviewReport));

/** Stores a review run's verdict (`board_submit_review`) as JSON on its row. */
export const setReviewReport = (id: string, report: ReviewReport) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE card_runs SET review_report = ${JSON.stringify(report)} WHERE id = ${id}`;
  }).pipe(Effect.asVoid, Effect.orDie);

const latestReviewOf = SqlSchema.findOneOption({
  Request: Schema.String,
  Result: Schema.Struct({ ...CardRunRow.fields, reviewReport: Schema.NullOr(Schema.String) }),
  execute: (cardId) =>
    query(
      `SELECT ${COLUMNS}, r.review_report AS reviewReport FROM card_runs r
       WHERE r.card_id = ? AND r.kind = 'review' ORDER BY r.seq DESC LIMIT 1`,
      [cardId],
    ),
});

/** One path an approval covered (the shape of `git/worktree.ts`' `ChangedFile`). */
const SavedApprovalFile = Schema.Struct({
  path: Schema.String,
  /** sha256 of the file as approved; null: deleted. */
  sha256: Schema.NullOr(Schema.String),
  untracked: Schema.Boolean,
});

/**
 * C0 §4: what an approve verdict approved, saved on its review run (0026 `approval`): the
 * worktree fingerprint (`worktreeFingerprint`) and the changed files since the card's base
 * (`changedFiles`), taken outside the project lock at the review turn's end.
 */
export const SavedApproval = Schema.Struct({
  head: Schema.String,
  treeSha256: Schema.String,
  files: Schema.Array(SavedApprovalFile),
});
export type SavedApproval = typeof SavedApproval.Type;

const decodeApproval = Schema.decodeUnknownOption(Schema.fromJsonString(SavedApproval));

/** Saves (or, with null, clears) a review run's approval; written with the run's end. */
export const setApproval = (runId: string, approval: SavedApproval | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const json = approval === null ? null : JSON.stringify(approval);
    yield* sql`UPDATE card_runs SET approval = ${json} WHERE id = ${runId}`;
  }).pipe(Effect.asVoid, Effect.orDie);

/**
 * The card's current approval: the one saved on its newest review run. Null when the card never
 * had a review, or its newest review did not approve (a later review supersedes an earlier
 * approve), or the row does not decode (written by a newer build): fail closed.
 */
export const approvalFor = (cardId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly approval: string | null }>`
      SELECT approval FROM card_runs WHERE card_id = ${cardId} AND kind = 'review' ORDER BY seq DESC LIMIT 1`;
    const raw = rows[0]?.approval ?? null;
    return raw === null ? null : Option.getOrNull(decodeApproval(raw));
  }).pipe(Effect.orDie);

/**
 * C0 §4 (Done means committed): re-saves the card's current approval (the one on its newest review
 * run, `approvalFor`) as `next`, only while that approval is still `expected` (same head and tree
 * hash): a review that landed meanwhile is never overwritten. True when it was written.
 */
export const replaceApproval = (cardId: string, expected: Pick<SavedApproval, "head" | "treeSha256">, next: SavedApproval) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly id: string; readonly approval: string | null }>`
      SELECT id, approval FROM card_runs WHERE card_id = ${cardId} AND kind = 'review' ORDER BY seq DESC LIMIT 1`;
    const row = rows[0];
    if (row === undefined || row.approval === null) return false;
    const current = Option.getOrNull(decodeApproval(row.approval));
    if (current === null || current.head !== expected.head || current.treeSha256 !== expected.treeSha256) return false;
    yield* sql`UPDATE card_runs SET approval = ${JSON.stringify(next)} WHERE id = ${row.id} AND approval = ${row.approval}`;
    return true;
  }).pipe(Effect.orDie);

/** The worktree a review's verdict was given on (0044 `reviewed_fingerprint`). */
export const ReviewedFingerprint = Schema.Struct({ head: Schema.String, treeSha256: Schema.String });
export type ReviewedFingerprint = typeof ReviewedFingerprint.Type;
const decodeFingerprint = Schema.decodeUnknownOption(Schema.fromJsonString(ReviewedFingerprint));

/** Saves the worktree a review run's verdict was given on; written with the run's end. */
export const setReviewedFingerprint = (runId: string, fingerprint: ReviewedFingerprint | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const json = fingerprint === null ? null : JSON.stringify({ head: fingerprint.head, treeSha256: fingerprint.treeSha256 });
    yield* sql`UPDATE card_runs SET reviewed_fingerprint = ${json} WHERE id = ${runId}`;
  }).pipe(Effect.asVoid, Effect.orDie);

/** The card's last verdict (`lastVerdict`): the review run that gave it, its report and worktree. */
export interface LastVerdict {
  readonly runId: string;
  /** The review's own thread (null: none recorded). */
  readonly threadId: string | null;
  readonly report: ReviewReport;
  /** Null: not recorded (a row from before 0044). */
  readonly fingerprint: ReviewedFingerprint | null;
}

/**
 * Review convergence: the card's newest review that ended with a verdict (`completed`, its report
 * decodes), other than `exceptRunId` (the review now starting), or null. A review that failed, was
 * stopped or cancelled gives none, so it never hides the verdict before it. Its `changes` findings
 * are what the next fix run must address and the next review checks first.
 */
export const lastVerdict = (cardId: string, exceptRunId: string | null = null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly id: string; readonly threadId: string | null; readonly report: string; readonly fingerprint: string | null }>`
      SELECT id, thread_id AS threadId, review_report AS report, reviewed_fingerprint AS fingerprint FROM card_runs
      WHERE card_id = ${cardId} AND kind = 'review' AND state = 'completed' AND review_report IS NOT NULL
        AND id <> ${exceptRunId ?? ""}
      ORDER BY seq DESC LIMIT 1`;
    const row = rows[0];
    if (row === undefined) return null;
    const report = decodeReview(row.report);
    if (Option.isNone(report)) return null;
    return {
      runId: row.id,
      threadId: row.threadId,
      report: report.value,
      fingerprint: row.fingerprint === null ? null : Option.getOrNull(decodeFingerprint(row.fingerprint)),
    } satisfies LastVerdict;
  }).pipe(Effect.orDie);

/**
 * The card's verdicts (as `lastVerdict` reads one), newest first, other than `exceptRunId`, at
 * most `limit`. The drawer walks them to find the verdict a re-review anchored on.
 */
export const verdicts = (cardId: string, exceptRunId: string, limit: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly id: string; readonly threadId: string | null; readonly report: string; readonly fingerprint: string | null }>`
      SELECT id, thread_id AS threadId, review_report AS report, reviewed_fingerprint AS fingerprint FROM card_runs
      WHERE card_id = ${cardId} AND kind = 'review' AND state = 'completed' AND review_report IS NOT NULL
        AND id <> ${exceptRunId}
      ORDER BY seq DESC LIMIT ${limit}`;
    const out: LastVerdict[] = [];
    for (const row of rows) {
      const report = decodeReview(row.report);
      if (Option.isNone(report)) continue;
      out.push({
        runId: row.id,
        threadId: row.threadId,
        report: report.value,
        fingerprint: row.fingerprint === null ? null : Option.getOrNull(decodeFingerprint(row.fingerprint)),
      });
    }
    return out;
  }).pipe(Effect.orDie);

/**
 * The card's newest review run and its report, or none when the card never had a review. The
 * report is none while the review has not submitted one, or when it does not decode (written by a
 * newer build).
 */
export const latestReview = (cardId: string) =>
  latestReviewOf(cardId).pipe(
    Effect.map(
      Option.map(({ reviewReport, ...run }) => ({
        run: run satisfies CardRunRow,
        report: reviewReport === null ? Option.none<ReviewReport>() : decodeReview(reviewReport),
      })),
    ),
    Effect.orDie,
  );

/**
 * P7f: the project's runs that ended at or after `since` (ISO), oldest first, at most `limit`, with
 * a review's verdict (`review_report`'s) and a test run's failed count (`test_report`'s), null for
 * every other run: what the board's rules read.
 */
export const endedRunsSince = (projectId: string, since: string, limit: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{
      readonly id: string;
      readonly cardId: string;
      readonly kind: string;
      readonly state: string;
      readonly endedAt: string;
      readonly verdict: string | null;
      readonly testsFailed: number | null;
    }>`
      SELECT r.id AS id, r.card_id AS cardId, r.kind AS kind, r.state AS state, r.ended_at AS endedAt,
        CASE WHEN r.kind = 'review' AND json_valid(r.review_report) THEN json_extract(r.review_report, '$.verdict') END AS verdict,
        CASE WHEN r.kind = 'test' AND json_valid(r.test_report) THEN json_extract(r.test_report, '$.failed') END AS testsFailed
      FROM card_runs r JOIN cards c ON c.id = r.card_id
      WHERE c.project_id = ${projectId} AND r.ended_at IS NOT NULL AND r.ended_at >= ${since}
      ORDER BY r.ended_at, r.id LIMIT ${limit}`;
  }).pipe(Effect.orDie);
