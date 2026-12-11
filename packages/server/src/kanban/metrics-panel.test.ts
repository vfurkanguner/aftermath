import type { CardMetrics, CardStall } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import {
  aggregateMetrics,
  deriveCardMetrics,
  durationText,
  isStuck,
  type MetricsInput,
  type MetricsRun,
  type MetricsTransition,
  metricsSummary,
  metricsToolResult,
  usdText,
} from "./metrics.js";

/** Metrics 2: the panel's numbers (and the cards behind each) and the owner chat's summary, from fixtures. */

const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const MIN = 60_000;
const min = (n: number) => new Date(T0 + n * MIN).toISOString();
const NO_USAGE = { turns: 0, inputTokens: 0, outputTokens: 0, costUsd: null, unknownCostTurns: 0 };

let seq = 0;
const run = (kind: string, start: number, end: number | null, extra: Partial<MetricsRun> = {}): MetricsRun => ({
  id: `run-${++seq}`,
  kind,
  state: end === null ? "running" : "completed",
  requestedAt: min(start),
  startedAt: min(start),
  endedAt: end === null ? null : min(end),
  depth: 0,
  caller: "local",
  verdict: null,
  test: null,
  usage: NO_USAGE,
  ...extra,
});
const col = (at: number, value: string): MetricsTransition => ({ at: min(at), field: "column", value });
const merge = (at: number, value: string | null): MetricsTransition => ({ at: min(at), field: "merge", value });

const input = (over: Partial<MetricsInput> & { column?: MetricsInput["card"]["column"]; mergeState?: string | null }): MetricsInput => ({
  card: { id: "c1", title: "Card", column: over.column ?? "done", createdAt: min(0), mergeState: over.mergeState ?? null },
  transitions: over.transitions ?? [],
  runs: over.runs ?? [],
  ownerLines: over.ownerLines ?? [],
});

describe("deriveCardMetrics (Metrics 2)", () => {
  test("review approved → merged, and rate-limit pauses with the time each lost", () => {
    const m = deriveCardMetrics(
      input({
        mergeState: "merged",
        transitions: [col(0, "in_progress"), col(40, "review"), col(50, "test"), col(70, "merge"), merge(80, "merged"), col(80, "done")],
        runs: [
          run("first", 0, 20),
          // A rate limit: requeued at 20, started again at 35 (15 min lost).
          run("continue", 35, 40, { requestedAt: min(20), rateLimitStreak: 1 }),
          run("review", 40, 45, { verdict: "request-changes" }),
          run("review", 46, 48, { verdict: "approve" }),
          run("test", 50, 65, { test: { slot: "whole-suite", runMs: 900_000, durationMs: null, failed: 0 } }),
        ],
      }),
      T0 + 100 * MIN,
    );
    // The last approval (48) to the merge (80).
    expect(m.approvedToMergeMs).toBe(32 * MIN);
    expect(m.rateLimit).toEqual({ pauses: 1, pausedMs: 15 * MIN });
  });

  test("a requeue that has not started yet counts to now; no merge, no approved → merged", () => {
    const m = deriveCardMetrics(
      input({
        column: "in_progress",
        transitions: [col(0, "in_progress")],
        runs: [run("first", 0, 10), { ...run("continue", 10, null), startedAt: null, state: "queued", rateLimitStreak: 2 }],
      }),
      T0 + 40 * MIN,
    );
    expect(m.rateLimit).toEqual({ pauses: 1, pausedMs: 30 * MIN });
    expect(m.approvedToMergeMs).toBeNull();
  });
});

describe("aggregates for the panel", () => {
  const base = deriveCardMetrics(input({ column: "in_progress", transitions: [col(0, "in_progress")] }), T0 + MIN);
  const card = (over: Partial<CardMetrics>): CardMetrics => ({ ...base, ...over });
  const open = (reason: string): CardStall => ({ reason, startedAt: min(0), clearedAt: null, durationMs: 5 * MIN, ownerActed: true });
  const closed = (reason: string): CardStall => ({ reason, startedAt: min(0), clearedAt: min(1), durationMs: MIN, ownerActed: false });

  const fixture = (): CardMetrics[] => [
    card({
      cardId: "a",
      title: "Merged first pass",
      column: "done",
      merged: true,
      firstPassYield: true,
      finishedAt: min(10),
      approvedToTestMs: 2 * MIN,
      approvedToMergeMs: 10 * MIN,
      testRuns: [{ runId: "t1", durationMs: 6 * MIN, scope: "whole", passed: true }],
      cost: { inputTokens: 1, outputTokens: 1, costUsd: 2, unknownCostTurns: 0 },
    }),
    card({
      cardId: "b",
      title: "Merged after a fix",
      column: "done",
      merged: true,
      firstPassYield: false,
      rounds: 1,
      finishedAt: min(20),
      approvedToMergeMs: 30 * MIN,
      testRuns: [
        { runId: "t2", durationMs: 3 * MIN, scope: "affected", passed: false },
        { runId: "t3", durationMs: 2 * MIN, scope: "affected", passed: true },
      ],
      stalls: [closed("tests-failed")],
      rateLimit: { pauses: 2, pausedMs: 20 * MIN },
      cost: { inputTokens: 1, outputTokens: 1, costUsd: 4, unknownCostTurns: 0 },
    }),
    card({ cardId: "c", title: "Stuck in test", column: "test", stalls: [closed("tests-failed"), open("tests-failed")] }),
    // A stall still set on a card in Done, and on a deleted card's row, is not "stuck".
    card({ cardId: "d", column: "done", finishedAt: min(5), stalls: [open("harness-error")] }),
    card({ cardId: "e", recorded: true, stalls: [open("failed")] }),
    // A row recorded before Metrics 2: no approved → merged, no rate-limit field.
    card({ cardId: "f", testRuns: [{ runId: "t4", durationMs: MIN, scope: null, passed: null }] }),
  ];

  test("stuck, approved → merged, test time by scope, rate limits", () => {
    const a = aggregateMetrics(fixture());
    expect(a.stuck).toBe(1);
    expect(a.approvedToMerge).toEqual({ count: 2, medianMs: 10 * MIN, p90Ms: 30 * MIN });
    expect(a.testTime).toEqual({ wholeMs: 6 * MIN, affectedMs: 5 * MIN, otherMs: MIN });
    expect(a.rateLimit).toEqual({ pauses: 2, pausedMs: 20 * MIN });
    expect(a.costUsd).toBe(6);
  });

  test("every number links to the cards behind it", () => {
    const { behind } = aggregateMetrics(fixture());
    expect(behind.cards).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(behind.merged).toEqual(["a", "b"]);
    expect(behind.firstPass).toEqual(["a"]);
    expect(behind.stuck).toEqual(["c"]);
    expect(behind.approvedToTest).toEqual(["a"]);
    expect(behind.approvedToMerge).toEqual(["a", "b"]);
    expect(behind.testWhole).toEqual(["a"]);
    expect(behind.testAffected).toEqual(["b"]);
    expect(behind.cost).toEqual(["a", "b"]);
    expect(behind.rateLimit).toEqual(["b"]);
    expect(behind["stall:tests-failed"]).toEqual(["b", "c"]);
    expect(behind["stall:harness-error"]).toEqual(["d"]);
    // Nothing behind it: no key.
    expect(behind).not.toHaveProperty("reverted");
  });

  test("isStuck: a stall still set, not in Done, not a deleted card's row", () => {
    const [a, b, c, d, e] = fixture();
    expect([a, b, c, d, e].map((x) => isStuck(x!))).toEqual([false, false, true, false, false]);
  });

  test("the summary reads the numbers in a few sentences", () => {
    const cards = fixture();
    const text = metricsSummary({ since: min(-7 * 24 * 60), at: min(0), cards, aggregates: aggregateMetrics(cards) });
    expect(text.split("\n")).toEqual([
      "Since 2026-11-24 (7 d): 6 cards, 3 finished.",
      "2 merged, first-pass yield 50% (mean 0.5 fix rounds); 0 reverted; 1 stuck now.",
      "Waits from review approved: to test start median 2 min (p90 2 min, 1 card); to merged median 10 min (p90 30 min, 2 cards).",
      "Test runs: 12 min (whole suite 6 min, affected tests 5 min).",
      "Cost: $6.00 total, $2.00 per finished card.",
      "Rate-limit pauses: 2 (20 min lost).",
      "Top stall reasons: tests-failed ×3 (owner acted 1), failed ×1 (owner acted 1), harness-error ×1 (owner acted 1).",
      "Stuck: “Stuck in test” (tests-failed, 5 min).",
    ]);
  });

  test("an empty board's summary, and the tool result leads with it", () => {
    const r = metricsToolResult({ since: null, at: min(0), cards: [], aggregates: aggregateMetrics([]) });
    expect(r.summary).toBe("All time: 0 cards, 0 finished.\n0 merged; 0 reverted; 0 stuck now.\nCost: $0.00 total.");
    expect(Object.keys(r)[0]).toBe("summary");
  });
});

test("durations and dollars in words", () => {
  expect(durationText(45_000)).toBe("45 s");
  expect(durationText(12 * MIN)).toBe("12 min");
  expect(durationText(185 * MIN)).toBe("3 h 5 min");
  expect(durationText(120 * MIN)).toBe("2 h");
  expect(durationText(52 * 60 * MIN)).toBe("2 d 4 h");
  expect(usdText(12.4)).toBe("$12.40");
  expect(usdText(0.001)).toBe("<$0.01");
  expect(usdText(0)).toBe("$0.00");
});
