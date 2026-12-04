import { accountLabel, type RateLimitStatus } from "@aftermath/contracts";
import { useAccounts } from "@/data/accounts";
import { formatResetTime, useMinuteNow } from "@/data/usage";
import { Meter } from "./stat-tile";

const WINDOW_LABEL: Readonly<Record<string, string>> = {
  five_hour: "5-hour",
  seven_day: "Weekly",
  seven_day_opus: "Weekly · Opus",
  seven_day_sonnet: "Weekly · Sonnet",
  seven_day_overage_included: "Weekly (incl. extra)",
  overage: "Extra usage",
  unknown: "Plan limit",
};

const STATUS_FILL: Readonly<Record<RateLimitStatus["status"], string>> = {
  allowed: "bg-text",
  warning: "bg-warn",
  rejected: "bg-danger",
  unknown: "bg-text",
};

const STATUS_WORD: Readonly<Record<RateLimitStatus["status"], string>> = {
  allowed: "Allowed",
  warning: "Warning",
  rejected: "Rejected",
  unknown: "Unknown",
};

const PCT_MAX = 100;
const REMOVED_ACCOUNT = "Removed account";
const labelOf = (account: Parameters<typeof accountLabel>[0] | undefined): string | undefined =>
  account === undefined ? undefined : accountLabel(account);
const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
const UNITS: ReadonlyArray<readonly [Intl.RelativeTimeFormatUnit, number]> = [
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
  ["second", 1000],
];

/**
 * `observedAt` relative to now: `5 minutes ago`, `now`. `now` is the minute ticker's, so an
 * observation that arrived since its last tick is newer than it: that reads `now`, never `in 21 seconds`.
 */
const ago = (iso: string, now: number): string => {
  const diff = Math.min(0, Date.parse(iso) - now);
  if (Number.isNaN(diff)) return "";
  for (const [unit, ms] of UNITS) {
    if (Math.abs(diff) >= ms || unit === "second") return relative.format(Math.round(diff / ms), unit);
  }
  return "";
};

function RateLimitRow({ limit, now }: { limit: RateLimitStatus; now: number }) {
  const label = WINDOW_LABEL[limit.window] ?? limit.window;
  const resetsAt = limit.resetsAt === null ? Number.NaN : Date.parse(limit.resetsAt);
  const passed = !Number.isNaN(resetsAt) && resetsAt <= now;
  const reset = Number.isNaN(resetsAt)
    ? null
    : passed
      ? "Reset since last update"
      : `Resets ${formatResetTime(resetsAt)}`;
  // A window whose reset has passed says nothing about now: Unknown, with an empty meter.
  const status: RateLimitStatus["status"] = passed ? "unknown" : limit.status;
  const usedPct = passed ? null : limit.usedPct;
  const used = usedPct === null ? STATUS_WORD[status] : `${Math.round(usedPct)}% used`;
  return (
    <div
      data-testid="usage-rate-limit"
      data-window={limit.window}
      data-status={status}
      className="flex flex-col gap-1.5"
    >
      <div className="flex items-baseline justify-between gap-3 text-[13px]">
        <span className="text-text">{label}</span>
        <span className="text-text tabular-nums">{used}</span>
      </div>
      <Meter
        ratio={usedPct === null ? null : usedPct / PCT_MAX}
        label={`${label} limit used`}
        className={STATUS_FILL[status]}
      />
      <div className="flex justify-between gap-3 text-xs text-text-muted">
        <span>{reset ?? ""}</span>
        <span>{`as of ${ago(limit.observedAt, now)}`}</span>
      </div>
    </div>
  );
}

/**
 * One row per plan window, as fresh as the last Claude turn. Nothing when there are none.
 * Relative times re-render once a minute while the panel is visible (`useMinuteNow`), so a
 * passed reset turns into `Reset since last update` without a new summary.
 */
export function RateLimits({
  limits,
  visible,
  accountNames,
}: {
  limits: ReadonlyArray<RateLimitStatus>;
  visible: boolean;
  /** Account id to display name (removed accounts included). */
  accountNames: ReadonlyMap<string, string>;
}) {
  const now = useMinuteNow(visible && limits.length > 0);
  // A live account is named from the live list even with no usage in range; removed or unknown ones fall back.
  const live = useAccounts();
  if (limits.length === 0) return null;
  const groups = new Map<string, RateLimitStatus[]>();
  for (const l of limits) groups.set(l.accountId, [...(groups.get(l.accountId) ?? []), l]);
  return (
    <div
      data-testid="usage-rate-limits"
      className="flex flex-col gap-4 rounded-xl border border-border bg-surface px-4 py-3"
    >
      <div className="text-xs text-text-muted">Plan limits</div>
      {[...groups].map(([accountId, rows]) => (
        <div key={accountId} data-testid={`rate-limits-account-${accountId}`} className="flex flex-col gap-3">
          <div className="text-[13px] font-medium text-text">{labelOf(live?.find((a) => a.id === accountId)) ?? accountNames.get(accountId) ?? REMOVED_ACCOUNT}</div>
          {rows.map((l) => (
            <RateLimitRow key={`${l.agent}:${l.window}`} limit={l} now={now} />
          ))}
        </div>
      ))}
    </div>
  );
}
