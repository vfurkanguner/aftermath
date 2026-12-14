import type { BoardMetrics, CardMetrics } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { cardsBehind, durationText, panelNumbers, problemRows, riskRows, sinceOf, stallRows, usdText } from "./board-metrics";

/** Metrics 2: the Metrics tab's numbers, read from a `BoardMetrics` fixture. */

const MIN = 60_000;
const spread = (count: number, medianMs: number | null, p90Ms: number | null) => ({ count, medianMs, p90Ms });

const card = (cardId: string, title: string, over: Partial<CardMetrics> = {}): CardMetrics => ({
  cardId,
  title,
  column: "done",
  createdAt: "2026-12-01T00:00:00.000Z",
  finishedAt: null,
  merged: false,
  mergedAt: null,
  reverted: false,
  revertedAt: null,
  firstPassYield: null,
  rounds: 0,
  runs: { implement: 0, review: 0, test: 0, fix: 0, mergeCheck: 0 },
  columnMs: {},
  approvedToTestMs: null,
  testToMergeMs: null,
  testRuns: [],
  cost: { inputTokens: 0, outputTokens: 0, costUsd: 0, unknownCostTurns: 0 },
  stalls: [],
  recorded: false,
  ...over,
});

const fixture: BoardMetrics = {
  projectId: "p1",
  since: "2026-12-04T00:00:00.000Z",
  at: "2026-12-11T00:00:00.000Z",
  cards: [card("a", "Login fix"), card("b", "Dark mode"), card("c", "Search", { column: "test" }), card("gone", "Deleted one", { recorded: true })],
  aggregates: {
    cards: 4,
    finished: 2,
    merged: 2,
    reverted: 0,
    firstPassYieldPct: 50,
    meanRounds: 0.5,
    approvedToTest: spread(1, 2 * MIN, 2 * MIN),
    testToMerge: spread(0, null, null),
    testRun: spread(3, 3 * MIN, 6 * MIN),
    columns: {},
    costUsd: 6,
    costPerFinishedCardUsd: 3,
    topStallReasons: [{ reason: "tests-failed", count: 3, ownerActed: 1, medianMs: 5 * MIN }],
    approvedToMerge: spread(2, 10 * MIN, 30 * MIN),
    stuck: 1,
    testTime: { wholeMs: 6 * MIN, affectedMs: 5 * MIN, otherMs: 0 },
    rateLimit: { pauses: 2, pausedMs: 20 * MIN },
    behind: { merged: ["a", "b"], firstPass: ["a"], stuck: ["c"], "stall:tests-failed": ["b", "c", "gone"], cost: ["a", "missing"] },
    byRisk: [],
  },
};

describe("the Metrics tab's numbers", () => {
  test("each number's value, line and link", () => {
    const byId = Object.fromEntries(panelNumbers(fixture).map((n) => [n.id, n]));
    expect(byId.yield).toEqual({ id: "yield", label: "First-pass yield", value: "50%", hint: "of 2 merged · 0.5 fix rounds on average", link: "firstPass" });
    expect(byId.merged).toMatchObject({ value: "2", link: "merged" });
    expect(byId.reverted).toMatchObject({ value: "0", link: "reverted" });
    expect(byId.stuck).toMatchObject({ value: "1", hint: "waiting for you now", link: "stuck" });
    expect(byId.approvedToTest).toMatchObject({ value: "2 min", hint: "median · p90 2 min · 1 card" });
    expect(byId.approvedToMerge).toMatchObject({ value: "10 min", hint: "median · p90 30 min · 2 cards", link: "approvedToMerge" });
    expect(byId.testWhole).toMatchObject({ value: "6 min", link: "testWhole" });
    expect(byId.testAffected).toMatchObject({ value: "5 min", link: "testAffected" });
    expect(byId.cost).toMatchObject({ value: "$6.00", hint: "$3.00 per finished card", link: "cost" });
    expect(byId.rateLimit).toMatchObject({ value: "2", hint: "20 min lost", link: "rateLimit" });
  });

  test("main red after a merge counts red events: it opens no card list (Broke later is its own)", () => {
    const withOutcomes: BoardMetrics = {
      ...fixture,
      aggregates: {
        ...fixture.aggregates,
        outcomes: {
          mainRedNightly: 2,
          mainRedMergeCheck: 1,
          mainRedCards: 1,
          traced: 1,
          brokeLater: [{ cardId: "a", title: "Login fix", why: "reverted" }],
          findings: [],
        },
      },
    };
    const byId = Object.fromEntries(panelNumbers(withOutcomes).map((n) => [n.id, n]));
    expect(byId.mainRed).toMatchObject({ value: "3", link: null });
    expect(byId.brokeLater).toMatchObject({ value: "1", link: "brokeLater" });
  });

  test("nothing merged: no yield, no wait", () => {
    const empty: BoardMetrics = {
      ...fixture,
      aggregates: { ...fixture.aggregates, merged: 0, firstPassYieldPct: null, meanRounds: null, approvedToMerge: spread(0, null, null) },
    };
    const byId = Object.fromEntries(panelNumbers(empty).map((n) => [n.id, n]));
    expect(byId.yield).toMatchObject({ value: "–", hint: "nothing merged" });
    expect(byId.approvedToMerge).toMatchObject({ value: "–", hint: null });
  });

  test("the cards behind a number, in order; an unknown id is skipped, a deleted card kept", () => {
    expect(cardsBehind(fixture, "merged").map((c) => c.title)).toEqual(["Login fix", "Dark mode"]);
    expect(cardsBehind(fixture, "cost").map((c) => c.cardId)).toEqual(["a"]);
    expect(cardsBehind(fixture, "stall:tests-failed").map((c) => [c.cardId, c.recorded])).toEqual([
      ["b", false],
      ["c", false],
      ["gone", true],
    ]);
    expect(cardsBehind(fixture, "reverted")).toEqual([]);
  });

  test("stall rows link to their cards", () => {
    expect(stallRows(fixture)).toEqual([{ reason: "tests-failed", count: 3, ownerActed: 1, median: "5 min", link: "stall:tests-failed" }]);
  });

  test("risk policy: first-pass yield and $ per finished card by level, levels with cards only", () => {
    expect(riskRows(fixture)).toEqual([]);
    const byRisk = [
      { level: "light" as const, cards: 3, merged: 2, firstPassYieldPct: 100, costUsd: 1.5, costPerFinishedCardUsd: 0.5 },
      { level: "normal" as const, cards: 0, merged: 0, firstPassYieldPct: null, costUsd: 0, costPerFinishedCardUsd: null },
      { level: "strict" as const, cards: 1, merged: 0, firstPassYieldPct: null, costUsd: 9, costPerFinishedCardUsd: null },
    ];
    expect(riskRows({ ...fixture, aggregates: { ...fixture.aggregates, byRisk } })).toEqual([
      { level: "light", label: "Light", cards: 3, firstPass: "100%", perCard: "$0.50", spent: "$1.50" },
      { level: "strict", label: "Strict", cards: 1, firstPass: "—", perCard: "—", spent: "$9.00" },
    ]);
  });

  test("the period's start: today's local midnight, or 7 / 30 days back", () => {
    const now = new Date(2026, 11, 11, 15, 30).getTime();
    expect(sinceOf("today", now)).toBe(new Date(2026, 11, 11, 0, 0).toISOString());
    expect(sinceOf("7d", now)).toBe(new Date(now - 7 * 86_400_000).toISOString());
    expect(sinceOf("30d", now)).toBe(new Date(now - 30 * 86_400_000).toISOString());
  });

  test("durations and dollars", () => {
    expect(durationText(185 * MIN)).toBe("3 h 5 min");
    expect(usdText(0.001)).toBe("<$0.01");
  });
});

describe("problemRows (2026-12-12: Harness problems)", () => {
  test("lists the reports newest first with what their kind means; none from an older server", () => {
    expect(problemRows(fixture)).toEqual([]);
    const reported: BoardMetrics = {
      ...fixture,
      aggregates: {
        ...fixture.aggregates,
        problems: [{ id: "r1", cardId: "a", cardTitle: "Login fix", kind: "browser", message: "Chromium: EPERM", at: "2026-12-10T00:00:00.000Z" }],
      },
    };
    expect(problemRows(reported)).toEqual([
      {
        id: "r1",
        kind: "browser",
        meaning: "the browser or the app could not launch",
        cardId: "a",
        cardTitle: "Login fix",
        message: "Chromium: EPERM",
        at: "2026-12-10T00:00:00.000Z",
      },
    ]);
  });
});
