import type { GoalPlan, GoalPlanCard, GoalPlanState } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Goals 3: `goal_plans` (0056), one row per planned goal. The plan itself (`cards`, `reasons`,
 * `single`) is one JSON column: it is only ever read and written whole.
 */

interface Row {
  readonly goalId: string;
  readonly projectId: string;
  readonly state: GoalPlanState;
  readonly replan: number;
  readonly planJson: string;
  readonly threadId: string | null;
  readonly turnId: string | null;
  readonly error: string | null;
  readonly appliedBy: "owner" | "auto" | null;
  readonly appliedAt: string | null;
  readonly appliedCardIds: string;
  readonly updatedAt: string;
}

export interface GoalPlanRow extends GoalPlan {
  readonly projectId: string;
  readonly turnId: string | null;
  /**
   * Follow-ups 5.3: the reasons of the plan last applied, kept through a re-plan (its `begin`
   * empties the plan, a draft replaces it): the goal's cards that start meanwhile are told them.
   */
  readonly appliedReasons: string;
}

/** The plan body as stored. */
export interface PlanBody {
  readonly cards: ReadonlyArray<GoalPlanCard>;
  readonly reasons: string;
  readonly single: boolean;
}

const EMPTY: PlanBody = { cards: [], reasons: "", single: false };

const parseBody = (json: string): PlanBody => {
  try {
    const raw = JSON.parse(json) as Partial<PlanBody>;
    return {
      cards: Array.isArray(raw.cards) ? raw.cards : [],
      reasons: typeof raw.reasons === "string" ? raw.reasons : "",
      single: raw.single === true,
    };
  } catch {
    return EMPTY;
  }
};

const parseIds = (json: string): string[] => {
  try {
    const raw = JSON.parse(json) as unknown;
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
};

/** `appliedReasons` lives in the plan's JSON (no column of its own): a string, else none. */
const appliedReasonsOf = (json: string): string => {
  try {
    const raw = JSON.parse(json) as { appliedReasons?: unknown };
    return typeof raw.appliedReasons === "string" ? raw.appliedReasons : "";
  } catch {
    return "";
  }
};

const toPlan = (r: Row): GoalPlanRow => {
  const body = parseBody(r.planJson);
  return {
    goalId: r.goalId,
    projectId: r.projectId,
    state: r.state,
    replan: r.replan === 1,
    cards: [...body.cards],
    reasons: body.reasons,
    single: body.single,
    threadId: r.threadId,
    turnId: r.turnId,
    error: r.error,
    appliedBy: r.appliedBy,
    appliedAt: r.appliedAt,
    appliedCardIds: parseIds(r.appliedCardIds),
    updatedAt: r.updatedAt,
    appliedReasons: appliedReasonsOf(r.planJson),
  };
};

/**
 * SQL: the stored plan's `appliedReasons` (the reasons themselves while it is `applied`), set into
 * the new plan JSON `next` (an SQL expression): a rewrite of the plan keeps them.
 */
const KEEP_APPLIED_REASONS = (next: string, row: string) =>
  `json_set(${next}, '$.appliedReasons', CASE WHEN ${row}.state = 'applied' THEN json_extract(${row}.plan_json, '$.reasons')
    ELSE json_extract(${row}.plan_json, '$.appliedReasons') END)`;

const SELECT = `SELECT goal_id AS goalId, project_id AS projectId, state, replan, plan_json AS planJson,
  thread_id AS threadId, turn_id AS turnId, error, applied_by AS appliedBy, applied_at AS appliedAt,
  applied_card_ids AS appliedCardIds, updated_at AS updatedAt FROM goal_plans`;

const now = () => new Date().toISOString();

export const get = (goalId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<Row>(`${SELECT} WHERE goal_id = ?`, [goalId]);
    return Option.map(Option.fromNullishOr(rows[0]), toPlan);
  }).pipe(Effect.orDie);

export const listByProject = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<Row>(`${SELECT} WHERE project_id = ?`, [projectId]);
    return rows.map(toPlan);
  }).pipe(Effect.orDie);

/** Every plan whose run was at work (boot: those runs are gone). */
export const listPlanning = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql.unsafe<Row>(`${SELECT} WHERE state = 'planning'`, []);
  return rows.map(toPlan);
}).pipe(Effect.orDie);

/** Every goal's chat (`cards.thread_id` of a goal): the planning turns' tools and prompt find them by thread. */
export const threadGoals = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ goalId: string; threadId: string }>`SELECT id AS goalId, thread_id AS threadId FROM cards
    WHERE kind = 'goal' AND thread_id IS NOT NULL`;
}).pipe(Effect.orDie);

/** A planning run begins: the row is (re)written as `planning`, its plan emptied. */
export const begin = (p: { readonly goalId: string; readonly projectId: string; readonly replan: boolean; readonly threadId: string | null }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = now();
    yield* sql.unsafe(
      `INSERT INTO goal_plans (goal_id, project_id, state, replan, plan_json, thread_id, turn_id, error, applied_by, applied_at, applied_card_ids, updated_at)
      VALUES (?, ?, 'planning', ?, ?, ?, NULL, NULL, NULL, NULL, '[]', ?)
      ON CONFLICT(goal_id) DO UPDATE SET state = 'planning', replan = excluded.replan,
        plan_json = ${KEEP_APPLIED_REASONS("excluded.plan_json", "goal_plans")},
        thread_id = COALESCE(excluded.thread_id, goal_plans.thread_id), turn_id = NULL, error = NULL, applied_by = NULL,
        applied_at = NULL, applied_card_ids = '[]', updated_at = excluded.updated_at`,
      [p.goalId, p.projectId, p.replan ? 1 : 0, JSON.stringify(EMPTY), p.threadId, at],
    );
  }).pipe(Effect.asVoid, Effect.orDie);

export const setThread = (goalId: string, threadId: string, turnId: string | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE goal_plans SET thread_id = ${threadId}, turn_id = ${turnId}, updated_at = ${now()} WHERE goal_id = ${goalId}`;
  }).pipe(Effect.asVoid, Effect.orDie);

/** The plan's body and state (`draft` from the planner or the owner's edits). True when a row changed. */
export const setDraft = (goalId: string, body: PlanBody, from: ReadonlyArray<GoalPlanState>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const placeholders = from.map(() => "?").join(", ");
    const rows = yield* sql.unsafe<{ goalId: string }>(
      `UPDATE goal_plans SET state = 'draft', plan_json = ${KEEP_APPLIED_REASONS("?", "goal_plans")}, error = NULL, updated_at = ?
        WHERE goal_id = ? AND state IN (${placeholders}) RETURNING goal_id AS goalId`,
      [JSON.stringify(body), now(), goalId, ...from],
    );
    return rows.length > 0;
  }).pipe(Effect.orDie);

export const setFailed = (goalId: string, error: string, from: ReadonlyArray<GoalPlanState>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const placeholders = from.map(() => "?").join(", ");
    const rows = yield* sql.unsafe<{ goalId: string }>(
      `UPDATE goal_plans SET state = 'failed', error = ?, updated_at = ? WHERE goal_id = ? AND state IN (${placeholders}) RETURNING goal_id AS goalId`,
      [error, now(), goalId, ...from],
    );
    return rows.length > 0;
  }).pipe(Effect.orDie);

export const setApplied = (goalId: string, body: PlanBody, by: "owner" | "auto", cardIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = now();
    yield* sql`UPDATE goal_plans SET state = 'applied', plan_json = ${JSON.stringify({ ...body, appliedReasons: body.reasons })}, error = NULL, applied_by = ${by},
      applied_at = ${at}, applied_card_ids = ${JSON.stringify(cardIds)}, updated_at = ${at} WHERE goal_id = ${goalId}`;
  }).pipe(Effect.asVoid, Effect.orDie);

/**
 * Follow-ups 5.3: a planning run that could not be sent (the goal's chat busy, say) puts back the
 * row it replaced (a draft the owner edited, an applied record), as long as it is still the
 * `planning` row that run began. Its chat stays (`thread_id`: the one bound meanwhile, if any).
 */
export const restore = (row: GoalPlanRow) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const body = { cards: row.cards, reasons: row.reasons, single: row.single, appliedReasons: row.appliedReasons };
    yield* sql`UPDATE goal_plans SET state = ${row.state}, replan = ${row.replan ? 1 : 0}, plan_json = ${JSON.stringify(body)},
      thread_id = COALESCE(thread_id, ${row.threadId}), turn_id = ${row.turnId}, error = ${row.error}, applied_by = ${row.appliedBy},
      applied_at = ${row.appliedAt}, applied_card_ids = ${JSON.stringify(row.appliedCardIds)}, updated_at = ${now()}
      WHERE goal_id = ${row.goalId} AND state = 'planning'`;
  }).pipe(Effect.asVoid, Effect.orDie);

/** A discard: the plan goes (the goal keeps its chat: `cards.thread_id`). */
export const discard = (goalId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM goal_plans WHERE goal_id = ${goalId}`;
  }).pipe(Effect.asVoid, Effect.orDie);
