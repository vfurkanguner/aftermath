import type { ExtraUsage, RateLimitStatus } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import {
  NO_MONTHLY_CAP,
  extraLeft,
  extraText,
  hasPlanData,
  leftPct,
  leftTone,
  nextReset,
  planAccounts,
  planChip,
  resetText,
  windowLabel,
  windowView,
} from "./plan-math";

const NOW = Date.parse("2026-12-08T10:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();

const limit = (over: Partial<RateLimitStatus> = {}): RateLimitStatus => ({
  agent: "claude",
  accountId: "a",
  window: "seven_day",
  status: "allowed",
  usedPct: 38,
  resetsAt: iso(NOW + 3 * 24 * HOUR),
  observedAt: iso(NOW - 5 * MIN),
  ...over,
});

const extra = (over: Partial<ExtraUsage> = {}): ExtraUsage => ({
  accountId: "a",
  enabled: true,
  spent: 12.5,
  limit: 50,
  currency: "USD",
  observedAt: iso(NOW),
  ...over,
});

describe("meter maths: the share LEFT", () => {
  test.each([
    [0, 100],
    [38, 62],
    [37.6, 62],
    [81.5, 18],
    [82.4, 18],
    [100, 0],
    [130, 0],
    [-5, 100],
  ])("%d%% used is %d%% left", (used, left) => expect(leftPct(used)).toBe(left));

  test("unknown stays unknown", () => {
    expect(leftPct(null)).toBeNull();
    expect(leftPct(Number.NaN)).toBeNull();
  });
});

describe("status thresholds: success > 50 % left, warning 20–50 %, danger < 20 %", () => {
  test.each([
    [100, "success"],
    [51, "success"],
    [50, "warning"],
    [35, "warning"],
    [20, "warning"],
    [19, "danger"],
    [0, "danger"],
  ] as const)("%d%% left is %s", (left, tone) => expect(leftTone(left)).toBe(tone));

  test("no share is neutral", () => expect(leftTone(null)).toBe("neutral"));

  test("a rejected window is danger whatever its share", () => {
    expect(windowView(limit({ status: "rejected", usedPct: 10 }), NOW).tone).toBe("danger");
  });
});

describe("reset time in words", () => {
  test("within a day: hours and minutes", () => {
    expect(resetText(NOW + 2 * HOUR + 10 * MIN, NOW)).toBe("resets in 2 h 10 m");
    expect(resetText(NOW + 45 * MIN, NOW)).toBe("resets in 45 m");
    expect(resetText(NOW + 3 * HOUR, NOW)).toBe("resets in 3 h");
    expect(resetText(NOW + 20_000, NOW)).toBe("resets in under a minute");
    expect(resetText(NOW + 40_000, NOW)).toBe("resets in 1 m");
    // Read a few ms after it was computed: still the same minute.
    expect(resetText(NOW + 2 * HOUR + 10 * MIN - 50, NOW)).toBe("resets in 2 h 10 m");
  });

  test("a day or more away: weekday and 24-hour time", () => {
    expect(resetText(NOW + 3 * 24 * HOUR, NOW)).toMatch(/^resets [A-Z][a-z]{2} \d{2}:\d{2}$/);
  });

  test("passed, or none", () => {
    expect(resetText(NOW - MIN, NOW)).toBe("Reset since last update");
    expect(resetText(null, NOW)).toBeNull();
  });

  test("a passed window says nothing about now: unknown, no share", () => {
    const v = windowView(limit({ resetsAt: iso(NOW - MIN), usedPct: 90 }), NOW);
    expect(v.status).toBe("unknown");
    expect(v.left).toBeNull();
    expect(v.tone).toBe("neutral");
  });
});

describe("labels", () => {
  test("known windows and a model's own weekly window", () => {
    expect(windowLabel("five_hour")).toBe("5-hour");
    expect(windowLabel("seven_day")).toBe("Weekly");
    expect(windowLabel("seven_day_opus")).toBe("Weekly · Opus");
    expect(windowLabel("seven_day_model:Fable")).toBe("Weekly · Fable");
    expect(windowLabel("something_new")).toBe("something_new");
  });
});

describe("multiple accounts", () => {
  const limits = [
    limit({ accountId: "b", window: "five_hour", usedPct: 87, resetsAt: iso(NOW + HOUR) }),
    limit({ accountId: "a", window: "five_hour", usedPct: 21, resetsAt: iso(NOW + HOUR) }),
    limit({ accountId: "a", window: "seven_day_sonnet", usedPct: 10 }),
    limit({ accountId: "a", window: "seven_day", usedPct: 38 }),
    limit({ accountId: "a", window: "seven_day_opus", usedPct: 85 }),
    limit({ accountId: "a", window: "overage", usedPct: 40 }),
    limit({ accountId: "removed", window: "seven_day", usedPct: 5 }),
  ];

  test("one view per live account in order, then other accounts with data", () => {
    const views = planAccounts(["a", "b", "c"], limits, [extra({ accountId: "b" })], NOW);
    expect(views.map((v) => v.accountId)).toEqual(["a", "b", "c", "removed"]);
    expect(views.map(hasPlanData)).toEqual([true, true, false, true]);
  });

  test("weekly large; per-model weekly under it; the 5-hour window last; overage apart", () => {
    const [a] = planAccounts(["a"], limits, [], NOW);
    expect(a?.weekly?.left).toBe(62);
    expect(a?.others.map((w) => w.window)).toEqual(["seven_day_opus", "seven_day_sonnet", "five_hour"]);
    expect(a?.overage?.left).toBe(60);
  });

  test("the sidebar chip names the account with the least weekly share left", () => {
    expect(planChip(limits, NOW)).toEqual({ accountId: "a", text: "Weekly 62% left", tone: "success" });
  });

  test("without a weekly window the chip falls back to the least 5-hour share", () => {
    const fiveOnly = limits.filter((l) => l.window === "five_hour");
    expect(planChip(fiveOnly, NOW)).toEqual({ accountId: "b", text: "5-hour 13% left", tone: "danger" });
  });

  test("a removed account's rows never set the chip", () => {
    const fiveOnly = limits.filter((l) => l.window === "five_hour");
    expect(planChip(fiveOnly, NOW, new Set(["a"]))?.accountId).toBe("a");
    expect(planChip(limits, NOW, new Set())).toBeNull();
  });

  test("next reset is the earliest still ahead", () => {
    expect(nextReset(limits, NOW)).toBe(NOW + HOUR);
  });
});

describe("no data", () => {
  test("no windows: no chip, no data", () => {
    expect(planChip([], NOW)).toBeNull();
    expect(nextReset([], NOW)).toBeNull();
    const [v] = planAccounts(["a"], [], [], NOW);
    expect(v && hasPlanData(v)).toBe(false);
  });

  test("only passed windows: no chip", () => {
    expect(planChip([limit({ resetsAt: iso(NOW - MIN) })], NOW)).toBeNull();
  });
});

describe("extra usage: never a monthly quota of the plan", () => {
  test("spend and limit when reported", () => {
    expect(extraText(extra(), null)).toBe("$12.50 of $50.00 spent this month");
    expect(extraLeft(extra())).toBe(75);
  });

  test("spend without a limit", () => {
    expect(extraText(extra({ limit: null }), null)).toBe("$12.50 spent this month, no limit set");
    expect(extraLeft(extra({ limit: null }))).toBeNull();
  });

  test("the overage window's share when that is all there is", () => {
    const overage = windowView(limit({ window: "overage", usedPct: 40 }), NOW);
    expect(extraText(null, overage)).toBe("40% of the monthly extra-usage limit used");
  });

  test("nothing reported, or extra usage off: no monthly cap", () => {
    expect(extraText(null, null)).toBe(NO_MONTHLY_CAP);
    expect(extraText(extra({ enabled: false }), null)).toBe(`Extra usage off. ${NO_MONTHLY_CAP}`);
    expect(extraLeft(extra({ enabled: false }))).toBeNull();
  });
});
