import { type ExtraUsage, FIVE_HOUR_MODEL_WINDOW_PREFIX, MODEL_WINDOW_PREFIX, type RateLimitStatus } from "@aftermath/contracts";
import type { StatusTone } from "@/components/ui/status";

/*
 * UI 3: "Plan left", pure. Claude reports plan limits as windows (5-hour, weekly, weekly per
 * model), each a share used and a reset time. The panel shows what is LEFT. Pro/Max plans have
 * no monthly quota: the only monthly figure is extra usage, and only when it was reported.
 */

const PCT_MAX = 100;
/** More than this much left is fine. */
export const LEFT_OK_ABOVE = 50;
/** Less than this much left is nearly gone; from here up to `LEFT_OK_ABOVE` is a warning. */
export const LEFT_LOW_BELOW = 20;

/**
 * The share left, 0 to 100: 100 minus the share used rounded, so the two always add up to 100
 * (81.5 % used reads 82 % used, 18 % left). `null` when the share used is not known.
 */
export const leftPct = (usedPct: number | null): number | null =>
  usedPct === null || !Number.isFinite(usedPct) ? null : PCT_MAX - Math.round(Math.min(PCT_MAX, Math.max(0, usedPct)));

/** success above 50 % left, warning from 20 % to 50 %, danger below 20 %; neutral when unknown. */
export const leftTone = (left: number | null): StatusTone =>
  left === null ? "neutral" : left > LEFT_OK_ABOVE ? "success" : left >= LEFT_LOW_BELOW ? "warning" : "danger";

/** A plan as it is written: "Max" for `max`; `null` when not known. */
export const planName = (plan: string | null | undefined): string | null =>
  plan === null || plan === undefined || plan === "" ? null : plan.charAt(0).toUpperCase() + plan.slice(1);

const WINDOW_LABEL: Readonly<Record<string, string>> = {
  five_hour: "5-hour",
  seven_day: "Weekly",
  seven_day_opus: "Weekly · Opus",
  seven_day_sonnet: "Weekly · Sonnet",
  seven_day_overage_included: "Weekly (incl. extra)",
  overage: "Extra usage",
  unknown: "Plan limit",
};

export const windowLabel = (window: string): string =>
  WINDOW_LABEL[window] ??
  (window.startsWith(MODEL_WINDOW_PREFIX)
    ? `Weekly · ${window.slice(MODEL_WINDOW_PREFIX.length)}`
    : window.startsWith(FIVE_HOUR_MODEL_WINDOW_PREFIX)
      ? `5-hour · ${window.slice(FIVE_HOUR_MODEL_WINDOW_PREFIX.length)}`
      : window);

/** A 5-hour window: the account's, or one model group's. */
const isFiveHour = (window: string): boolean => window === "five_hour" || window.startsWith(FIVE_HOUR_MODEL_WINDOW_PREFIX);

/** Weekly first, then the per-model weekly windows, then the rest; the 5-hour window last. */
const rank = (window: string): number =>
  window === "seven_day"
    ? 0
    : window === "seven_day_opus" || window === "seven_day_sonnet" || window.startsWith(MODEL_WINDOW_PREFIX)
      ? 1
      : window === "seven_day_overage_included"
        ? 2
        : isFiveHour(window)
          ? 4
          : 3;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const weekdayTime = new Intl.DateTimeFormat("en-GB", { weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false });

/**
 * When a window resets, in words: `resets in 2 h 10 m` within a day (`in 45 m`, `in 3 h`, `in
 * under a minute`), else the weekday and the 24-hour time in the owner's zone (`resets Mon 09:00`).
 * `null` without a reset time.
 */
export const resetText = (resetsAtMs: number | null, now: number): string | null => {
  if (resetsAtMs === null || Number.isNaN(resetsAtMs)) return null;
  const ms = resetsAtMs - now;
  if (ms <= 0) return "Reset since last update";
  if (ms >= DAY) return `resets ${weekdayTime.format(resetsAtMs).replace(",", "")}`;
  // The nearest minute: a reset 2 h 10 m away, read a few ms later, still says 2 h 10 m.
  const total = Math.round(ms / MINUTE);
  if (total < 1) return "resets in under a minute";
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `resets in ${[h > 0 ? `${h} h` : "", m > 0 ? `${m} m` : ""].filter((s) => s !== "").join(" ")}`;
};

export interface PlanWindowView {
  readonly window: string;
  readonly label: string;
  /** `unknown` once the reset has passed: the stored share says nothing about now. */
  readonly status: RateLimitStatus["status"];
  readonly left: number | null;
  readonly tone: StatusTone;
  readonly reset: string | null;
  /** When it resets, in epoch ms; `null` when not reported or already past. */
  readonly resetsAt: number | null;
  /** When it runs out at the pace so far, if that is before the reset and it is getting low. */
  readonly runsOut: number | null;
  readonly observedAt: string;
}

/** How long a window lasts; `null` where Claude and Codex do not say. */
const windowLength = (window: string): number | null =>
  isFiveHour(window) ? 5 * HOUR : window.startsWith("seven_day") || window.startsWith(MODEL_WINDOW_PREFIX) ? 7 * DAY : null;

/** Less of a window than this has passed: its pace says nothing yet. */
const PACE_FROM = 0.05;

/** When the window runs out if it goes on being used as it was up to the last reading; `null` when the reset comes first. */
export const runsOutAt = (limit: RateLimitStatus): number | null => {
  const length = windowLength(limit.window);
  const [resetsAt, seen] = [Date.parse(limit.resetsAt ?? ""), Date.parse(limit.observedAt)];
  if (length === null || limit.usedPct === null || limit.usedPct <= 0 || Number.isNaN(resetsAt) || Number.isNaN(seen)) return null;
  const start = resetsAt - length;
  const passed = seen - start;
  if (passed < length * PACE_FROM) return null;
  const at = start + (passed * PCT_MAX) / limit.usedPct;
  return at < resetsAt ? at : null;
};

const weekdayLong = new Intl.DateTimeFormat("en-GB", { weekday: "long", hour: "2-digit", minute: "2-digit", hour12: false });
const weekdayShort = new Intl.DateTimeFormat("en-GB", { weekday: "short" });
const inWords = (at: number, now: number, day: (at: number) => string): string => (at - now < DAY ? (resetText(at, now) ?? "").replace(/^resets /, "") : day(at));

/**
 * The line under a window on the Usage page: `Resets in 2 h 10 m`, `Resets Sunday 11:27`; when it
 * runs out first, `Runs out Fri` with `resets Sun` after it.
 */
export const windowLine = (v: PlanWindowView, now: number): { readonly warn: string | null; readonly text: string } => {
  if (v.resetsAt === null) return { warn: null, text: v.reset ?? (v.left === PCT_MAX ? "Not started" : "") };
  if (v.runsOut === null) return { warn: null, text: `Resets ${inWords(v.resetsAt, now, (at) => weekdayLong.format(at).replace(",", ""))}` };
  // A 5-hour window in hours; a weekly one in days, as both have to fit under it.
  const day = (at: number): string => (new Date(at).toDateString() === new Date(now).toDateString() ? "today" : weekdayShort.format(at));
  const words = (at: number): string => (isFiveHour(v.window) ? inWords(at, now, day) : day(at));
  return {
    warn: v.runsOut <= now ? "Runs out soon" : `Runs out ${words(v.runsOut)}`,
    text: `resets ${words(v.resetsAt)}`,
  };
};

export const windowView = (limit: RateLimitStatus, now: number): PlanWindowView => {
  const resetsAt = limit.resetsAt === null ? null : Date.parse(limit.resetsAt);
  const passed = resetsAt !== null && !Number.isNaN(resetsAt) && resetsAt <= now;
  const left = passed ? null : leftPct(limit.usedPct);
  const tone = !passed && limit.status === "rejected" ? "danger" : leftTone(left);
  return {
    window: limit.window,
    label: windowLabel(limit.window),
    status: passed ? "unknown" : limit.status,
    left,
    // A blocked window is out, whatever share was last reported.
    tone,
    reset: resetText(resetsAt, now),
    resetsAt: passed || resetsAt === null || Number.isNaN(resetsAt) ? null : resetsAt,
    runsOut: passed || (tone !== "warning" && tone !== "danger") || left === 0 ? null : runsOutAt(limit),
    observedAt: limit.observedAt,
  };
};

export interface PlanAccountView {
  readonly accountId: string;
  /** The weekly window, shown large; `null` when not reported. */
  readonly weekly: PlanWindowView | null;
  /** Every other window, weekly per model first, the 5-hour window last. */
  readonly others: ReadonlyArray<PlanWindowView>;
  /** `overage`: extra usage's own window, shown with the extra-usage line, not as a meter. */
  readonly overage: PlanWindowView | null;
  readonly extra: ExtraUsage | null;
}

/** One view per account in `accountIds` order, then any other account that has data. */
export const planAccounts = (
  accountIds: ReadonlyArray<string>,
  limits: ReadonlyArray<RateLimitStatus>,
  extras: ReadonlyArray<ExtraUsage>,
  now: number,
): PlanAccountView[] => {
  const ids = [...accountIds];
  for (const id of [...limits.map((l) => l.accountId), ...extras.map((e) => e.accountId)]) {
    if (!ids.includes(id)) ids.push(id);
  }
  return ids.map((accountId) => {
    const views = limits
      .filter((l) => l.accountId === accountId)
      .map((l) => windowView(l, now))
      .sort((a, b) => rank(a.window) - rank(b.window) || a.label.localeCompare(b.label));
    return {
      accountId,
      weekly: views.find((v) => v.window === "seven_day") ?? null,
      others: views.filter((v) => v.window !== "seven_day" && v.window !== "overage"),
      overage: views.find((v) => v.window === "overage") ?? null,
      extra: extras.find((e) => e.accountId === accountId) ?? null,
    };
  });
};

export const hasPlanData = (a: PlanAccountView): boolean =>
  a.weekly !== null || a.others.length > 0 || a.overage !== null || a.extra !== null;

/** Whole amounts without cents: `$12.50`, `$50`. */
const money = (currency: string, amount: number): string =>
  new Intl.NumberFormat("en-US", { style: "currency", currency, minimumFractionDigits: Number.isInteger(amount) ? 0 : 2, maximumFractionDigits: 2 }).format(amount);

/**
 * The extra-usage line: `$12.50 of $50 this month`, the overage window's share when that is all
 * there is; `null` when it is off or not reported (the plan has no monthly figure to show).
 */
export const extraText = (extra: ExtraUsage | null, overage: PlanWindowView | null): string | null => {
  if (extra !== null && extra.enabled) {
    if (extra.spent === null) return "On; spend not reported";
    const spent = money(extra.currency, extra.spent);
    return extra.limit === null ? `${spent} this month, no limit set` : `${spent} of ${money(extra.currency, extra.limit)} this month`;
  }
  return overage !== null && overage.left !== null ? "This month" : null;
};

/** Share of the extra-usage limit left, when spend and limit are both reported. */
export const extraLeft = (extra: ExtraUsage | null): number | null =>
  extra === null || !extra.enabled || extra.spent === null || extra.limit === null || extra.limit <= 0
    ? null
    : leftPct((extra.spent / extra.limit) * PCT_MAX);

export interface PlanChip {
  readonly accountId: string;
  /** The window the chip reads (`seven_day` unless another is under `LEFT_LOW_BELOW`). */
  readonly window: string;
  readonly text: string;
  readonly tone: StatusTone;
  /** The account's current windows for the tooltip: weekly, weekly per model, the 5-hour window last. */
  readonly windows: ReadonlyArray<PlanWindowView>;
}

/**
 * The sidebar's one-line summary of ONE account's plan (the selected account; never another's):
 * its weekly share left (`Weekly 62% left`), or, when a window has less than `LEFT_LOW_BELOW`
 * left, the one with the least (`Weekly · Opus 15% left`); with no weekly window, the one with the
 * least. Only current windows count (one past its reset says nothing about now; extra usage is
 * not a plan window). `null`: nothing current to show for that account.
 */
export const planChip = (limits: ReadonlyArray<RateLimitStatus>, accountId: string, now: number): PlanChip | null => {
  const windows = limits
    .filter((l) => l.accountId === accountId && l.window !== "overage")
    .map((l) => windowView(l, now))
    .filter((v) => v.left !== null)
    .sort((a, b) => rank(a.window) - rank(b.window) || a.label.localeCompare(b.label));
  if (windows.length === 0) return null;
  let least = windows[0]!;
  for (const v of windows) if ((v.left ?? PCT_MAX) < (least.left ?? PCT_MAX)) least = v;
  const weekly = windows.find((v) => v.window === "seven_day");
  const shown = weekly === undefined || (least.left ?? PCT_MAX) < LEFT_LOW_BELOW ? least : weekly;
  return { accountId, window: shown.window, text: `${shown.label} ${shown.left}% left`, tone: shown.tone, windows };
};

/** The earliest reset still ahead of `now`, so a chip can re-render when a window resets. */
export const nextReset = (limits: ReadonlyArray<RateLimitStatus>, now: number): number | null => {
  let next: number | null = null;
  for (const l of limits) {
    const at = l.resetsAt === null ? Number.NaN : Date.parse(l.resetsAt);
    if (!Number.isNaN(at) && at > now && (next === null || at < next)) next = at;
  }
  return next;
};
