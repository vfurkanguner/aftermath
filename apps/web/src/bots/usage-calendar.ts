import type { BotUsageDay } from "@aftermath/contracts";

/* The current month of a bot's use, Monday first. Pure. */

export interface UsageCell {
  readonly day: string;
  readonly date: number;
  readonly runs: number;
  /** Not here yet. */
  readonly later: boolean;
}
const NONE: BotUsageDay = { day: "1970-01-01", runs: 0, tokens: 0, costUsd: null };

export const calendarOf = (days: ReadonlyArray<BotUsageDay>) => {
  const today = days.at(-1) ?? NONE;
  const [y, m] = today.day.split("-").map(Number) as [number, number];
  const byDay = new Map(days.map((d) => [d.day, d]));
  const length = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const cells = Array.from({ length }, (_, i): UsageCell => {
    const day = `${today.day.slice(0, 8)}${String(i + 1).padStart(2, "0")}`;
    return { day, date: i + 1, runs: byDay.get(day)?.runs ?? 0, later: day > today.day };
  });
  return {
    cells,
    /** Empty places before the 1st. */
    before: (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7,
    runs: cells.reduce((n, c) => n + c.runs, 0),
    tokens: days.reduce((n, d) => (d.day.startsWith(today.day.slice(0, 8)) ? n + d.tokens : n), 0),
    today,
  };
};
/** 0 for none, else 1 to 4 against the busiest day. */
export const levelOf = (runs: number, most: number): number => (runs === 0 || most === 0 ? 0 : Math.max(1, Math.ceil((runs / most) * 4)));
