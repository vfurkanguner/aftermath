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

/** True when `current` is smaller than `base` in any field: the transcript lost its totals. */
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

export const differenceUsage = (
  current: UsageSnapshot,
  baseline: UsageSnapshot | null,
  resumed: boolean,
  fallback: UsageFallback,
): UsageDifference => {
  if (!resumed) return asTurn(current);
  if (baseline === null) {
    return {
      models: [{ model: primaryModel(current.models), ...fallback, costUsd: null }],
      costUsd: null,
      costKnown: false,
    };
  }
  if (baseline.sessionId !== current.sessionId) return asTurn(current);
  if (regressed(current, baseline)) return asTurn(current);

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
