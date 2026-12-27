import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { AccountKind } from "./accounts.js";
import { AgentId } from "./domain.js";
import { DbError } from "./errors.js";
import { BoundedName, USAGE_RANGES, UsageTotals } from "./usage-totals.js";

export * from "./usage-totals.js";

/*
 * Usage: the summary the panel shows and the RPCs that serve it. Browser-safe: Schema and RPC
 * definitions only. Usage data comes only from Aftermath's own agent event streams.
 */

/** A calendar day, `YYYY-MM-DD`, in the caller's time zone. */
export const DayString = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
export type DayString = typeof DayString.Type;

export const UsageRange = Schema.Literals(USAGE_RANGES);
export type UsageRange = typeof UsageRange.Type;

/**
 * Known values: `five_hour`, `seven_day`, `seven_day_opus`, `seven_day_sonnet`,
 * `seven_day_overage_included`, `overage`. An unknown one is rendered raw.
 */
export const RateLimitWindow = BoundedName;
export type RateLimitWindow = typeof RateLimitWindow.Type;

export const RateLimitStatus = Schema.Struct({
  agent: AgentId,
  /** The account the window belongs to (phase 9): rate limits are per login. */
  accountId: Schema.String,
  window: RateLimitWindow,
  /** `unknown` is what the adapter maps any status string it does not recognise to. */
  status: Schema.Literals(["allowed", "warning", "rejected", "unknown"]),
  /**
   * ASSUMPTION, verified by the opt-in live spec: percent 0 to 100 (the SDK states no unit).
   * The adapter normalises and clamps with `clampPct`.
   */
  usedPct: Schema.NullOr(Schema.Number),
  /** ASSUMPTION, verified by the opt-in live spec: ISO 8601 UTC (the SDK states no epoch unit). */
  resetsAt: Schema.NullOr(Schema.String),
  observedAt: Schema.String,
});
export type RateLimitStatus = typeof RateLimitStatus.Type;

/**
 * UI 3: a model's own weekly window from a usage check (`model_scoped`), stored as this prefix
 * plus the server's display name for the bucket (`seven_day_model:Fable`).
 */
export const MODEL_WINDOW_PREFIX = "seven_day_model:";
/** The same for a 5-hour window of one model group (Antigravity meters Claude and GPT apart from Gemini). */
export const FIVE_HOUR_MODEL_WINDOW_PREFIX = "five_hour_model:";

/**
 * The plain windows a usage check reports (in the names the rate-limit events use). With the
 * model-scoped ones, the windows a successful check speaks for: one it leaves out is no longer
 * current and is cleared. A turn's other windows (`overage`, …) are left alone.
 */
export const PLAN_CHECK_WINDOWS = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"] as const;
export const planCheckCovers = (window: string): boolean =>
  (PLAN_CHECK_WINDOWS as ReadonlyArray<string>).includes(window) ||
  window.startsWith(MODEL_WINDOW_PREFIX) ||
  window.startsWith(FIVE_HOUR_MODEL_WINDOW_PREFIX);

/**
 * UI 3: an account's extra usage this month (spend beyond the plan, billed monthly), as the last
 * usage check reported it. Pro/Max plans have no monthly quota: this is the only monthly figure.
 * Amounts are in `currency` major units (dollars), `null` when not reported.
 */
export const ExtraUsage = Schema.Struct({
  accountId: Schema.String,
  enabled: Schema.Boolean,
  spent: Schema.NullOr(Schema.Number),
  limit: Schema.NullOr(Schema.Number),
  /** ISO 4217, `USD` when not reported. */
  currency: Schema.String,
  observedAt: Schema.String,
});
export type ExtraUsage = typeof ExtraUsage.Type;

/** UI 3: what the "Plan left" cards and the sidebar chip read, without the usage totals. */
export const PlanLimits = Schema.Struct({
  rateLimits: Schema.Array(RateLimitStatus),
  extraUsage: Schema.Array(ExtraUsage),
});
export type PlanLimits = typeof PlanLimits.Type;

/**
 * `available` false: plan limits do not apply to this login (an API key, Bedrock, Vertex) or
 * the agent cannot check without a turn. `windows`: plan windows the check stored.
 */
export const PlanCheckResult = Schema.Struct({
  available: Schema.Boolean,
  windows: Schema.Int,
});
export type PlanCheckResult = typeof PlanCheckResult.Type;

/** The usage check failed: the CLI did not start, timed out, or the account is unusable. */
export class PlanCheckFailed extends Schema.TaggedError<PlanCheckFailed>()("PlanCheckFailed", {
  message: Schema.String,
}) {}

/**
 * The three lists cover `range`. Each is sorted by known cost descending, then tokens
 * descending, then name or id ascending. `daily` has exactly `USAGE_DAYS` entries, oldest
 * first, the last one `endDay`. `queryMs` is the server's own measurement.
 */
export const UsageSummary = Schema.Struct({
  timeZone: Schema.String,
  endDay: DayString,
  range: UsageRange,
  tiles: Schema.Struct({ today: UsageTotals, last7: UsageTotals, last30: UsageTotals }),
  daily: Schema.Array(Schema.Struct({ day: DayString, totals: UsageTotals })),
  byProject: Schema.Array(
    Schema.Struct({ projectId: Schema.String, name: Schema.String, totals: UsageTotals }),
  ),
  byModel: Schema.Array(Schema.Struct({ agent: AgentId, model: BoundedName, totals: UsageTotals })),
  /** At most `USAGE_TOP_THREADS`. */
  topThreads: Schema.Array(
    Schema.Struct({
      threadId: Schema.String,
      projectId: Schema.String,
      title: Schema.String,
      projectName: Schema.String,
      totals: UsageTotals,
    }),
  ),
  rateLimits: Schema.Array(RateLimitStatus),
  /** UI 3: extra usage per account, from the last usage check (memory only, so empty after a restart). */
  extraUsage: Schema.optionalKey(Schema.Array(ExtraUsage)),
  /**
   * Per account (phase 9), sorted as the other lists; `removed` accounts keep their history.
   * Always unfiltered: with `accountId` set it still lists every account so they can be
   * compared, so it does not reconcile with the filtered totals above.
   */
  byAccount: Schema.Array(
    Schema.Struct({
      accountId: Schema.String,
      name: Schema.String,
      kind: AccountKind,
      removed: Schema.Boolean,
      totals: UsageTotals,
      /** P8c: the models this account's turns used in `range` (account × model), sorted as the lists. */
      models: Schema.optionalKey(Schema.Array(Schema.Struct({ agent: AgentId, model: BoundedName, totals: UsageTotals }))),
    }),
  ),
  queryMs: Schema.Number,
  /**
   * Present and true while usage stored before this version is still being projected (a
   * one-time back-fill after an upgrade, in the background): every total may still grow.
   */
  computing: Schema.optionalKey(Schema.Boolean),
  /**
   * Present and true when that back-fill stopped on a database error: totals miss the usage
   * still queued (it is retried on the next start), so they are partial, not final.
   */
  partial: Schema.optionalKey(Schema.Boolean),
});
export type UsageSummary = typeof UsageSummary.Type;

/** `timeZone` is not an IANA zone this runtime knows. */
export class InvalidTimeZone extends Schema.TaggedError<InvalidTimeZone>()("InvalidTimeZone", {
  timeZone: Schema.String,
}) {}

const SummaryPayload = {
  timeZone: Schema.String,
  endDay: DayString,
  range: UsageRange,
  /** Phase 9: only this account's usage; every account when absent. */
  accountId: Schema.optionalKey(Schema.String),
};
const SummaryError = Schema.Union([InvalidTimeZone, DbError]);

export const UsageRpcs = RpcGroup.make(
  Rpc.make("GetUsageSummary", {
    payload: SummaryPayload,
    success: UsageSummary,
    error: SummaryError,
  }),
  /**
   * Emits on subscribe, then after usage or rate-limit changes: at most one summary per
   * `USAGE_NOTIFY_COALESCE_MS`, and the last change of a burst is always included. Never polls.
   */
  Rpc.make("WatchUsage", {
    payload: SummaryPayload,
    success: UsageSummary,
    error: SummaryError,
    stream: true,
  }),
  /**
   * UI 3: the plan windows and extra usage of every account, on subscribe and after each change
   * (coalesced like `WatchUsage`). Light: no usage totals. The sidebar's Usage chip reads it.
   */
  Rpc.make("WatchPlanLimits", {
    payload: {},
    success: PlanLimits,
    error: DbError,
    stream: true,
  }),
  /**
   * UI 3: asks the agent for the account's plan limits without a turn (Claude: the SDK's
   * experimental usage request, which starts the CLI but sends no message) and stores them.
   * Watchers then get the new windows.
   */
  Rpc.make("CheckPlanUsage", {
    payload: { accountId: Schema.String },
    success: PlanCheckResult,
    error: Schema.Union([PlanCheckFailed, DbError]),
  }),
);
