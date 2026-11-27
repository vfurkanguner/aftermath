/* Number formats for usage. Pure, no React; used everywhere and nowhere re-implemented. */

const KILO = 1000;
const MEGA_FROM = 999_950;
const MEGA = 1e6;
const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60_000;
/** Below this `toFixed(1)` still shows under 60.0s. */
const SECONDS_CUTOFF_MS = 59_950;
const COST_FLOOR = 0.005;
const NONE = "—";

const dropZero = (s: string): string => (s.endsWith(".0") ? s.slice(0, -2) : s);

const exactInt = new Intl.NumberFormat("en-US");
const money = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const moneyExact = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});
const dayLabel = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

export const formatTokens = (n: number): string => {
  if (n < KILO) return String(n);
  if (n < MEGA_FROM) return `${dropZero((n / KILO).toFixed(1))}k`;
  return `${dropZero((n / MEGA).toFixed(1))}M`;
};

export const formatTokensExact = (n: number): string => exactInt.format(n);

export const formatCost = (usd: number | null, partial = false): string => {
  if (usd === null) return NONE;
  const text = usd === 0 ? "$0.00" : usd < COST_FLOOR ? "<$0.01" : money.format(usd);
  return partial ? `≥ ${text}` : text;
};

export const formatCostExact = (usd: number | null): string =>
  usd === null ? NONE : moneyExact.format(usd);

export const formatPct = (ratio: number | null): string =>
  ratio === null ? NONE : `${Math.round(ratio * 100)}%`;

export const formatDuration = (ms: number | null): string => {
  if (ms === null) return "";
  if (ms < MS_PER_SECOND) return `${ms} ms`;
  if (ms < SECONDS_CUTOFF_MS) return `${(ms / MS_PER_SECOND).toFixed(1)}s`;
  const total = Math.max(60, Math.floor(ms / MS_PER_SECOND));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}m ${String(s).padStart(2, "0")}s`;
};

/** UTC is deliberate: a date-only label never shifts with the viewer's zone. */
export const formatDay = (day: string): string => dayLabel.format(new Date(`${day}T00:00:00Z`));
