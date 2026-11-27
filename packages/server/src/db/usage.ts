import {
  AgentId,
  type AgentId as AgentIdType,
  type RateLimitSignal,
  type RateLimitStatus,
  USAGE_DAYS,
  type UsageRange,
  UsageSnapshot,
  type UsageSummary,
  type UsageTotals,
} from "@aftermath/contracts";
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { UsageWindows } from "../usage/zoned-days.js";

/*
 * Reads of the usage projection (`usage_turns`, `usage_models`, `thread_usage`, `rate_limits`),
 * which migration 0005's triggers maintain. Every range read is a range scan of a covering
 * index (`usage_turns_at`, `usage_models_at`). Repositories die on DB errors; the RPC boundary
 * maps them.
 */

type Row = Readonly<Record<string, unknown>>;

const query = (text: string, params: ReadonlyArray<string | number | null>) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<Row>(text, params));

const num = (v: unknown): number => (typeof v === "number" ? v : v === null || v === undefined ? 0 : Number(v));
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** The raw sums a totals row carries, before the derived fields. */
export interface RawTotals {
  readonly turns: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheKnownInputTokens: number;
  /** Σ known costs; null when none is known. */
  readonly costUsd: number | null;
  readonly unknownCostTurns: number;
}

/** `cacheHitRatio` is null without a known cache split; `costUsd` null when no turn's cost is known. */
export const toTotals = (raw: RawTotals): UsageTotals => ({
  turns: raw.turns,
  inputTokens: raw.inputTokens,
  outputTokens: raw.outputTokens,
  cacheReadTokens: raw.cacheReadTokens,
  cacheKnownInputTokens: raw.cacheKnownInputTokens,
  costUsd: raw.turns - raw.unknownCostTurns === 0 ? null : (raw.costUsd ?? 0),
  unknownCostTurns: raw.unknownCostTurns,
  cacheHitRatio: raw.cacheKnownInputTokens === 0 ? null : raw.cacheReadTokens / raw.cacheKnownInputTokens,
});

const TOTAL_KEYS = ["turns", "inp", "outp", "cread", "cknown", "cost", "unk"] as const;

/**
 * The seven aggregate columns over `u` rows matching `cond`, aliased `<p>turns`, `<p>inp`, …
 * Works under a LEFT JOIN too (no row: zero turns, NULL cost).
 */
const totalsColumns = (p: string, cond = "1") => `
  COUNT(CASE WHEN ${cond} THEN u.at_ms END) AS ${p}turns,
  COALESCE(SUM(CASE WHEN ${cond} THEN u.input_tokens END), 0) AS ${p}inp,
  COALESCE(SUM(CASE WHEN ${cond} THEN u.output_tokens END), 0) AS ${p}outp,
  COALESCE(SUM(CASE WHEN ${cond} THEN u.cache_read_tokens END), 0) AS ${p}cread,
  COALESCE(SUM(CASE WHEN ${cond} AND u.cache_read_tokens IS NOT NULL THEN u.input_tokens END), 0) AS ${p}cknown,
  SUM(CASE WHEN ${cond} THEN u.cost_usd END) AS ${p}cost,
  COUNT(CASE WHEN ${cond} AND u.cost_usd IS NULL THEN u.at_ms END) AS ${p}unk`;

const readTotals = (row: Row, p = ""): UsageTotals => {
  const [turns, inp, outp, cread, cknown, cost, unk] = TOTAL_KEYS.map((k) => row[`${p}${k}`]);
  return toTotals({
    turns: num(turns),
    inputTokens: num(inp),
    outputTokens: num(outp),
    cacheReadTokens: num(cread),
    cacheKnownInputTokens: num(cknown),
    costUsd: numOrNull(cost),
    unknownCostTurns: num(unk),
  });
};

const decodeAgent = Schema.decodeUnknownSync(AgentId);

/** Known cost descending, then tokens descending, then `key` ascending. */
const byCostThenTokens =
  <T extends { readonly totals: UsageTotals }>(key: (t: T) => string) =>
  (a: T, b: T): number => {
    const cost = (b.totals.costUsd ?? 0) - (a.totals.costUsd ?? 0);
    if (cost !== 0) return cost;
    const tokens =
      b.totals.inputTokens + b.totals.outputTokens - (a.totals.inputTokens + a.totals.outputTokens);
    if (tokens !== 0) return tokens;
    const ka = key(a);
    const kb = key(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  };

/** [start, end) of `range` in `w`. */
export const rangeBounds = (w: UsageWindows, range: UsageRange): readonly [number, number] => {
  switch (range) {
    case "today":
      return [w.todayStart, w.endMs];
    case "7d":
      return [w.last7Start, w.endMs];
    case "30d":
      return [w.last30Start, w.endMs];
  }
};

/** The three tiles in one statement over the widest range. */
export const tiles = (w: UsageWindows) =>
  Effect.gen(function* () {
    const rows = yield* query(
      `SELECT ${totalsColumns("d_", "u.at_ms >= ?")}, ${totalsColumns("w_", "u.at_ms >= ?")},
        ${totalsColumns("m_")}
      FROM usage_turns u WHERE u.at_ms >= ? AND u.at_ms < ?`,
      [
        // Each `?` in `totalsColumns` appears in its 7 columns, in order.
        ...Array<number>(TOTAL_KEYS.length).fill(w.todayStart),
        ...Array<number>(TOTAL_KEYS.length).fill(w.last7Start),
        w.last30Start,
        w.endMs,
      ],
    );
    const row = rows[0] ?? {};
    return { today: readTotals(row, "d_"), last7: readTotals(row, "w_"), last30: readTotals(row, "m_") };
  }).pipe(Effect.orDie);

/** One entry per day of `w`, oldest first; a day without usage has zero totals. */
export const daily = (w: UsageWindows) =>
  Effect.gen(function* () {
    const values = w.days.map(() => "(?, ?, ?)").join(", ");
    const params = w.days.flatMap((d) => [d.day, d.startMs, d.endMs]);
    const rows = yield* query(
      `WITH days(day, s, e) AS (VALUES ${values})
      SELECT d.day AS day, ${totalsColumns("")}
      FROM days d LEFT JOIN usage_turns u ON u.at_ms >= d.s AND u.at_ms < d.e
      GROUP BY d.day ORDER BY MIN(d.s)`,
      params,
    );
    if (rows.length !== USAGE_DAYS) throw new Error(`usage daily: ${rows.length} rows`);
    return rows.map((row) => ({ day: String(row.day), totals: readTotals(row) }));
  }).pipe(Effect.orDie);

export const byProject = (start: number, end: number) =>
  Effect.gen(function* () {
    const rows = yield* query(
      `SELECT g.*, p.name AS name FROM (
        SELECT u.project_id AS projectId, ${totalsColumns("")}
        FROM usage_turns u WHERE u.at_ms >= ? AND u.at_ms < ?
        GROUP BY u.project_id) g
      JOIN projects p ON p.id = g.projectId`,
      [start, end],
    );
    return rows
      .map((row) => ({ projectId: String(row.projectId), name: String(row.name), totals: readTotals(row) }))
      .sort(byCostThenTokens((r) => r.name || r.projectId));
  }).pipe(Effect.orDie);

export const byModel = (start: number, end: number) =>
  Effect.gen(function* () {
    const rows = yield* query(
      `SELECT u.agent AS agent, u.model AS model, ${totalsColumns("")}
      FROM usage_models u WHERE u.at_ms >= ? AND u.at_ms < ?
      GROUP BY u.agent, u.model`,
      [start, end],
    );
    const out = yield* Effect.try(() =>
      rows.map((row) => ({
        agent: decodeAgent(row.agent) as AgentIdType,
        model: String(row.model),
        totals: readTotals(row),
      })),
    );
    return out.sort(byCostThenTokens((r) => r.model));
  }).pipe(Effect.orDie);

/** The `limit` costliest threads; titles and names are joined after the LIMIT. */
export const topThreads = (start: number, end: number, limit: number) =>
  Effect.gen(function* () {
    const rows = yield* query(
      `SELECT g.*, t.title AS title, t.project_id AS projectId, p.name AS projectName FROM (
        SELECT u.thread_id AS threadId, ${totalsColumns("")}
        FROM usage_turns u WHERE u.at_ms >= ? AND u.at_ms < ?
        GROUP BY u.thread_id
        ORDER BY COALESCE(SUM(u.cost_usd), 0) DESC, SUM(u.input_tokens) + SUM(u.output_tokens) DESC,
          u.thread_id ASC
        LIMIT ?) g
      JOIN threads t ON t.id = g.threadId
      JOIN projects p ON p.id = t.project_id`,
      [start, end, limit],
    );
    return rows
      .map((row) => ({
        threadId: String(row.threadId),
        projectId: String(row.projectId),
        title: String(row.title),
        projectName: String(row.projectName),
        totals: readTotals(row),
      }))
      .sort(byCostThenTokens((r) => r.threadId));
  }).pipe(Effect.orDie);

const decodeSnapshot = Schema.decodeUnknownOption(Schema.fromJsonString(UsageSnapshot));

/** The latest snapshot stored for `sessionId` on this thread; null when none or undecodable. */
export const baselineFor = (threadId: string, sessionId: string) =>
  Effect.gen(function* () {
    const rows = yield* query(
      `SELECT cumulative FROM usage_turns
      WHERE thread_id = ? AND session_id = ? ORDER BY seq DESC LIMIT 1`,
      [threadId, sessionId],
    );
    const raw = rows[0]?.cumulative;
    if (typeof raw !== "string") return null;
    return Option.getOrNull(decodeSnapshot(raw));
  }).pipe(Effect.orDie);

export const upsertRateLimit = (agent: AgentIdType, signal: RateLimitSignal, observedAt: string) =>
  query(
    `INSERT INTO rate_limits (agent, "window", status, used_pct, resets_at, observed_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(agent, "window") DO UPDATE SET status = excluded.status,
      used_pct = excluded.used_pct, resets_at = excluded.resets_at, observed_at = excluded.observed_at`,
    // `null` binds as SQL NULL.
    [agent, signal.window, signal.status, signal.usedPct, signal.resetsAt, observedAt],
  ).pipe(Effect.asVoid, Effect.orDie);

const RateLimitRow = Schema.Struct({
  agent: AgentId,
  window: Schema.String,
  status: Schema.Literals(["allowed", "warning", "rejected"]),
  usedPct: Schema.NullOr(Schema.Number),
  resetsAt: Schema.NullOr(Schema.String),
  observedAt: Schema.String,
});
const decodeRateLimits = Schema.decodeUnknownEffect(Schema.Array(RateLimitRow));

export const rateLimits = () =>
  Effect.gen(function* () {
    const rows = yield* query(
      `SELECT agent, "window" AS window, status, used_pct AS usedPct, resets_at AS resetsAt,
        observed_at AS observedAt
      FROM rate_limits ORDER BY agent, "window"`,
      [],
    );
    const decoded: ReadonlyArray<RateLimitStatus> = yield* decodeRateLimits(rows);
    return decoded;
  }).pipe(Effect.orDie);

/** Every read of one summary, in one read transaction (one consistent snapshot). */
export const summaryRows = (w: UsageWindows, range: UsageRange, topLimit: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [start, end] = rangeBounds(w, range);
    return yield* sql.withTransaction(
      Effect.all({
        tiles: tiles(w),
        daily: daily(w),
        byProject: byProject(start, end),
        byModel: byModel(start, end),
        topThreads: topThreads(start, end, topLimit),
        rateLimits: rateLimits(),
      }),
    );
  }).pipe(Effect.orDie) satisfies Effect.Effect<
    Omit<UsageSummary, "timeZone" | "endDay" | "range" | "queryMs">,
    never,
    SqlClient.SqlClient
  >;
