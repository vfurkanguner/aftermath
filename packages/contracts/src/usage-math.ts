import type { UsageModelRow, UsageSnapshot } from "./usage-totals.js";

/*
 * The one place the cumulative-to-per-turn rule lives. The SDK's totals are running totals of a
 * whole `query()`; a resumed session starts from the totals its transcript saved, so a turn's own
 * usage is the difference against the previous turn's snapshot. Pure and browser-safe.
 */

export interface UsageFallback {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
}

/**
 * Invariants callers must handle: `models` may be empty while `costUsd > 0` (every row was
 * zero); `primaryModel([])` is `""`; a turn's `costUsd` can be known while a row's is `null`,
 * and the rows' costs need not sum to the turn cost. `costKnown` is always
 * `costUsd !== null`; it is kept as a named convenience for callers.
 */
export interface UsageDifference {
  readonly models: UsageModelRow[];
  readonly costUsd: number | null;
  readonly costKnown: boolean;
}

/** The row with the most output tokens, ties broken by model id ascending. */
export const primaryModel = (rows: ReadonlyArray<UsageModelRow>): string => {
  let best: UsageModelRow | undefined;
  for (const r of rows) {
    if (
      best === undefined ||
      r.outputTokens > best.outputTokens ||
      (r.outputTokens === best.outputTokens && r.model < best.model)
    ) {
      best = r;
    }
  }
  return best?.model ?? "";
};

const isZero = (r: UsageModelRow): boolean =>
  r.inputTokens === 0 &&
  r.outputTokens === 0 &&
  r.cacheReadTokens === 0 &&
  r.cacheCreationTokens === 0 &&
  (r.costUsd === null || r.costUsd === 0);

const asTurn = (current: UsageSnapshot): UsageDifference => ({
  models: current.models.filter((r) => !isZero(r)).map((r) => ({ ...r })),
  costUsd: current.costUsd,
  costKnown: current.costUsd !== null,
});

/**
 * True when `current` is smaller than `base` in any field.
 * Limits (each undercounts, never double counts):
 * - a `/clear` that regrows past the old totals before the next snapshot cannot be seen;
 * - a resume whose transcript saved no totals restarts from zero; if this turn's totals then
 *   exceed the baseline in every field, the turn is undercounted by the baseline.
 * An interrupted turn may emit no usage; the next turn's delta then absorbs it, which is correct.
 */
const regressed = (current: UsageSnapshot, base: UsageSnapshot): boolean => {
  if (current.costUsd !== null && base.costUsd !== null && current.costUsd < base.costUsd) return true;
  const now = new Map(current.models.map((m) => [m.model, m]));
  for (const b of base.models) {
    const c = now.get(b.model);
    if (c === undefined) return true;
    if (
      c.inputTokens < b.inputTokens ||
      c.outputTokens < b.outputTokens ||
      c.cacheReadTokens < b.cacheReadTokens ||
      c.cacheCreationTokens < b.cacheCreationTokens ||
      (c.costUsd !== null && b.costUsd !== null && c.costUsd < b.costUsd)
    ) {
      return true;
    }
  }
  return false;
};

const sub = (a: number | null, b: number | null): number | null =>
  a === null || b === null ? null : a - b;

/**
 * The turn's tokens when the totals dropped without a clear restart: each row's deltas clamped
 * to >= 0, every cost unknown. The history is never billed twice (ruling I2).
 */
const clampedTurn = (current: UsageSnapshot, base: UsageSnapshot): UsageDifference => {
  const before = new Map(base.models.map((m) => [m.model, m]));
  const pos = (a: number, b: number | undefined): number => Math.max(0, a - (b ?? 0));
  const models: UsageModelRow[] = [];
  for (const c of current.models) {
    const b = before.get(c.model);
    const row: UsageModelRow = {
      model: c.model,
      inputTokens: pos(c.inputTokens, b?.inputTokens),
      outputTokens: pos(c.outputTokens, b?.outputTokens),
      cacheReadTokens: pos(c.cacheReadTokens, b?.cacheReadTokens),
      cacheCreationTokens: pos(c.cacheCreationTokens, b?.cacheCreationTokens),
      costUsd: null,
    };
    if (!isZero(row)) models.push(row);
  }
  return { models, costUsd: null, costKnown: false };
};

/**
 * The turn's own usage from the session's running totals.
 * - Not resumed, a different session id, or `reset` (the conversation was cleared during this
 *   turn, e.g. `/clear`): a clear restart, so the totals ARE the turn.
 * - Resumed without a baseline: the main-loop `fallback`, cost unknown.
 * - Any other drop below the baseline (ruling I2): not trusted as a restart. Token deltas are
 *   clamped to >= 0 and the cost is unknown, so history is never billed twice.
 * - Otherwise: the per-model and total differences.
 */
export const differenceUsage = (
  current: UsageSnapshot,
  baseline: UsageSnapshot | null,
  resumed: boolean,
  fallback: UsageFallback,
  reset = false,
): UsageDifference => {
  if (!resumed || reset) return asTurn(current);
  if (baseline === null) {
    return {
      models: [{ model: primaryModel(current.models), ...fallback, costUsd: null }],
      costUsd: null,
      costKnown: false,
    };
  }
  if (baseline.sessionId !== current.sessionId) return asTurn(current);
  if (regressed(current, baseline)) return clampedTurn(current, baseline);

  const before = new Map(baseline.models.map((m) => [m.model, m]));
  const models: UsageModelRow[] = [];
  for (const c of current.models) {
    const b = before.get(c.model);
    const row: UsageModelRow =
      b === undefined
        ? { ...c }
        : {
            model: c.model,
            inputTokens: c.inputTokens - b.inputTokens,
            outputTokens: c.outputTokens - b.outputTokens,
            cacheReadTokens: c.cacheReadTokens - b.cacheReadTokens,
            cacheCreationTokens: c.cacheCreationTokens - b.cacheCreationTokens,
            costUsd: sub(c.costUsd, b.costUsd),
          };
    if (!isZero(row)) models.push(row);
  }
  const costUsd = sub(current.costUsd, baseline.costUsd);
  return { models, costUsd, costKnown: costUsd !== null };
};

/** Clamps a reported percentage into 0 to 100; non-finite becomes `null`. */
export const clampPct = (n: number | null): number | null =>
  n === null || !Number.isFinite(n) ? null : Math.min(100, Math.max(0, n));

const RATE_STATUSES = ["allowed", "warning", "rejected"] as const;
/** Maps any status string the SDK sends to the closed set; unrecognised becomes `unknown`. */
export const normalizeRateStatus = (s: string): "allowed" | "warning" | "rejected" | "unknown" =>
  (RATE_STATUSES as readonly string[]).includes(s) ? (s as (typeof RATE_STATUSES)[number]) : "unknown";
