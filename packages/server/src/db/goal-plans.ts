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
  };
};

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
    yield* sql`INSERT INTO goal_plans (goal_id, project_id, state, replan, plan_json, thread_id, turn_id, error, applied_by, applied_at, applied_card_ids, updated_at)
      VALUES (${p.goalId}, ${p.projectId}, 'planning', ${p.replan ? 1 : 0}, ${JSON.stringify(EMPTY)}, ${p.threadId}, NULL, NULL, NULL, NULL, '[]', ${at})
      ON CONFLICT(goal_id) DO UPDATE SET state = 'planning', replan = excluded.replan, plan_json = excluded.plan_json,
        thread_id = COALESCE(excluded.thread_id, goal_plans.thread_id), turn_id = NULL, error = NULL, applied_by = NULL,
        applied_at = NULL, applied_card_ids = '[]', updated_at = excluded.updated_at`;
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
      `UPDATE goal_plans SET state = 'draft', plan_json = ?, error = NULL, updated_at = ? WHERE goal_id = ? AND state IN (${placeholders}) RETURNING goal_id AS goalId`,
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
    yield* sql`UPDATE goal_plans SET state = 'applied', plan_json = ${JSON.stringify(body)}, error = NULL, applied_by = ${by},
      applied_at = ${at}, applied_card_ids = ${JSON.stringify(cardIds)}, updated_at = ${at} WHERE goal_id = ${goalId}`;
  }).pipe(Effect.asVoid, Effect.orDie);

/** A discard: the plan goes (the goal keeps its chat: `cards.thread_id`). */
export const discard = (goalId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM goal_plans WHERE goal_id = ${goalId}`;
  }).pipe(Effect.asVoid, Effect.orDie);
