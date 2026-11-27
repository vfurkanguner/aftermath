import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { AgentId } from "./domain.js";
import { DbError } from "./errors.js";
import { USAGE_RANGES, UsageTotals } from "./usage-totals.js";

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
export const RateLimitWindow = Schema.String;
export type RateLimitWindow = typeof RateLimitWindow.Type;

export const RateLimitStatus = Schema.Struct({
  agent: AgentId,
  window: RateLimitWindow,
  status: Schema.Literals(["allowed", "warning", "rejected"]),
  /** 0 to 100. */
  usedPct: Schema.NullOr(Schema.Number),
  /** ISO timestamp. */
  resetsAt: Schema.NullOr(Schema.String),
  observedAt: Schema.String,
});
export type RateLimitStatus = typeof RateLimitStatus.Type;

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
  byModel: Schema.Array(
    Schema.Struct({ agent: AgentId, model: Schema.String, totals: UsageTotals }),
  ),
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
  queryMs: Schema.Number,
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
};
const SummaryError = Schema.Union([InvalidTimeZone, DbError]);

export const UsageRpcs = RpcGroup.make(
  Rpc.make("GetUsageSummary", {
    payload: SummaryPayload,
    success: UsageSummary,
    error: SummaryError,
  }),
  /**
   * Emits on subscribe, then after each usage or rate-limit change, coalesced by
   * `USAGE_NOTIFY_COALESCE_MS` on the trailing edge. Never polls.
   */
  Rpc.make("WatchUsage", {
    payload: SummaryPayload,
    success: UsageSummary,
    error: SummaryError,
    stream: true,
  }),
);
