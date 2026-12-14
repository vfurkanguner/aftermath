import type { UsageSummary } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { todayLabel } from "./daily-chart";

type Day = UsageSummary["daily"][number];

const day = (costUsd: number | null, unknownCostTurns: number): Day => ({
  day: "2026-12-14",
  totals: {
    turns: 3,
    inputTokens: 1000,
    outputTokens: 500,
    cacheReadTokens: 0,
    cacheKnownInputTokens: 0,
    costUsd,
    unknownCostTurns,
    cacheHitRatio: null,
  },
});

describe("todayLabel", () => {
  test("cost: an all-unknown day reads as unknown, not $0.00", () => {
    expect(todayLabel(day(null, 3), "cost")).toBe("Today · —");
  });

  test("cost: a partly unknown day is marked partial, as the tiles are", () => {
    expect(todayLabel(day(1.2, 1), "cost")).toBe("Today · ≥ $1.20");
  });

  test("cost: a fully known day shows its cost", () => {
    expect(todayLabel(day(1.2, 0), "cost")).toBe("Today · $1.20");
  });

  test("tokens: shows the day's total tokens", () => {
    expect(todayLabel(day(null, 3), "tokens")).toMatch(/^Today · 1\.5\s?k$/i);
  });
});
