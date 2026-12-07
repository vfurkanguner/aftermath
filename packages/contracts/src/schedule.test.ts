import { describe, expect, it } from "vite-plus/test";
import {
  describeCron,
  localDateTimeToInstant,
  minIntervalMinutes,
  nextRuns,
  parseCron,
  parseSchedule,
  zonedWallToInstant,
} from "./schedule.js";

const spec = (cron: string) => {
  const r = parseCron(cron);
  if (!r.ok) throw new Error(r.error);
  return r.spec;
};
const iso = (ms: ReadonlyArray<number>) => ms.map((m) => new Date(m).toISOString());

describe("parseCron", () => {
  it("reads lists, ranges, steps and names", () => {
    const s = spec("*/15 9-17 * jan-mar mon-fri");
    expect(s.minutes).toEqual([0, 15, 30, 45]);
    expect(s.hours).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect(s.months).toEqual([1, 2, 3]);
    expect(s.dows).toEqual([1, 2, 3, 4, 5]);
  });
  it("reads 7 as Sunday and macros", () => {
    expect(spec("0 0 * * 7").dows).toEqual([0]);
    expect(spec("@daily").source).toBe("0 0 * * *");
  });
  it("refuses bad fields", () => {
    expect(parseCron("60 * * * *").ok).toBe(false);
    expect(parseCron("* * *").ok).toBe(false);
    expect(parseCron("0 9 * * xyz").ok).toBe(false);
    expect(parseCron("0 5-2 * * *").ok).toBe(false);
  });
});

describe("nextRuns", () => {
  it("weekdays at 09:00 in Istanbul (UTC+3)", () => {
    const after = Date.parse("2026-12-04T10:00:00Z"); // Friday 13:00 local
    expect(iso(nextRuns(spec("0 9 * * 1-5"), "Europe/Istanbul", after, 3))).toEqual([
      "2026-12-07T06:00:00.000Z",
      "2026-12-08T06:00:00.000Z",
      "2026-12-09T06:00:00.000Z",
    ]);
  });
  it("is strictly after", () => {
    const at = Date.parse("2026-12-07T06:00:00Z");
    expect(iso(nextRuns(spec("0 9 * * *"), "Europe/Istanbul", at, 1))).toEqual(["2026-12-08T06:00:00.000Z"]);
  });
  it("skips a wall time the spring-forward jump removes (Berlin, 2026-03-29 02:30)", () => {
    const after = Date.parse("2026-03-28T00:00:00Z");
    expect(iso(nextRuns(spec("30 2 * * *"), "Europe/Berlin", after, 2))).toEqual([
      "2026-03-28T01:30:00.000Z",
      "2026-03-30T00:30:00.000Z",
    ]);
  });
  it("runs a repeated wall time once on fall-back (New York, 2026-11-01 01:30)", () => {
    const after = Date.parse("2026-10-31T12:00:00Z");
    expect(iso(nextRuns(spec("30 1 * * *"), "America/New_York", after, 2))).toEqual([
      "2026-11-01T05:30:00.000Z",
      "2026-11-02T06:30:00.000Z",
    ]);
  });
  it("keeps hourly runs across fall-back", () => {
    const after = Date.parse("2026-11-01T04:30:00Z"); // 00:30 EDT
    expect(nextRuns(spec("0 * * * *"), "America/New_York", after, 3)).toHaveLength(3);
  });
  it("uses cron's OR when both day fields are restricted", () => {
    const after = Date.parse("2026-12-01T00:00:00Z");
    const runs = iso(nextRuns(spec("0 0 13 * 5"), "UTC", after, 3));
    expect(runs).toEqual(["2026-12-04T00:00:00.000Z", "2026-12-11T00:00:00.000Z", "2026-12-13T00:00:00.000Z"]);
  });
  it("stops at untilMs", () => {
    const after = Date.parse("2026-12-01T00:00:00Z");
    expect(nextRuns(spec("0 * * * *"), "UTC", after, 100, after + 3 * 3_600_000)).toHaveLength(3);
  });
  it("finds Feb 29", () => {
    const runs = iso(nextRuns(spec("0 0 29 2 *"), "UTC", Date.parse("2026-12-01T00:00:00Z"), 1));
    expect(runs).toEqual(["2028-02-29T00:00:00.000Z"]);
  });
});

describe("zone helpers", () => {
  it("round-trips a datetime-local value", () => {
    expect(localDateTimeToInstant("2026-12-24T18:00", "Europe/Istanbul")).toBe(Date.parse("2026-12-24T15:00:00Z"));
    expect(zonedWallToInstant({ y: 2026, mo: 3, d: 29, h: 2, mi: 30 }, "Europe/Berlin")).toBeNull();
  });
  it("measures the shortest interval", () => {
    expect(minIntervalMinutes(spec("*/5 * * * *"), "UTC", 0)).toBe(5);
    expect(minIntervalMinutes(spec("0 9 * * *"), "UTC", 0)).toBe(1440);
  });
});

describe("parseSchedule (plain words)", () => {
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    ["every weekday at 9", "0 9 * * 1-5", "Weekdays at 09:00"],
    ["every weekday at 9:30", "30 9 * * 1-5", "Weekdays at 09:30"],
    ["weekdays 9am", "0 9 * * 1-5", "Weekdays at 09:00"],
    ["hafta içi her gün 09:00", "0 9 * * 1-5", "Weekdays at 09:00"],
    ["hafta sonu 10:00", "0 10 * * 0,6", "Weekends at 10:00"],
    ["every day at 9:00", "0 9 * * *", "Every day at 09:00"],
    ["daily at 6pm", "0 18 * * *", "Every day at 18:00"],
    ["her gün 18:30", "30 18 * * *", "Every day at 18:30"],
    ["her gün saat 9'da", "0 9 * * *", "Every day at 09:00"],
    ["every monday at 10", "0 10 * * 1", "Mondays at 10:00"],
    ["mondays and fridays 14:00", "0 14 * * 1,5", "Mondays and Fridays at 14:00"],
    ["her pazartesi 10:00", "0 10 * * 1", "Mondays at 10:00"],
    ["pazartesi ve cuma 09:00", "0 9 * * 1,5", "Mondays and Fridays at 09:00"],
    ["her cumartesi 11:00", "0 11 * * 6", "Saturdays at 11:00"],
    ["every 15 minutes", "*/15 * * * *", "Every 15 minutes"],
    ["her 15 dakikada", "*/15 * * * *", "Every 15 minutes"],
    ["every hour", "0 * * * *", "Every hour"],
    ["her saat", "0 * * * *", "Every hour"],
    ["every 2 hours", "0 */2 * * *", "Every 2 hours"],
    ["her 2 saatte", "0 */2 * * *", "Every 2 hours"],
    ["every month on the 1st at 9:00", "0 9 1 * *", "On day 1 of every month at 09:00"],
    ["her ayın 15'i 09:00", "0 9 15 * *", "On day 15 of every month at 09:00"],
    ["every day at 9:00 and 17:00", "0 9,17 * * *", "Every day at 09:00 and 17:00"],
    ["at noon", "0 12 * * *", "Every day at 12:00"],
    ["every morning", "0 9 * * *", "Every day at 09:00"],
    ["0 9 * * 1-5", "0 9 * * 1-5", "Weekdays at 09:00"],
    ["@hourly", "0 * * * *", "Every hour"],
    ["her gün 9'da", "0 9 * * *", "Every day at 09:00"],
    ["every 30 min", "*/30 * * * *", "Every 30 minutes"],
    ["every week on friday at 17:00", "0 17 * * 5", "Fridays at 17:00"],
    ["weekly", "0 9 * * 1", "Mondays at 09:00"],
    ["Every Monday 10:00", "0 10 * * 1", "Mondays at 10:00"],
    ["cuma 17:30", "30 17 * * 5", "Fridays at 17:30"],
    ["Hafta İçi 08:45", "45 8 * * 1-5", "Weekdays at 08:45"],
    ["mon-fri 9:00", "0 9 * * 1-5", "Weekdays at 09:00"],
    ["monthly", "0 9 1 * *", "On day 1 of every month at 09:00"],
  ];
  for (const [text, cron, words] of cases) {
    it(`reads “${text}”`, () => {
      const r = parseSchedule(text);
      expect(r.ok ? { cron: r.cron, words: r.words } : r.error).toEqual({ cron, words });
    });
  }
  it("refuses words it does not know", () => {
    const r = parseSchedule("every blue moon");
    expect(r.ok).toBe(false);
    expect(parseSchedule("").ok).toBe(false);
    expect(parseSchedule("every day at 25:00").ok).toBe(false);
  });
  it("words a cron it cannot say plainly", () => {
    expect(describeCron(spec("5 4 * 2 *"))).toBe("Cron: 5 4 * 2 *");
  });
});
