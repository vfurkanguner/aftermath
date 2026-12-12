/* Spend-limit periods, all in UTC: a day, an ISO week (Monday to Sunday), a calendar month. */

export type Period = "daily" | "weekly" | "monthly";
export const PERIODS: readonly Period[] = ["daily", "weekly", "monthly"];

const DAY_S = 86_400;

/** `YYYY-MM-DD` of a Unix time. */
export const dayOf = (nowS: number): string => new Date(nowS * 1000).toISOString().slice(0, 10);

/** The period that holds `nowS`: its first day (`YYYY-MM-DD`) and when the next one starts. */
export const periodOf = (period: Period, nowS: number): { from: string; resetsAt: number } => {
  const d = new Date(nowS * 1000);
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / 1000;
  if (period === "daily") return { from: dayOf(midnight), resetsAt: midnight + DAY_S };
  if (period === "weekly") {
    const sinceMonday = (d.getUTCDay() + 6) % 7;
    const monday = midnight - sinceMonday * DAY_S;
    return { from: dayOf(monday), resetsAt: monday + 7 * DAY_S };
  }
  const first = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000;
  return { from: dayOf(first), resetsAt: Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / 1000 };
};

export const microToUsd = (micro: number): number => Math.round(micro / 10_000) / 100;
