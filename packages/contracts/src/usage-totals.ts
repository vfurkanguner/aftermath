import { Schema } from "effect";

/*
 * The usage shapes that `events.ts` and `domain.ts` embed. They live apart from `usage.ts`
 * because `usage.ts` imports `domain.ts` (AgentId), and `domain.ts` embeds `UsageTotals`:
 * keeping them here avoids an import cycle. Browser-safe: Schema only. `usage.ts` re-exports all.
 */

/** Days in the daily chart, ending on `endDay`. */
export const USAGE_DAYS = 30;
/** Rows in the top-threads list. */
export const USAGE_TOP_THREADS = 10;
/**
 * `WatchUsage` sampling window: a change waits this long for more, then one summary covers them
 * all. At most one summary per window while changes keep coming, so updates never starve.
 */
export const USAGE_NOTIFY_COALESCE_MS = 250;
export const USAGE_RANGES = ["today", "7d", "30d"] as const;

/** Duplicates `NonNegativeInt` on purpose: importing `domain.ts` here would create an import cycle. */
/** A finite, non-negative cost in USD. */
export const CostUsd = Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0));
/** Longest model id or rate-limit window name accepted; guards against a wrong field being forwarded. */
export const NAME_MAX = 128;
export const BoundedName = Schema.String.check(Schema.isMaxLength(NAME_MAX));

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** One model's tokens and cost. `inputTokens` is the whole prompt: uncached + cache read + cache write. */
export const UsageModelRow = Schema.Struct({
  model: BoundedName,
  inputTokens: Count,
  outputTokens: Count,
  cacheReadTokens: Count,
  cacheCreationTokens: Count,
  costUsd: Schema.NullOr(CostUsd),
});
export type UsageModelRow = typeof UsageModelRow.Type;

/** The running totals an agent reported for a session; the next turn's baseline. */
export const UsageSnapshot = Schema.Struct({
  sessionId: Schema.String,
  costUsd: Schema.NullOr(CostUsd),
  models: Schema.Array(UsageModelRow),
});
export type UsageSnapshot = typeof UsageSnapshot.Type;

/**
 * Totals over a set of usage rows. tokens = inputTokens + outputTokens. `cacheHitRatio` is
 * Σ cacheReadTokens / Σ inputTokens over rows with a known cache split (`cacheKnownInputTokens`
 * is that denominator), `null` when there are none. `costUsd` is Σ over rows with a known cost,
 * `null` when every row is unknown; `unknownCostTurns` > 0 makes it partial.
 */
export const UsageTotals = Schema.Struct({
  turns: Count,
  inputTokens: Count,
  outputTokens: Count,
  cacheReadTokens: Count,
  cacheKnownInputTokens: Count,
  costUsd: Schema.NullOr(CostUsd),
  unknownCostTurns: Count,
  cacheHitRatio: Schema.NullOr(Schema.Number),
});
export type UsageTotals = typeof UsageTotals.Type;
