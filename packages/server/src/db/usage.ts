import {
  AgentId,
  DEFAULT_CLAUDE_ACCOUNT_ID,
  type AgentId as AgentIdType,
  type RateLimitSignal,
  RateLimitStatus,
  USAGE_DAYS,
  type UsageRange,
  UsageSnapshot,
  type UsageSummary,
  type UsageTotals,
} from "@aftermath/contracts";
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { UsageWindows } from "../usage/zoned-days.js";
import {
  USAGE_BACKFILL_CHUNK,
  USAGE_BACKFILL_CLEANUP,
  USAGE_BACKFILL_PENDING,
  USAGE_BACKFILL_SKIP,
  USAGE_BACKFILL_STEP,
} from "./usage-schema.js";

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

/**
 * `cacheHitRatio` is null without a known cache split. `costUsd` is 0 for an empty set (nothing
 * was spent: `$0.00`) and null only when the set has turns and none of them has a known cost.
 * An empty state is decided by `turns === 0`, never by `costUsd`.
 */
export const toTotals = (raw: RawTotals): UsageTotals => ({
  turns: raw.turns,
  inputTokens: raw.inputTokens,
  outputTokens: raw.outputTokens,
  cacheReadTokens: raw.cacheReadTokens,
  cacheKnownInputTokens: raw.cacheKnownInputTokens,
  costUsd: raw.turns === 0 ? 0 : raw.turns === raw.unknownCostTurns ? null : (raw.costUsd ?? 0),
  unknownCostTurns: raw.unknownCostTurns,
  cacheHitRatio: raw.cacheKnownInputTokens === 0 ? null : raw.cacheReadTokens / raw.cacheKnownInputTokens,
});

const TOTAL_KEYS = ["turns", "inp", "outp", "cread", "cknown", "cost", "unk"] as const;

/**
 * The seven aggregate columns over `u` rows matching `cond`, aliased `<p>turns`, `<p>inp`, …
 * Works under a LEFT JOIN too (no row: zero turns, NULL cost). `turns` and `unk` count DISTINCT
 * turns (`turn` names the turn id; turn ids are UUIDs): a turn whose failed resume attempt also
 * stored usage has two rows and is still one turn, unknown-cost when either row is.
 */
const totalsColumns = (p: string, cond = "1", turn = "u.turn_id") => `
  COUNT(DISTINCT CASE WHEN ${cond} THEN ${turn} END) AS ${p}turns,
  COALESCE(SUM(CASE WHEN ${cond} THEN u.input_tokens END), 0) AS ${p}inp,
  COALESCE(SUM(CASE WHEN ${cond} THEN u.output_tokens END), 0) AS ${p}outp,
  COALESCE(SUM(CASE WHEN ${cond} THEN u.cache_read_tokens END), 0) AS ${p}cread,
  COALESCE(SUM(CASE WHEN ${cond} AND u.cache_read_tokens IS NOT NULL THEN u.input_tokens END), 0) AS ${p}cknown,
  SUM(CASE WHEN ${cond} THEN u.cost_usd END) AS ${p}cost,
  COUNT(DISTINCT CASE WHEN ${cond} AND u.cost_usd IS NULL THEN ${turn} END) AS ${p}unk`;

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

const decodeAgent = Schema.decodeUnknownOption(AgentId);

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
      // The turn id comes from the turn's own row (a primary-key lookup per model row).
      `SELECT u.agent AS agent, u.model AS model, ${totalsColumns("", "1", "t.turn_id")}
      FROM usage_models u JOIN usage_turns t ON t.thread_id = u.thread_id AND t.seq = u.seq
      WHERE u.at_ms >= ? AND u.at_ms < ?
      GROUP BY u.agent, u.model`,
      [start, end],
    );
    // A row of an agent id this build does not know (stored by another version) is left out:
    // one odd row must never fail the whole summary.
    const out = rows.flatMap((row) =>
      Option.match(decodeAgent(row.agent), {
        onNone: () => [],
        onSome: (agent: AgentIdType) => [{ agent, model: String(row.model), totals: readTotals(row) }],
      }),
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

/** A window's row is dropped this long after it resets (after it was observed, without a reset time). */
const RATE_LIMIT_KEEP_DAYS = 30;
/** The window a `rejected` observation without a window type is stored under. */
const UNKNOWN_WINDOW = "unknown";
/** An `unknown`-window block without a reset time is dropped this long after it was observed. */
const UNKNOWN_BLOCK_KEEP_HOURS = 6;
/**
 * Expired rows. An `unknown`-window block (`rejected` without a window type) ends at its reset
 * time, or `UNKNOWN_BLOCK_KEEP_HOURS` after it was observed without one: later observations
 * always name their window, so nothing else would ever clear it. Every other window is kept
 * `RATE_LIMIT_KEEP_DAYS` past its reset (or observation).
 */
const RATE_LIMIT_EXPIRED = `(CASE WHEN "window" = '${UNKNOWN_WINDOW}' AND status = 'rejected'
  THEN julianday(COALESCE(resets_at, datetime(observed_at, '+${UNKNOWN_BLOCK_KEEP_HOURS} hours'))) < julianday('now')
  ELSE julianday(COALESCE(resets_at, observed_at)) < julianday('now', '-${RATE_LIMIT_KEEP_DAYS} days') END)`;
/**
 * An identical observation this much newer than the stored one still notifies watchers, so the
 * panel's "as of" follows the minute ticker instead of freezing at the first observation.
 */
const OBSERVED_REFRESH_MS = 60_000;

const RATE_ROW = `SELECT status, used_pct AS usedPct, resets_at AS resetsAt, observed_at AS observedAt
  FROM rate_limits WHERE agent = ? AND "window" = ?`;

/**
 * Stores an observation. A known `resets_at` is never overwritten with NULL (an observation may
 * omit it). A known `used_pct` is kept only for the same window: same status, no new reset
 * time, and a stored reset time that has not passed; otherwise it becomes NULL, so a status
 * change never reads "Allowed · 100% used". True when the stored status, percent or reset time
 * changed, the row expired, or `observed_at` moved by `OBSERVED_REFRESH_MS` or more. Also drops
 * expired windows.
 */
export const upsertRateLimit = (agent: AgentIdType, signal: RateLimitSignal, observedAt: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const before = yield* query(RATE_ROW, [agent, signal.window]);
        yield* query(
          `INSERT INTO rate_limits (agent, "window", status, used_pct, resets_at, observed_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(agent, "window") DO UPDATE SET status = excluded.status,
            used_pct = CASE
              WHEN excluded.used_pct IS NOT NULL THEN excluded.used_pct
              WHEN excluded.status = rate_limits.status
                AND (excluded.resets_at IS NULL OR excluded.resets_at = rate_limits.resets_at)
                AND (rate_limits.resets_at IS NULL OR julianday(rate_limits.resets_at) > julianday('now'))
                THEN rate_limits.used_pct
            END,
            resets_at = COALESCE(excluded.resets_at, rate_limits.resets_at),
            observed_at = excluded.observed_at`,
          // `null` binds as SQL NULL.
          [agent, signal.window, signal.status, signal.usedPct, signal.resetsAt, observedAt],
        );
        yield* query(`DELETE FROM rate_limits WHERE ${RATE_LIMIT_EXPIRED}`, []);
        const after = yield* query(RATE_ROW, [agent, signal.window]);
        const old = before[0];
        const now = after[0];
        if (old === undefined || now === undefined) return old !== now;
        return (
          old.status !== now.status ||
          numOrNull(old.usedPct) !== numOrNull(now.usedPct) ||
          old.resetsAt !== now.resetsAt ||
          Date.parse(String(now.observedAt)) - Date.parse(String(old.observedAt)) >= OBSERVED_REFRESH_MS
        );
      }),
    );
  }).pipe(Effect.orDie);

const decodeRateLimit = Schema.decodeUnknownOption(RateLimitStatus);

/**
 * Unexpired windows. A row whose stored status this build does not know reads as `unknown`; a
 * row that still does not decode (an unknown agent id) is left out. Never fails on a row.
 */
export const rateLimits = () =>
  Effect.gen(function* () {
    const rows = yield* query(
      `SELECT agent, '${DEFAULT_CLAUDE_ACCOUNT_ID}' AS accountId, "window" AS window, status,
        used_pct AS usedPct, resets_at AS resetsAt, observed_at AS observedAt
      FROM rate_limits WHERE NOT (${RATE_LIMIT_EXPIRED}) ORDER BY agent, "window"`,
      [],
    );
    return rows.flatMap((row): RateLimitStatus[] => {
      const direct = decodeRateLimit(row);
      if (Option.isSome(direct)) return [direct.value];
      const asUnknown = decodeRateLimit({ ...row, status: "unknown" });
      return Option.isSome(asUnknown) ? [asUnknown.value] : [];
    });
  }).pipe(Effect.orDie);

/**
 * Every read of one summary, each its own short statement and NOT one transaction: the driver
 * is synchronous behind one connection, so a transaction would hold off every append for the
 * whole summary. An append landing between two reads publishes a change, which recomputes the
 * summary, so a watcher always converges on a consistent one.
 */
export const summaryRows = (w: UsageWindows, range: UsageRange, topLimit: number) =>
  Effect.gen(function* () {
    const [start, end] = rangeBounds(w, range);
    return yield* Effect.all({
      tiles: tiles(w),
      daily: daily(w),
      byProject: byProject(start, end),
      byModel: byModel(start, end),
      topThreads: topThreads(start, end, topLimit),
      rateLimits: rateLimits(),
    });
  }) satisfies Effect.Effect<
    Omit<UsageSummary, "timeZone" | "endDay" | "range" | "queryMs" | "computing" | "byAccount">,
    never,
    SqlClient.SqlClient
  >;

/** True while migration 0005's queue still holds usage rows stored before it. */
export const backfillPending = () =>
  Effect.gen(function* () {
    // A database migrated by a pre-release 0005 has no queue: nothing to back-fill.
    const table = yield* query(
      `SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'usage_backfill_queue'`,
      [],
    );
    if (table.length === 0) return false;
    const rows = yield* query(USAGE_BACKFILL_PENDING, []);
    return num(rows[0]?.pending) !== 0;
  }).pipe(Effect.orDie);

/** Projects one chunk of the queue in one short transaction; true while rows remain. */
export const backfillStep = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(
      Effect.forEach(
        USAGE_BACKFILL_STEP,
        (step) => query(step.sql, step.chunkParam ? [USAGE_BACKFILL_CHUNK] : []),
        { discard: true },
      ),
    );
    return yield* backfillPending();
  }).pipe(Effect.orDie);

/** Skips the head chunk (see `USAGE_BACKFILL_SKIP`); returns how many queue rows it removed. */
export const backfillSkipChunk = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const head = yield* query(
          `SELECT COUNT(*) AS n FROM (SELECT 1 FROM usage_backfill_queue ORDER BY msg_rowid LIMIT ?)`,
          [USAGE_BACKFILL_CHUNK],
        );
        // The placeholder insert is best effort: the chunk leaves the queue either way.
        yield* query(USAGE_BACKFILL_SKIP[0] as string, [USAGE_BACKFILL_CHUNK]).pipe(
          Effect.catchCause(() => Effect.void),
        );
        yield* query(USAGE_BACKFILL_SKIP[1] as string, [USAGE_BACKFILL_CHUNK]);
        return num(head[0]?.n);
      }),
    );
  }).pipe(Effect.orDie);

export const backfillCleanup = () => query(USAGE_BACKFILL_CLEANUP, []).pipe(Effect.asVoid, Effect.orDie);
