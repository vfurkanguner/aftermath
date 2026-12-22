import {
  MODEL_WINDOW_PREFIX,
  NAME_MAX,
  PLAN_CHECK_WINDOWS,
  type PlanUsageReport,
  type PlanUsageWindow,
  clampPct,
} from "@aftermath/contracts";

/*
 * UI 3: the SDK's `/usage` data (`Query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET`)
 * mapped to a `PlanUsageReport`. The API is experimental, so the answer is read as `unknown` and
 * every field is checked: a field that is missing or of another shape is left out, never guessed.
 */

/** The plain windows of `rate_limits`, in the names the rate-limit events use. */
const PLAIN_WINDOWS = PLAN_CHECK_WINDOWS;
/** A cent amount is this many minor units per major unit. */
const MINOR_PER_MAJOR = 100;

const record = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const iso = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const ms = Date.parse(v);
  // Truncate sub-second milliseconds so `/api/oauth/usage` timestamps match turn `rate_limit_event`
  // epoch-second timestamps (`.000Z`) consistently.
  return Number.isNaN(ms) ? null : new Date(Math.floor(ms / 1000) * 1000).toISOString();
};

const windowOf = (name: string, v: unknown): PlanUsageWindow | null => {
  const w = record(v);
  if (w === null) return null;
  const usedPct = clampPct(num(w.utilization));
  const resetsAt = iso(w.resets_at);
  // A window with neither a percentage nor a reset time says nothing.
  if (usedPct === null && resetsAt === null) return null;
  return { window: name.slice(0, NAME_MAX), usedPct, resetsAt };
};

/**
 * ASSUMPTION (the SDK states no unit): `monthly_limit` and `used_credits` are cents, as the
 * claude.ai usage endpoint reports them; shown as dollars.
 */
const toMajor = (v: unknown): number | null => {
  const n = num(v);
  return n === null || n < 0 ? null : n / MINOR_PER_MAJOR;
};

export const planUsageFromSdk = (answer: unknown): PlanUsageReport => {
  const a = record(answer);
  const limits = record(a?.rate_limits);
  if (a === null || a.rate_limits_available !== true || limits === null) {
    return { available: false, windows: [], extraUsage: null };
  }
  const windows: PlanUsageWindow[] = [];
  for (const name of PLAIN_WINDOWS) {
    const w = windowOf(name, limits[name]);
    if (w !== null) windows.push(w);
  }
  const modelScopedKnown = Array.isArray(limits.model_scoped);
  if (modelScopedKnown) {
    for (const entry of limits.model_scoped as unknown[]) {
      const e = record(entry);
      const label = typeof e?.display_name === "string" ? e.display_name.trim() : "";
      if (label === "") continue;
      const w = windowOf(`${MODEL_WINDOW_PREFIX}${label}`, e);
      if (w !== null) windows.push(w);
    }
  }
  const extra = record(limits.extra_usage);
  const extraUsage =
    extra === null || typeof extra.is_enabled !== "boolean"
      ? null
      : {
          enabled: extra.is_enabled,
          spent: toMajor(extra.used_credits),
          limit: toMajor(extra.monthly_limit),
          currency: typeof extra.currency === "string" && /^[A-Z]{3}$/.test(extra.currency) ? extra.currency : "USD",
        };
  return {
    available: true,
    windows,
    ...(windows.length > 0 && !modelScopedKnown ? { modelScopedKnown: false } : {}),
    extraUsage,
  };
};
