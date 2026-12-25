import {
  AccountKind,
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
  planCheckCovers,
} from "@aftermath/contracts";
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { NOT_FOR } from "./remote-grants.js";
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

const num = (v: unknown): number =>
  typeof v === "number" ? v : v === null || v === undefined ? 0 : Number(v);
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
  cacheHitRatio:
    raw.cacheKnownInputTokens === 0 ? null : raw.cacheReadTokens / raw.cacheKnownInputTokens,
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

/**
 * The account filter as a SQL fragment plus its params, in the order the fragment's `?` appear.
 * Two variants, never `(? IS NULL OR ...)`: the unfiltered text is exactly the phase-5b statement
 * (`usage_turns_at`), the filtered one adds an equality that selects the account-leading index.
 */
const accountFilter = (accountId: string | undefined, column = "u.account_id") =>
  accountId === undefined
    ? { sql: "", params: [] as ReadonlyArray<string> }
    : { sql: ` AND ${column} = ?`, params: [accountId] as ReadonlyArray<string> };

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
export const tiles = (w: UsageWindows, accountId?: string) =>
  Effect.gen(function* () {
    const acct = accountFilter(accountId);
    const rows = yield* query(
      `SELECT ${totalsColumns("d_", "u.at_ms >= ?")}, ${totalsColumns("w_", "u.at_ms >= ?")},
        ${totalsColumns("m_")}
      FROM usage_turns u WHERE u.at_ms >= ? AND u.at_ms < ?${acct.sql}`,
      [
        // Each `?` in `totalsColumns` appears in its 7 columns, in order.
        ...Array<number>(TOTAL_KEYS.length).fill(w.todayStart),
        ...Array<number>(TOTAL_KEYS.length).fill(w.last7Start),
        w.last30Start,
        w.endMs,
        ...acct.params,
      ],
    );
    const row = rows[0] ?? {};
    return {
      today: readTotals(row, "d_"),
      last7: readTotals(row, "w_"),
      last30: readTotals(row, "m_"),
    };
  }).pipe(Effect.orDie);

/** One entry per day of `w`, oldest first; a day without usage has zero totals. */
export const daily = (w: UsageWindows, accountId?: string) =>
  Effect.gen(function* () {
    const acct = accountFilter(accountId);
    const values = w.days.map(() => "(?, ?, ?)").join(", ");
    const params = [...w.days.flatMap((d) => [d.day, d.startMs, d.endMs]), ...acct.params];
    const rows = yield* query(
      `WITH days(day, s, e) AS (VALUES ${values})
      SELECT d.day AS day, ${totalsColumns("")}
      FROM days d LEFT JOIN usage_turns u ON u.at_ms >= d.s AND u.at_ms < d.e${acct.sql}
      GROUP BY d.day ORDER BY MIN(d.s)`,
      params,
    );
    if (rows.length !== USAGE_DAYS) throw new Error(`usage daily: ${rows.length} rows`);
    return rows.map((row) => ({ day: String(row.day), totals: readTotals(row) }));
  }).pipe(Effect.orDie);

export const byProject = (start: number, end: number, accountId?: string) =>
  Effect.gen(function* () {
    const acct = accountFilter(accountId);
    const rows = yield* query(
      `SELECT g.*, p.name AS name FROM (
        SELECT u.project_id AS projectId, ${totalsColumns("")}
        FROM usage_turns u WHERE u.at_ms >= ? AND u.at_ms < ?${acct.sql}
        GROUP BY u.project_id) g
      JOIN projects p ON p.id = g.projectId`,
      [start, end, ...acct.params],
    );
    return rows
      .map((row) => ({
        projectId: String(row.projectId),
        name: String(row.name),
        totals: readTotals(row),
      }))
      .sort(byCostThenTokens((r) => r.name || r.projectId));
  }).pipe(Effect.orDie);

export const byModel = (start: number, end: number, accountId?: string) =>
  Effect.gen(function* () {
    const acct = accountFilter(accountId);
    const rows = yield* query(
      // 100% index-only covering scan via `usage_models_at` / `usage_models_account_at` (0091 added `turn_id`).
      `SELECT u.agent AS agent, u.model AS model, ${totalsColumns("", "1", "u.turn_id")}
      FROM usage_models u
      WHERE u.at_ms >= ? AND u.at_ms < ?${acct.sql}
      GROUP BY u.agent, u.model`,
      [start, end, ...acct.params],
    );
    // A row of an agent id this build does not know (stored by another version) is left out:
    // one odd row must never fail the whole summary.
    const out = rows.flatMap((row) =>
      Option.match(decodeAgent(row.agent), {
        onNone: () => [],
        onSome: (agent: AgentIdType) => [
          { agent, model: String(row.model), totals: readTotals(row) },
        ],
      }),
    );
    return out.sort(byCostThenTokens((r) => r.model));
  }).pipe(Effect.orDie);

/**
 * The `limit` costliest threads; titles and names are joined after the LIMIT. `scope` (remote
 * access: a person's granted projects) is applied before the LIMIT, so ungranted threads never
 * take a slot.
 */
export const topThreads = (start: number, end: number, limit: number, accountId?: string, scope?: ReadonlyArray<string>, person?: string) =>
  Effect.gen(function* () {
    const acct = accountFilter(accountId);
    const scoped = scope === undefined ? { sql: "", params: [] as string[] } : { sql: " AND u.project_id IN (SELECT value FROM json_each(?))", params: [JSON.stringify(scope)] };
    // A person's: never the threads not shared with them.
    const theirs = person === undefined ? { sql: "", params: [] as string[] } : { sql: ` AND NOT EXISTS (SELECT 1 FROM threads pt WHERE pt.id = u.thread_id AND ${NOT_FOR("pt", "?")})`, params: [person] };
    const rows = yield* query(
      `SELECT g.*, t.title AS title, t.project_id AS projectId, p.name AS projectName FROM (
        SELECT u.thread_id AS threadId, ${totalsColumns("")}
        FROM usage_turns u WHERE u.at_ms >= ? AND u.at_ms < ?${acct.sql}${scoped.sql}${theirs.sql}
        GROUP BY u.thread_id
        ORDER BY COALESCE(SUM(u.cost_usd), 0) DESC, SUM(u.input_tokens) + SUM(u.output_tokens) DESC,
          u.thread_id ASC
        LIMIT ?) g
      JOIN threads t ON t.id = g.threadId
      JOIN projects p ON p.id = t.project_id`,
      [start, end, ...acct.params, ...scoped.params, ...theirs.params, limit],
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

const decodeAccountKind = Schema.decodeUnknownOption(AccountKind);

/**
 * One grouped read over `accounts` (every row, removed ones included, flagged) joined to
 * `usage_turns` (a pinned inner join): each account is one range SEARCH of the covering account
 * index (`account_id = ? AND at_ms` in range), never a scan of all history. Turns are counted once: the
 * totals count distinct turn ids, so a multi-model turn (several `usage_models` rows) cannot be
 * counted twice. An account without a turn in the range is left out. The join order is pinned
 * (`CROSS JOIN`) and so is the index (`INDEXED BY`): the server never runs ANALYZE, and without
 * statistics the planner may prefer `usage_turns_at`, which lacks `account_id`.
 * Never filtered: the breakdown is how accounts compare, whichever one the rest is filtered to.
 */
export const byAccount = (start: number, end: number) =>
  Effect.gen(function* () {
    const rows = yield* query(
      `SELECT a.id AS accountId, a.name AS name, a.kind AS kind,
        a.removed_at IS NOT NULL AS removed, ${totalsColumns("")}
      FROM accounts a CROSS JOIN usage_turns u INDEXED BY usage_turns_account_at
        ON u.account_id = a.id AND u.at_ms >= ? AND u.at_ms < ?
      GROUP BY a.id HAVING COUNT(u.turn_id) > 0`,
      [start, end],
    );
    // A kind this build does not know (stored by another version) is left out, like an unknown agent.
    return rows
      .flatMap((row) =>
        Option.match(decodeAccountKind(row.kind), {
          onNone: () => [],
          onSome: (kind) => [
            {
              accountId: String(row.accountId),
              name: String(row.name),
              kind,
              removed: num(row.removed) !== 0,
              totals: readTotals(row),
            },
          ],
        }),
      )
      .sort(byCostThenTokens((r) => r.name || r.accountId));
  }).pipe(Effect.orDie);

/**
 * P8c: the models each account's turns used in the range (account × model), for the account cards.
 * Like `byAccount` it is never filtered, and it reads each account through the covering
 * `usage_models_account_at` index (pinned the same way). A turn's id comes from its own row, so a
 * turn counts once per model it used. Unknown agents are left out, as in `byModel`.
 */
export const byAccountModel = (start: number, end: number) =>
  Effect.gen(function* () {
    const rows = yield* query(
      `SELECT a.id AS accountId, u.agent AS agent, u.model AS model, ${totalsColumns("", "1", "u.turn_id")}
      FROM accounts a CROSS JOIN usage_models u INDEXED BY usage_models_account_at
        ON u.account_id = a.id AND u.at_ms >= ? AND u.at_ms < ?
      GROUP BY a.id, u.agent, u.model`,
      [start, end],
    );
    const out = new Map<string, Array<{ agent: AgentIdType; model: string; totals: UsageTotals }>>();
    for (const row of rows) {
      const agent = decodeAgent(row.agent);
      if (Option.isNone(agent)) continue;
      const id = String(row.accountId);
      out.set(id, [...(out.get(id) ?? []), { agent: agent.value, model: String(row.model), totals: readTotals(row) }]);
    }
    for (const list of out.values()) list.sort(byCostThenTokens((r) => r.model));
    return out;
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
  FROM rate_limits WHERE account_id = ? AND "window" = ?`;

/** The account a thread runs under; the default account for a thread this read cannot find. */
const ACCOUNT_OF_THREAD = `SELECT account_id AS accountId FROM threads WHERE id = ?`;

/**
 * Stores an observation, for the account of `threadId` (one indexed read in the same
 * transaction; the default account when none is given or found). A known `resets_at` is never
 * overwritten with NULL (an observation may omit it). A known `used_pct` is kept only for the
 * same window: same status, no new reset time, and a stored reset time that has not passed;
 * otherwise it becomes NULL, so a status change never reads "Allowed · 100% used". True when
 * the stored status, percent or reset time changed, the row expired, or `observed_at` moved by
 * `OBSERVED_REFRESH_MS` or more. Also drops expired windows.
 */
export const upsertRateLimit = (
  agent: AgentIdType,
  signal: RateLimitSignal,
  observedAt: string,
  threadId?: string,
  /** UI 3: the account itself (a usage check has no thread); wins over `threadId`. */
  forAccount?: string,
  /** Authoritative `/usage` check: `null` `resetsAt` clears stale expired reset times. */
  authoritative = false,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const owner =
          forAccount !== undefined || threadId === undefined ? [] : yield* query(ACCOUNT_OF_THREAD, [threadId]);
        const accountId =
          forAccount ?? (typeof owner[0]?.accountId === "string" ? owner[0].accountId : DEFAULT_CLAUDE_ACCOUNT_ID);
        const before = yield* query(RATE_ROW, [accountId, signal.window]);
        yield* query(
          `INSERT INTO rate_limits (account_id, agent, "window", status, used_pct, resets_at, observed_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(account_id, "window") DO UPDATE SET status = excluded.status,
            used_pct = CASE
              WHEN excluded.used_pct IS NOT NULL THEN excluded.used_pct
              WHEN excluded.status = rate_limits.status
                AND (
                  excluded.resets_at IS NULL
                  OR rate_limits.resets_at IS NULL
                  OR ABS(julianday(excluded.resets_at) - julianday(rate_limits.resets_at)) * 86400 <= 5
                )
                AND (rate_limits.resets_at IS NULL OR julianday(rate_limits.resets_at) > julianday('now'))
                THEN rate_limits.used_pct
            END,
            resets_at = ${
              authoritative
                ? "excluded.resets_at"
                : "COALESCE(excluded.resets_at, CASE WHEN rate_limits.resets_at IS NOT NULL AND julianday(rate_limits.resets_at) > julianday('now') THEN rate_limits.resets_at END)"
            },
            agent = excluded.agent,
            observed_at = excluded.observed_at`,
          // `null` binds as SQL NULL.
          [
            accountId,
            agent,
            signal.window,
            signal.status,
            signal.usedPct,
            signal.resetsAt,
            observedAt,
          ],
        );
        yield* query(`DELETE FROM rate_limits WHERE ${RATE_LIMIT_EXPIRED}`, []);
        const after = yield* query(RATE_ROW, [accountId, signal.window]);
        const old = before[0];
        const now = after[0];
        if (old === undefined || now === undefined) return old !== now;
        return (
          old.status !== now.status ||
          numOrNull(old.usedPct) !== numOrNull(now.usedPct) ||
          old.resetsAt !== now.resetsAt ||
          Date.parse(String(now.observedAt)) - Date.parse(String(old.observedAt)) >=
            OBSERVED_REFRESH_MS
        );
      }),
    );
  }).pipe(Effect.orDie);

/**
 * UI 3: after a successful usage check, the account's windows the check speaks for but no longer
 * reported (`planCheckCovers`: a model-scoped window renamed or dropped, `seven_day_opus` gone)
 * are cleared, so the card does not show a stale meter until its reset. True when any was.
 */
export const dropUnreportedPlanWindows = (
  accountId: string,
  reported: ReadonlyArray<string>,
  opts?: { readonly includeModelScoped?: boolean },
) =>
  Effect.gen(function* () {
    const includeModelScoped = opts?.includeModelScoped !== false;
    const rows = yield* query(`SELECT "window" AS window FROM rate_limits WHERE account_id = ?`, [accountId]);
    const keep = new Set(reported);
    const stale = rows
      .map((r) => String(r.window))
      .filter((w) => planCheckCovers(w) && (includeModelScoped || !w.startsWith("seven_day_model:")) && !keep.has(w));
    if (stale.length === 0) return false;
    yield* query(
      `DELETE FROM rate_limits WHERE account_id = ? AND "window" IN (SELECT value FROM json_each(?))`,
      [accountId, JSON.stringify(stale)],
    );
    return true;
  }).pipe(Effect.orDie);

/** Removes stored plan rate limits for an account (used on re-login, logout, or account removal). */
export const clearAccountRateLimits = (accountId: string) =>
  query(`DELETE FROM rate_limits WHERE account_id = ?`, [accountId]).pipe(Effect.asVoid, Effect.orDie);

const decodeRateLimit = Schema.decodeUnknownOption(RateLimitStatus);

/**
 * Unexpired windows. A row whose stored status this build does not know reads as `unknown`; a
 * row that still does not decode (an unknown agent id) is left out. Never fails on a row.
 */
export const rateLimits = (accountId?: string) =>
  Effect.gen(function* () {
    const acct = accountFilter(accountId, "account_id");
    const rows = yield* query(
      `SELECT agent, account_id AS accountId, "window" AS window, status,
        used_pct AS usedPct, resets_at AS resetsAt, observed_at AS observedAt
      FROM rate_limits WHERE NOT (${RATE_LIMIT_EXPIRED})${acct.sql} ORDER BY agent, "window", account_id`,
      [...acct.params],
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
/** Fast watermark of turn-usage and account metadata rows so rate-limit-only ticks can skip heavy aggregates while account renames/removals invalidate cleanly. */
export const usageWatermark = () =>
  query(
    `SELECT COALESCE((SELECT MAX(at_ms) FROM usage_turns), 0) AS maxAt,
      (SELECT COUNT(*) FROM usage_turns) AS rowCount,
      COALESCE((SELECT GROUP_CONCAT(id || ':' || name || ':' || COALESCE(removed_at, ''), '|') FROM accounts), '') AS accts`,
    [],
  ).pipe(
    Effect.map((rows) => `${num(rows[0]?.maxAt)}:${num(rows[0]?.rowCount)}:${String(rows[0]?.accts ?? "")}`),
    Effect.orDie,
  );

/** The 7 usage aggregation reads (everything except `rateLimits`), split out so `UsageService` can cache them across rate-limit ticks. */
export const summaryCoreRows = (
  w: UsageWindows,
  range: UsageRange,
  topLimit: number,
  accountId?: string,
  scope?: ReadonlyArray<string>,
  person?: string,
) =>
  Effect.gen(function* () {
    const [start, end] = rangeBounds(w, range);
    const rows = yield* Effect.all({
      tiles: tiles(w, accountId),
      daily: daily(w, accountId),
      byProject: byProject(start, end, accountId),
      byModel: byModel(start, end, accountId),
      topThreads: topThreads(start, end, topLimit, accountId, scope, person),
      byAccount: byAccount(start, end),
      accountModels: byAccountModel(start, end),
    });
    const { accountModels, ...rest } = rows;
    return {
      ...rest,
      byAccount: rest.byAccount.map((a) => ({ ...a, models: accountModels.get(a.accountId) ?? [] })),
    };
  });

export const summaryRows = (
  w: UsageWindows,
  range: UsageRange,
  topLimit: number,
  accountId?: string,
  scope?: ReadonlyArray<string>,
  person?: string,
) =>
  Effect.all({
    core: summaryCoreRows(w, range, topLimit, accountId, scope, person),
    rateLimits: rateLimits(accountId),
  }).pipe(Effect.map(({ core, rateLimits: rl }) => ({ ...core, rateLimits: rl }))) satisfies Effect.Effect<
    Omit<UsageSummary, "timeZone" | "endDay" | "range" | "queryMs" | "computing">,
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

export const backfillCleanup = () =>
  query(USAGE_BACKFILL_CLEANUP, []).pipe(Effect.asVoid, Effect.orDie);
