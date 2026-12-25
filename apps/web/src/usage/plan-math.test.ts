import type { ExtraUsage, RateLimitStatus } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import {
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
  windowLine,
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

  test("the sidebar chip reads only the given account, never another's", () => {
    // b has only a 5-hour window; a's weekly windows never stand in for it.
    expect(planChip(limits, "b", NOW)).toMatchObject({ accountId: "b", window: "five_hour", text: "5-hour 13% left", tone: "danger" });
    // c has no rows: no chip, even though a and b have data.
    expect(planChip(limits, "c", NOW)).toBeNull();
    // The removed account's rows are its own: only read when that account is asked for.
    expect(planChip(limits, "removed", NOW)?.text).toBe("Weekly 95% left");
  });

  test("weekly by default; the most constraining window once one is under 20 % left", () => {
    const fine = limits.filter((l) => l.accountId === "a" && l.window !== "seven_day_opus");
    expect(planChip(fine, "a", NOW)).toMatchObject({ window: "seven_day", text: "Weekly 62% left", tone: "success" });
    // Opus at 15 % left: under the line, so it is shown instead of weekly.
    expect(planChip(limits, "a", NOW)).toMatchObject({ window: "seven_day_opus", text: "Weekly · Opus 15% left", tone: "danger" });
    // Exactly 20 % left is not under the line.
    const twenty = [limit({ window: "seven_day", usedPct: 50 }), limit({ window: "five_hour", usedPct: 80 })];
    expect(planChip(twenty, "a", NOW)?.window).toBe("seven_day");
  });

  test("the chip carries the account's current windows for its tooltip, weekly first, no overage", () => {
    const chip = planChip(limits, "a", NOW);
    expect(chip?.windows.map((w) => [w.window, w.left])).toEqual([
      ["seven_day", 62],
      ["seven_day_opus", 15],
      ["seven_day_sonnet", 90],
      ["five_hour", 79],
    ]);
    expect(chip?.windows.every((w) => w.reset !== null)).toBe(true);
  });

  test("next reset is the earliest still ahead", () => {
    expect(nextReset(limits, NOW)).toBe(NOW + HOUR);
  });
});

describe("no data", () => {
  test("no windows: no chip, no data", () => {
    expect(planChip([], "a", NOW)).toBeNull();
    expect(nextReset([], NOW)).toBeNull();
    const [v] = planAccounts(["a"], [], [], NOW);
    expect(v && hasPlanData(v)).toBe(false);
  });

  test("only passed windows: no chip", () => {
    expect(planChip([limit({ resetsAt: iso(NOW - MIN) })], "a", NOW)).toBeNull();
  });

  test("a passed window drops out; the rest still count", () => {
    const mixed = [limit({ resetsAt: iso(NOW - MIN) }), limit({ window: "five_hour", usedPct: 30, resetsAt: iso(NOW + HOUR) })];
    expect(planChip(mixed, "a", NOW)).toMatchObject({ window: "five_hour", text: "5-hour 70% left" });
  });
});

describe("extra usage: never a monthly quota of the plan", () => {
  test("spend and limit when reported", () => {
    expect(extraText(extra(), null)).toBe("$12.50 of $50 this month");
    expect(extraLeft(extra())).toBe(75);
  });

  test("spend without a limit", () => {
    expect(extraText(extra({ limit: null }), null)).toBe("$12.50 this month, no limit set");
    expect(extraLeft(extra({ limit: null }))).toBeNull();
  });

  test("the overage window's share when that is all there is", () => {
    const overage = windowView(limit({ window: "overage", usedPct: 40 }), NOW);
    expect(extraText(null, overage)).toBe("This month");
  });

  test("nothing reported, or extra usage off: no monthly cap", () => {
    expect(extraText(null, null)).toBeNull();
    expect(extraText(extra({ enabled: false }), null)).toBeNull();
    expect(extraLeft(extra({ enabled: false }))).toBeNull();
  });
});

describe("the line under a window", () => {
  const line = (over: Partial<RateLimitStatus>) => {
    const { warn, text } = windowLine(windowView(limit({ observedAt: iso(NOW), ...over }), NOW), NOW);
    return [warn, text];
  };
  test("when it resets, in words", () => {
    expect(line({ window: "five_hour", usedPct: 30, resetsAt: iso(NOW + 2 * HOUR + 10 * MIN) })).toEqual([null, "Resets in 2 h 10 m"]);
    expect(line({ window: "seven_day", usedPct: 10, resetsAt: iso(NOW + 72 * HOUR) })[1]).toMatch(/^Resets [A-Z][a-z]+day \d{2}:\d{2}$/);
    expect(line({ usedPct: 0, resetsAt: null })).toEqual([null, "Not started"]);
    expect(line({ usedPct: 50, resetsAt: iso(NOW - MIN) })).toEqual([null, "Reset since last update"]);
  });
  test("when it runs out first, at the pace so far", () => {
    // Four of the seven days gone, 80 % used: the rest lasts one more day.
    const [warn, text] = line({ window: "seven_day", usedPct: 80, resetsAt: iso(NOW + 72 * HOUR) });
    expect(warn).toMatch(/^Runs out ([A-Z][a-z]{2}|today)$/);
    expect(text).toMatch(/^resets [A-Z][a-z]{2}$/);
    // Low, but the reset comes first; and a window that has just begun.
    expect(line({ window: "seven_day", usedPct: 80, resetsAt: iso(NOW + 25 * HOUR) })[0]).toBeNull();
    expect(line({ window: "five_hour", usedPct: 60, resetsAt: iso(NOW + 5 * HOUR - MIN) })[0]).toBeNull();
  });
});
