import { BoardColumn, type BoardMetrics, CardMetrics, CardPriority, CardType, RiskLevel } from "@aftermath/contracts";
import { Cause, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
  aggregateMetrics,
  byNewest,
  deriveCardMetrics,
  inWindow,
  type MetricsInput,
  type MetricsPrecheck,
  type MetricsRun,
  type MetricsTransition,
} from "../kanban/metrics.js";
import { outcomeMetrics } from "../kanban/outcomes.js";
import { cardRiskOfRow } from "../kanban/risk-policy.js";
import * as Outcomes from "./outcomes.js";
import { STEWARD_STALL_LIKE } from "../kanban/pipeline.js";
import { PROBLEMS_LISTED_MAX } from "../kanban/problem-reports.js";
import * as ProblemReports from "./problem-reports.js";

/*
 * Metrics 1 (roadmap C4). Two tables:
 *
 * - `card_transitions`: a card's history, one row per column it entered, attention it took or
 *   lost, merge state it took or lost, and an `owner` marker when the owner's move, Resume or
 *   reply gave it a fresh set of rounds (`auto_rounds` reset from above 0). SQLite triggers on
 *   `cards` write it, so every path that moves a card or flags it (engine, board service, merge
 *   queue, boot recovery) is recorded without one more statement of its own. It goes with its card.
 *   A later migration that rebuilds `cards` must save and restore it and re-create the triggers
 *   (as `card_activity` is saved, see 0028).
 * - `card_metrics`: append-only, one row per finished card (`card_id`, `finished_at`: the move into
 *   Done it describes), the card's `CardMetrics` as JSON, written when the metrics are read. A
 *   card that leaves Done and finishes again gets another row. Deleting a card appends its final
 *   row, keyed on the delete time (`<ISO>~deleted`; finished or not: a card reverted and parked in Backlog keeps
 *   its revert), and a deleted card is read from its newest row. Goes with its project.
 *
 * Existing cards are seeded with their current column, attention and merge state at
 * `updated_at` (`seeded` = 1): what happened before 0058 is not known.
 */

const NOW = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;
const log = (field: string, value: string, at = NOW) =>
  `INSERT INTO card_transitions (card_id, at, field, value) VALUES (NEW.id, ${at}, '${field}', ${value})`;

export const CARD_METRICS_DDL: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS card_transitions (
    card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    at TEXT NOT NULL,
    field TEXT NOT NULL CHECK (field IN ('column', 'attention', 'merge', 'owner')),
    value TEXT,
    seeded INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS card_transitions_card ON card_transitions (card_id, at)`,
  `CREATE TABLE IF NOT EXISTS card_metrics (
    card_id TEXT NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    finished_at TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    metrics TEXT NOT NULL,
    PRIMARY KEY (card_id, finished_at)
  )`,
  `CREATE INDEX IF NOT EXISTS card_metrics_project ON card_metrics (project_id, finished_at)`,
  `INSERT INTO card_transitions (card_id, at, field, value, seeded)
    SELECT id, updated_at, 'column', column_id, 1 FROM cards
    WHERE NOT EXISTS (SELECT 1 FROM card_transitions t WHERE t.card_id = cards.id)`,
  `INSERT INTO card_transitions (card_id, at, field, value, seeded)
    SELECT id, updated_at, 'attention', attention, 1 FROM cards
    WHERE attention IS NOT NULL AND NOT EXISTS (SELECT 1 FROM card_transitions t WHERE t.card_id = cards.id AND t.field = 'attention')`,
  `INSERT INTO card_transitions (card_id, at, field, value, seeded)
    SELECT id, updated_at, 'merge', merge_state, 1 FROM cards
    WHERE merge_state IS NOT NULL AND NOT EXISTS (SELECT 1 FROM card_transitions t WHERE t.card_id = cards.id AND t.field = 'merge')`,
  `DROP TRIGGER IF EXISTS cards_transitions_ai`,
  `CREATE TRIGGER cards_transitions_ai AFTER INSERT ON cards BEGIN
    ${log("column", "NEW.column_id", "NEW.created_at")};
    INSERT INTO card_transitions (card_id, at, field, value)
      SELECT NEW.id, NEW.created_at, 'attention', NEW.attention WHERE NEW.attention IS NOT NULL;
    INSERT INTO card_transitions (card_id, at, field, value)
      SELECT NEW.id, NEW.created_at, 'merge', NEW.merge_state WHERE NEW.merge_state IS NOT NULL;
  END`,
  `DROP TRIGGER IF EXISTS cards_transitions_column`,
  `CREATE TRIGGER cards_transitions_column AFTER UPDATE OF column_id ON cards
    WHEN NEW.column_id IS NOT OLD.column_id BEGIN ${log("column", "NEW.column_id")}; END`,
  `DROP TRIGGER IF EXISTS cards_transitions_attention`,
  `CREATE TRIGGER cards_transitions_attention AFTER UPDATE OF attention ON cards
    WHEN NEW.attention IS NOT OLD.attention BEGIN ${log("attention", "NEW.attention")}; END`,
  `DROP TRIGGER IF EXISTS cards_transitions_merge`,
  `CREATE TRIGGER cards_transitions_merge AFTER UPDATE OF merge_state ON cards
    WHEN NEW.merge_state IS NOT OLD.merge_state BEGIN ${log("merge", "NEW.merge_state")}; END`,
  `DROP TRIGGER IF EXISTS cards_transitions_owner`,
  `CREATE TRIGGER cards_transitions_owner AFTER UPDATE OF auto_rounds ON cards
    WHEN NEW.auto_rounds = 0 AND OLD.auto_rounds > 0 BEGIN ${log("owner", "NULL")}; END`,
];

/**
 * 2026-12-11 (board steward): the merge transition value of a card held while main is red. No
 * `merge_state` takes it (the card is `waiting`): it is written by `recordStewardStall` after the
 * state's own row, and the next merge state the trigger logs (`merging`, `queued`) clears it.
 */
export const MAIN_RED_STALL = "main-red";

/** A stall the steward's own state names (a red-main hold), logged as one more transition. */
export const recordStewardStall = (cardId: string, field: "merge", value: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.unsafe(`INSERT INTO card_transitions (card_id, at, field, value) VALUES (?, ${NOW}, ?, ?)`, [cardId, field, value]),
  ).pipe(Effect.asVoid, Effect.orDie);

/** Migration `0058_card_metrics`. Idempotent. */
export const cardMetricsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of CARD_METRICS_DDL) yield* sql.unsafe(statement);
});

type Row = Readonly<Record<string, unknown>>;
const query = (text: string, params: ReadonlyArray<string | number | null>) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<Row>(text, params));
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number => (typeof v === "number" ? v : v === null || v === undefined ? 0 : Number(v));
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const isColumn = Schema.is(BoardColumn);
const isRiskLevel = Schema.is(RiskLevel);
const isPriority = Schema.is(CardPriority);
const isCardType = Schema.is(CardType);
/** Risk policy: the card's level from its row (null: never read nor raised). */
const riskLevelOfRow = (risk: string | null, raised: string | null): RiskLevel | null =>
  cardRiskOfRow({ risk, riskRaised: raised !== null && isRiskLevel(raised) ? raised : null })?.level ?? null;

/** Which cards to read: one project's, or one card. Goals never run, so they have no metrics. */
type Scope = { readonly projectId: string } | { readonly cardId: string };
const where = (scope: Scope): readonly [string, string] =>
  "projectId" in scope
    ? ["c.project_id = ? AND c.kind IS NOT 'goal'", scope.projectId]
    : ["c.id = ? AND c.kind IS NOT 'goal'", scope.cardId];

/** A JSON column's field, NULL when the column is not valid JSON. */
const field = (column: string, path: string) =>
  `CASE WHEN json_valid(${column}) THEN json_extract(${column}, '${path}') END`;

/** Each card's rows, as `MetricsInput`. */
const loadInputs = (scope: Scope) =>
  Effect.gen(function* () {
    const [cond, param] = where(scope);
    const cards = yield* query(
      `SELECT c.id, c.title, c.column_id AS col, c.created_at AS createdAt, c.merge_state AS mergeState,
         c.risk AS risk, c.risk_raised AS riskRaised,
         COALESCE(c.priority, 'medium') AS priority, c.card_type AS cardType
       FROM cards c WHERE ${cond}`,
      [param],
    );
    // A run's usage: pre-aggregated once per (thread_id, turn_id) instead of 5 correlated subqueries per run.
    const runs = yield* query(
      `WITH run_keys AS (
         SELECT DISTINCT COALESCE(r.thread_id, c.thread_id) AS thread_id, r.turn_id
         FROM card_runs r JOIN cards c ON c.id = r.card_id
         WHERE ${cond} AND r.turn_id IS NOT NULL
       ),
       run_usage AS (
         SELECT u.thread_id, u.turn_id,
           COUNT(DISTINCT u.turn_id) AS turns,
           COALESCE(SUM(u.input_tokens), 0) AS inputTokens,
           COALESCE(SUM(u.output_tokens), 0) AS outputTokens,
           SUM(u.cost_usd) AS costUsd,
           COUNT(DISTINCT CASE WHEN u.cost_usd IS NULL THEN u.turn_id END) AS unknownCostTurns
         FROM usage_turns u
         JOIN run_keys k ON k.thread_id = u.thread_id AND k.turn_id = u.turn_id
         GROUP BY u.thread_id, u.turn_id
       )
       SELECT r.card_id AS cardId, r.id, r.kind, r.state, r.requested_at AS requestedAt, r.started_at AS startedAt,
         r.ended_at AS endedAt, r.depth, r.caller, r.rate_limit_streak AS rateLimitStreak,
         ${field("r.review_report", "$.verdict")} AS verdict,
         r.test_report IS NOT NULL AND json_valid(r.test_report) AS hasTest,
         ${field("r.test_report", "$.slot")} AS slot,
         ${field("r.test_report", "$.runMs")} AS runMs,
         ${field("r.test_report", "$.durationMs")} AS durationMs,
         ${field("r.test_report", "$.failed")} AS failed,
         COALESCE(u.turns, 0) AS turns,
         COALESCE(u.inputTokens, 0) AS inputTokens,
         COALESCE(u.outputTokens, 0) AS outputTokens,
         u.costUsd AS costUsd,
         COALESCE(u.unknownCostTurns, 0) AS unknownCostTurns
       FROM card_runs r JOIN cards c ON c.id = r.card_id
       LEFT JOIN run_usage u ON u.thread_id = COALESCE(r.thread_id, c.thread_id) AND u.turn_id = r.turn_id
       WHERE ${cond} ORDER BY r.card_id, r.seq`,
      [param, param],
    );
    const transitions = yield* query(
      `SELECT t.card_id AS cardId, t.at, t.field, t.value, t.seeded FROM card_transitions t JOIN cards c ON c.id = t.card_id
       WHERE ${cond} ORDER BY t.card_id, t.at, t.rowid`,
      [param],
    );
    const prechecks = yield* query(
      `SELECT p.card_id AS cardId, p.id, p.started_at AS startedAt, p.ended_at AS endedAt, p.outcome, p.slot,
         p.run_ms AS runMs, p.failed FROM card_prechecks p JOIN cards c ON c.id = p.card_id
       WHERE ${cond} ORDER BY p.card_id, p.started_at`,
      [param],
    );
    const ownerLines = yield* query(
      `SELECT a.card_id AS cardId, a.at FROM card_activity a JOIN cards c ON c.id = a.card_id
       WHERE ${cond} AND (a.text LIKE '%by the owner%' OR a.text LIKE '%for the owner%')`,
      [param],
    );
    // 2026-12-12: the steward's automatic actions (`stewardStallOf`), each a stall the owner never acted on.
    const stewardLines = yield* query(
      `SELECT a.card_id AS cardId, a.at, a.text FROM card_activity a JOIN cards c ON c.id = a.card_id
       WHERE ${cond} AND (${STEWARD_STALL_LIKE.map(() => "a.text LIKE ?").join(" OR ")}) ORDER BY a.at`,
      [param, ...STEWARD_STALL_LIKE],
    );

    const group = <T>(rows: ReadonlyArray<Row>, map: (r: Row) => T) => {
      const out = new Map<string, T[]>();
      for (const r of rows) {
        const id = String(r.cardId);
        const list = out.get(id) ?? [];
        list.push(map(r));
        out.set(id, list);
      }
      return out;
    };
    const runsOf = group(runs, (r): MetricsRun => {
      const turns = num(r.turns);
      return {
        id: String(r.id),
        kind: String(r.kind),
        state: String(r.state),
        requestedAt: String(r.requestedAt),
        startedAt: str(r.startedAt),
        endedAt: str(r.endedAt),
        depth: num(r.depth),
        caller: str(r.caller),
        rateLimitStreak: num(r.rateLimitStreak),
        verdict: str(r.verdict),
        test: num(r.hasTest) === 1
          ? { slot: str(r.slot), runMs: numOrNull(r.runMs), durationMs: numOrNull(r.durationMs), failed: numOrNull(r.failed) }
          : null,
        usage: {
          turns,
          inputTokens: num(r.inputTokens),
          outputTokens: num(r.outputTokens),
          costUsd: numOrNull(r.costUsd),
          unknownCostTurns: num(r.unknownCostTurns),
        },
      };
    });
    const transitionsOf = group(transitions, (r): MetricsTransition => ({
      at: String(r.at),
      field: String(r.field) as MetricsTransition["field"],
      value: str(r.value),
      ...(num(r.seeded) === 1 ? { seeded: true } : {}),
    }));
    const ownerOf = group(ownerLines, (r) => ({ at: String(r.at) }));
    const stewardOf = group(stewardLines, (r) => ({ at: String(r.at), text: String(r.text) }));
    const prechecksOf = group(prechecks, (r): MetricsPrecheck => ({
      id: String(r.id),
      startedAt: String(r.startedAt),
      endedAt: str(r.endedAt),
      outcome: String(r.outcome),
      slot: str(r.slot),
      runMs: numOrNull(r.runMs),
      failed: numOrNull(r.failed),
    }));

    return cards.flatMap((c): MetricsInput[] => {
      const id = String(c.id);
      if (!isColumn(c.col)) return [];
      return [
        {
          card: {
            id,
            title: String(c.title),
            column: c.col,
            createdAt: String(c.createdAt),
            mergeState: str(c.mergeState),
            risk: riskLevelOfRow(str(c.risk), str(c.riskRaised)),
            ...(isPriority(c.priority) ? { priority: c.priority } : {}),
            type: isCardType(c.cardType) ? c.cardType : null,
          },
          transitions: transitionsOf.get(id) ?? [],
          runs: runsOf.get(id) ?? [],
          ownerLines: ownerOf.get(id) ?? [],
          stewardLines: stewardOf.get(id) ?? [],
          prechecks: prechecksOf.get(id) ?? [],
        },
      ];
    });
  });

const encode = Schema.encodeSync(Schema.fromJsonString(CardMetrics));
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(CardMetrics));

const insertRow = (verb: "INSERT OR IGNORE" | "INSERT OR REPLACE", projectId: string, m: CardMetrics, key: string, now: string) =>
  query(`${verb} INTO card_metrics (card_id, project_id, finished_at, recorded_at, metrics) VALUES (?, ?, ?, ?, ?)`, [
    m.cardId,
    projectId,
    key,
    now,
    encode(m),
  ]);

/** Records each newly finished card's metrics once per finish in a single transaction, skipping already-stored rows. */
const record = (projectId: string, rows: ReadonlyArray<CardMetrics>, now: string) =>
  Effect.gen(function* () {
    const finished = rows.filter((m) => m.finishedAt !== null);
    if (finished.length === 0) return;
    const existingRows = yield* query(
      `SELECT card_id AS cardId, finished_at AS finishedAt FROM card_metrics WHERE project_id = ?`,
      [projectId],
    );
    const seen = new Set<string>();
    for (const r of existingRows) seen.add(`${String(r.cardId)}\u0000${String(r.finishedAt)}`);
    const fresh = finished.filter((m) => !seen.has(`${m.cardId}\u0000${m.finishedAt!}`));
    if (fresh.length === 0) return;
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(
      Effect.forEach(fresh, (m) => insertRow("INSERT OR IGNORE", projectId, m, m.finishedAt!, now), {
        discard: true,
      }),
    );
  });

/**
 * The card's final metrics, appended before it is deleted (keyed on the delete time, so it is the
 * newest row: a revert or a send-back since its finish is what stays). Never fails the delete: a
 * failure is logged and the card goes without it.
 */
export const recordBeforeDelete = (cardId: string, projectId: string, now = Date.now()) =>
  Effect.gen(function* () {
    const at = new Date(now).toISOString();
    for (const input of yield* loadInputs({ cardId })) {
      // Its own key, sorting after a finish recorded in the same millisecond (never replacing it).
      yield* insertRow("INSERT OR REPLACE", projectId, deriveCardMetrics(input, now), `${at}~deleted`, at);
    }
  }).pipe(
    Effect.orDie,
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.sync(() => console.error(`[server] card ${cardId} metrics not recorded before delete`)),
    ),
  );

/**
 * 2026-12-12 (outcome metrics): the project's outcomes in (since, until] (epoch ms; since null: no
 * window): its red events, its findings, and `cards`' reverts.
 */
export const projectOutcomes = (projectId: string, cards: ReadonlyArray<CardMetrics>, since: number | null, until: number) =>
  Effect.gen(function* () {
    return outcomeMetrics({
      findings: yield* Outcomes.listFindings(projectId),
      events: yield* Outcomes.listMainRed(projectId),
      cards,
      since,
      until,
    });
  });

/**
 * The project's metrics at `now`: live rows for its cards (recording the finished ones), plus the
 * newest recorded row of each card that is gone; `since` (epoch ms) keeps the window's rows.
 */
export const boardMetrics = (projectId: string, since: number | null, now = Date.now()) =>
  Effect.gen(function* () {
    const at = new Date(now).toISOString();
    const live = (yield* loadInputs({ projectId })).map((i) => deriveCardMetrics(i, now));
    yield* record(projectId, live, at);
    const stored = yield* query(
      `SELECT card_id AS cardId, metrics, recorded_at AS recordedAt FROM (
         SELECT cm.card_id, cm.metrics, cm.recorded_at,
           ROW_NUMBER() OVER (PARTITION BY cm.card_id ORDER BY cm.finished_at DESC, cm.recorded_at DESC) AS rn
         FROM card_metrics cm
         WHERE cm.project_id = ? AND NOT EXISTS (
           SELECT 1 FROM cards c WHERE c.id = cm.card_id AND c.project_id = ?
         )
       ) WHERE rn = 1`,
      [projectId, projectId],
    );
    const gone = new Map<string, { readonly m: CardMetrics; readonly at: string }>();
    for (const row of stored) {
      const id = String(row.cardId);
      const m = decode(row.metrics);
      if (m._tag === "Some") gone.set(id, { m: { ...m.value, recorded: true }, at: String(row.recordedAt) });
    }
    // A gone card's newest row was recorded when it was deleted: it is in a window only up to then.
    const cards = [
      ...live.filter((m) => inWindow(m, since)),
      ...[...gone.values()].filter((g) => inWindow(g.m, since, g.at)).map((g) => g.m),
    ].sort(byNewest);
    // 2026-12-12: the window's outcomes (every card's revert counts by its own time, so all rows).
    const outcomes = yield* projectOutcomes(projectId, [...live, ...[...gone.values()].map((g) => g.m)], since, now);
    const sinceIso = since === null ? null : new Date(since).toISOString();
    // 2026-12-12: the problems card agents reported in the window (`board_report_problem`).
    const problems = yield* ProblemReports.list(projectId, sinceIso, PROBLEMS_LISTED_MAX);
    const result: BoardMetrics = {
      projectId,
      since: sinceIso,
      at,
      cards,
      aggregates: { ...aggregateMetrics(cards, outcomes), problems },
    };
    return result;
  }).pipe(Effect.orDie);
