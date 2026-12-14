import { AGENT_BOARD_SERVER_NAME, BOARD_TOOL_NAMES, type CardMetrics, READ_ONLY_TOOLS } from "@aftermath/contracts";
import { METRICS_OWNER_ONLY } from "./agent-tools.js";
import { describe, expect, test } from "vite-plus/test";
import {
  aggregateMetrics,
  deriveCardMetrics,
  inWindow,
  type MetricsInput,
  type MetricsRun,
  type MetricsTransition,
  metricsToolResult,
  parseSince,
  percentile,
  prioritySplit,
  timeToStartOf,
} from "./metrics.js";

/** Metrics 1: derivation from fixture runs, transitions and activity, and the aggregates. */

const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const min = (n: number) => new Date(T0 + n * 60_000).toISOString();

const usage = (costUsd: number | null, input = 100, output = 50) => ({
  turns: 1,
  inputTokens: input,
  outputTokens: output,
  costUsd,
  unknownCostTurns: costUsd === null ? 1 : 0,
});
const NO_USAGE = { turns: 0, inputTokens: 0, outputTokens: 0, costUsd: null, unknownCostTurns: 0 };

let seq = 0;
const run = (kind: string, start: number, end: number, extra: Partial<MetricsRun> = {}): MetricsRun => ({
  id: `run-${++seq}`,
  kind,
  state: "completed",
  requestedAt: min(start),
  startedAt: min(start),
  endedAt: min(end),
  depth: 0,
  caller: "local",
  verdict: null,
  test: null,
  usage: NO_USAGE,
  ...extra,
});
const col = (at: number, value: string): MetricsTransition => ({ at: min(at), field: "column", value });
const att = (at: number, value: string | null): MetricsTransition => ({ at: min(at), field: "attention", value });
const merge = (at: number, value: string | null): MetricsTransition => ({ at: min(at), field: "merge", value });

const input = (over: Partial<MetricsInput> & { column?: MetricsInput["card"]["column"]; mergeState?: string | null }): MetricsInput => ({
  card: { id: "c1", title: "Card", column: over.column ?? "done", createdAt: min(0), mergeState: over.mergeState ?? null },
  transitions: over.transitions ?? [],
  runs: over.runs ?? [],
  ownerLines: over.ownerLines ?? [],
});

/** A card that went straight through: implement, review approved, test, merge queue, Done. */
const firstPass = (): MetricsInput =>
  input({
    mergeState: "merged",
    transitions: [
      col(0, "todo"),
      col(10, "in_progress"),
      col(40, "review"),
      col(50, "test"),
      col(70, "merge"),
      merge(70, "queued"),
      merge(71, "merging"),
      merge(75, "merged"),
      col(75, "done"),
    ],
    runs: [
      run("first", 10, 40, { usage: usage(1.5, 1000, 200) }),
      run("review", 40, 48, { verdict: "approve", usage: usage(0.5, 300, 30) }),
      run("test", 52, 65, { test: { slot: "test", runMs: 600_000, durationMs: 500_000, failed: 0 }, usage: usage(0.25) }),
    ],
  });

describe("deriveCardMetrics", () => {
  test("a first-pass card: runs per kind, column times, waits, test scope, cost", () => {
    const m = deriveCardMetrics(firstPass(), T0 + 100 * 60_000);
    expect(m.merged).toBe(true);
    expect(m.firstPassYield).toBe(true);
    expect(m.rounds).toBe(0);
    expect(m.runs).toEqual({ implement: 1, review: 1, test: 1, fix: 0, mergeCheck: 1 });
    expect(m.finishedAt).toBe(min(75));
    expect(m.mergedAt).toBe(min(75));
    expect(m.columnMs).toEqual({
      todo: 10 * 60_000,
      in_progress: 30 * 60_000,
      review: 10 * 60_000,
      test: 20 * 60_000,
      merge: 5 * 60_000,
      done: 25 * 60_000,
    });
    // Review approved at 48, the test started at 52; the test ended at 65, merged at 75.
    expect(m.approvedToTestMs).toBe(4 * 60_000);
    expect(m.testToMergeMs).toBe(10 * 60_000);
    expect(m.testRuns).toEqual([{ runId: expect.any(String), durationMs: 600_000, scope: "affected", passed: true, queuedMs: 0 }]);
    expect(m.cost).toEqual({ inputTokens: 1400, outputTokens: 280, costUsd: 2.25, unknownCostTurns: 0 });
    expect(m.stalls).toEqual([]);
    expect(m.reverted).toBe(false);
  });

  test("fix rounds: not first pass; a whole-suite failing run; unknown costs stay partial", () => {
    const m = deriveCardMetrics(
      input({
        transitions: [
          col(0, "in_progress"),
          col(20, "review"),
          col(25, "in_progress"),
          col(40, "review"),
          col(49.5, "merge"),
          merge(50, "merged"),
          col(50, "done"),
        ],
        runs: [
          run("first", 0, 20, { usage: usage(1) }),
          run("review", 20, 25, { verdict: "changes", usage: usage(null) }),
          run("fix", 25, 40, { usage: usage(2) }),
          run("review", 40, 45, { verdict: "approve" }),
          run("test", 46, 49, { state: "failed", test: { slot: "whole-suite", runMs: null, durationMs: 120_000, failed: 2 } }),
          // Requested, never started: not a run of the card.
          { ...run("fix", 49, 49), startedAt: null, endedAt: null, state: "cancelled" },
        ],
      }),
      T0 + 60 * 60_000,
    );
    expect(m.rounds).toBe(1);
    expect(m.runs).toEqual({ implement: 1, review: 2, test: 1, fix: 1, mergeCheck: 0 });
    expect(m.firstPassYield).toBe(false);
    expect(m.columnMs.in_progress).toBe((20 + 15) * 60_000);
    expect(m.testRuns[0]).toMatchObject({ durationMs: 120_000, scope: "whole", passed: false });
    expect(m.cost.costUsd).toBe(3);
    expect(m.cost.unknownCostTurns).toBe(1);
    // The last test ended at 49, merged at 50.
    expect(m.merged).toBe(true);
    expect(m.testToMergeMs).toBe(60_000);
  });

  test("Done without a merge is finished, not merged (no yield); a card seeded in Done by 0058 counts as merged", () => {
    const dragged = deriveCardMetrics(
      input({ transitions: [col(0, "in_progress"), col(20, "done")], runs: [run("first", 0, 10), run("test", 12, 15)] }),
      T0 + 30 * 60_000,
    );
    expect(dragged.finishedAt).toBe(min(20));
    expect(dragged.merged).toBe(false);
    expect(dragged.mergedAt).toBeNull();
    expect(dragged.firstPassYield).toBeNull();
    expect(dragged.testToMergeMs).toBeNull();
    const seeded = deriveCardMetrics(input({ transitions: [{ ...col(20, "done"), seeded: true }] }), T0 + 30 * 60_000);
    expect(seeded.merged).toBe(true);
    expect(seeded.firstPassYield).toBe(true);
    expect(seeded.mergedAt).toBe(min(20));
  });

  test("a card on the way: not merged, yield unknown, its current column counted to now", () => {
    const m = deriveCardMetrics(
      input({ column: "review", transitions: [col(0, "in_progress"), col(30, "review")], runs: [run("first", 0, 30)] }),
      T0 + 45 * 60_000,
    );
    expect(m.merged).toBe(false);
    expect(m.firstPassYield).toBeNull();
    expect(m.finishedAt).toBeNull();
    expect(m.columnMs.review).toBe(15 * 60_000);
    expect(m.approvedToTestMs).toBeNull();
    expect(m.testToMergeMs).toBeNull();
    expect(m.cost.costUsd).toBe(0);
  });

  test("stalls: start, clear, duration and whether the owner acted", () => {
    const m = deriveCardMetrics(
      input({
        column: "in_progress",
        transitions: [
          col(0, "in_progress"),
          // Cleared by an automatic retry: nobody acted.
          att(5, "harness-error"),
          att(8, null),
          // Cleared after the owner's move reset the rounds.
          att(10, "rounds-exhausted"),
          { at: min(30), field: "owner", value: null },
          att(30, null),
          // Main conflict cleared after the owner's Resume (an owner-only run kind).
          att(40, "main-conflict"),
          att(52, null),
          // A refused merge, then the card left Merge.
          merge(60, "conflict"),
          merge(62, null),
          // Replaced by the archive: cleared then, nobody acted.
          att(70, "tests-failed"),
          // Archived: not a stall.
          att(80, "cancelled"),
          att(81, null),
        ],
        runs: [run("resume", 50, 60)],
        ownerLines: [{ at: min(61) }],
      }),
      T0 + 90 * 60_000,
    );
    expect(m.stalls.map((s) => [s.reason, s.clearedAt, s.durationMs / 60_000, s.ownerActed])).toEqual([
      ["harness-error", min(8), 3, false],
      ["rounds-exhausted", min(30), 20, true],
      ["main-conflict", min(52), 12, true],
      ["merge-conflict", min(62), 2, true],
      ["tests-failed", min(80), 10, false],
    ]);
  });

  test("board steward: its automatic actions are stalls cleared with no owner action", () => {
    const m = deriveCardMetrics(
      input({
        column: "merge",
        transitions: [
          col(0, "review"),
          // A review with no verdict, retried once: the retry's start clears it.
          att(5, "review-error"),
          att(6, null),
          // A main conflict: the steward's resolve run clears it.
          att(10, "main-conflict"),
          col(10, "in_progress"),
          att(11, null),
          col(30, "merge"),
          // Held while main is red (the state's own row, then the steward's), until main moves.
          merge(40, "waiting"),
          merge(40, "main-red"),
          merge(70, "merging"),
          merge(71, "merged"),
        ],
        runs: [run("review", 6, 9), run("fix", 11, 25)],
      }),
      T0 + 90 * 60_000,
    );
    expect(m.stalls.map((s) => [s.reason, s.durationMs / 60_000, s.ownerActed])).toEqual([
      ["review-error", 1, false],
      ["main-conflict", 1, false],
      ["main-red", 30, false],
    ]);
  });

  test("a red-main hold still set is not a Needs-you stall", () => {
    const m = deriveCardMetrics(input({ column: "merge", transitions: [col(0, "merge"), merge(10, "main-red")] }), T0 + 20 * 60_000);
    expect(m.stalls).toEqual([{ reason: "main-red", startedAt: min(10), clearedAt: null, durationMs: 10 * 60_000, ownerActed: false }]);
  });

  test("a stall still set counts to now and needs the owner when it is a Needs-you kind", () => {
    const m = deriveCardMetrics(
      input({ column: "review", transitions: [col(0, "review"), att(10, "rule-file")] }),
      T0 + 25 * 60_000,
    );
    expect(m.stalls).toEqual([{ reason: "rule-file", startedAt: min(10), clearedAt: null, durationMs: 15 * 60_000, ownerActed: true }]);
  });

  test("an agent-started or non-owner run is no owner action", () => {
    const m = deriveCardMetrics(
      input({
        column: "in_progress",
        transitions: [col(0, "in_progress"), att(5, "failed"), att(20, null)],
        runs: [run("continue", 10, 20, { depth: 1 }), run("reply", 12, 20, { caller: "remote-non-owner" }), run("fix", 15, 20)],
      }),
      T0 + 30 * 60_000,
    );
    expect(m.stalls[0]!.ownerActed).toBe(false);
  });

  test("reverted after the merge", () => {
    const base = firstPass();
    const m = deriveCardMetrics(
      { ...base, card: { ...base.card, mergeState: "reverted" }, transitions: [...base.transitions, merge(90, "reverted")] },
      T0 + 100 * 60_000,
    );
    expect(m.merged).toBe(true);
    expect(m.reverted).toBe(true);
    expect(m.revertedAt).toBe(min(90));
    expect(m.mergedAt).toBe(min(75));
  });
});

describe("aggregates", () => {
  const card = (over: Partial<CardMetrics>): CardMetrics => ({
    ...deriveCardMetrics(input({ column: "in_progress", transitions: [col(0, "in_progress")] }), T0 + 60_000),
    ...over,
  });

  test("percentile is nearest-rank", () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([5], 0.9)).toBe(5);
    expect(percentile([4, 1, 3, 2], 0.5)).toBe(2);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBe(9);
  });

  test("yield %, mean rounds, waits, $ per finished card and top stall reasons", () => {
    const stall = (reason: string, durationMs: number, ownerActed: boolean) => ({
      reason,
      startedAt: min(0),
      clearedAt: min(1),
      durationMs,
      ownerActed,
    });
    const cards = [
      card({ cardId: "a", merged: true, firstPassYield: true, rounds: 0, finishedAt: min(10), approvedToTestMs: 1000, testToMergeMs: 4000, cost: { inputTokens: 1, outputTokens: 1, costUsd: 2, unknownCostTurns: 0 } }),
      card({ cardId: "b", merged: true, firstPassYield: false, rounds: 2, finishedAt: min(20), approvedToTestMs: 3000, cost: { inputTokens: 1, outputTokens: 1, costUsd: 4, unknownCostTurns: 0 }, stalls: [stall("rounds-exhausted", 600, true), stall("harness-error", 100, false)] }),
      card({ cardId: "c", merged: true, firstPassYield: true, rounds: 0, finishedAt: min(30), reverted: true, cost: { inputTokens: 1, outputTokens: 1, costUsd: null, unknownCostTurns: 3 }, stalls: [stall("harness-error", 300, false)] }),
      card({ cardId: "d", stalls: [stall("harness-error", 200, true)], cost: { inputTokens: 1, outputTokens: 1, costUsd: 1, unknownCostTurns: 0 } }),
    ];
    const a = aggregateMetrics(cards);
    expect(a.cards).toBe(4);
    expect(a.finished).toBe(3);
    expect(a.merged).toBe(3);
    expect(a.reverted).toBe(1);
    expect(a.firstPassYieldPct).toBe(66.67);
    expect(a.meanRounds).toBe(0.67);
    expect(a.approvedToTest).toEqual({ count: 2, medianMs: 1000, p90Ms: 3000 });
    expect(a.testToMerge).toEqual({ count: 1, medianMs: 4000, p90Ms: 4000 });
    expect(a.costUsd).toBe(7);
    // Finished with a known cost: a (2) and b (4).
    expect(a.costPerFinishedCardUsd).toBe(3);
    expect(a.topStallReasons).toEqual([
      { reason: "harness-error", count: 3, ownerActed: 1, medianMs: 200 },
      { reason: "rounds-exhausted", count: 1, ownerActed: 1, medianMs: 600 },
    ]);
    expect(a.columns.in_progress?.count).toBe(4);
  });

  test("risk policy: first-pass yield and cost split by level (no level read counts as normal)", () => {
    const usd = (costUsd: number | null) => ({ inputTokens: 1, outputTokens: 1, costUsd, unknownCostTurns: costUsd === null ? 1 : 0 });
    const cards = [
      card({ cardId: "l1", risk: "light", merged: true, firstPassYield: true, finishedAt: min(1), cost: usd(1) }),
      card({ cardId: "l2", risk: "light", merged: true, firstPassYield: false, finishedAt: min(2), cost: usd(3) }),
      card({ cardId: "n1", risk: null, merged: true, firstPassYield: true, finishedAt: min(3), cost: usd(10) }),
      card({ cardId: "n2", cost: usd(5) }),
      card({ cardId: "s1", risk: "strict", cost: usd(null) }),
    ];
    expect(aggregateMetrics(cards).byRisk).toEqual([
      { level: "light", cards: 2, merged: 2, firstPassYieldPct: 50, costUsd: 4, costPerFinishedCardUsd: 2 },
      { level: "normal", cards: 2, merged: 1, firstPassYieldPct: 100, costUsd: 15, costPerFinishedCardUsd: 10 },
      { level: "strict", cards: 1, merged: 0, firstPassYieldPct: null, costUsd: 0, costPerFinishedCardUsd: null },
    ]);
    // The level rides on the card's metrics row.
    expect(deriveCardMetrics(input({ column: "review", transitions: [col(0, "review")] }), T0).risk).toBeNull();
  });

  test("nothing merged: no yield, no rounds, no cost per card", () => {
    const a = aggregateMetrics([card({})]);
    expect(a.firstPassYieldPct).toBeNull();
    expect(a.meanRounds).toBeNull();
    expect(a.costPerFinishedCardUsd).toBeNull();
    expect(a.topStallReasons).toEqual([]);
  });

  test("the window keeps cards finished since, and cards on the way", () => {
    const since = Date.parse(min(15));
    expect(inWindow(card({ finishedAt: min(10), column: "done" }), since)).toBe(false);
    expect(inWindow(card({ finishedAt: min(20), column: "done" }), since)).toBe(true);
    expect(inWindow(card({ column: "review" }), since)).toBe(true);
    expect(inWindow(card({ column: "backlog", createdAt: min(0) }), since)).toBe(false);
    expect(inWindow(card({ column: "backlog", createdAt: min(16) }), since)).toBe(true);
    expect(inWindow(card({ finishedAt: min(10) }), null)).toBe(true);
    // Follow-ups 5.3: a card deleted unfinished was on the way only until its delete.
    expect(inWindow(card({ column: "review" }), since, min(10))).toBe(false);
    expect(inWindow(card({ column: "review" }), since, min(20))).toBe(true);
    // Reverted in the window: parked in Backlog, made long before.
    expect(inWindow(card({ column: "backlog", createdAt: min(0), reverted: true, revertedAt: min(20) }), since)).toBe(true);
    expect(inWindow(card({ column: "backlog", createdAt: min(0), reverted: true, revertedAt: min(10) }), since)).toBe(false);
  });
});

describe("board_metrics helpers", () => {
  test("the tool is on the board server and reads without asking", () => {
    expect(BOARD_TOOL_NAMES).toContain("board_metrics");
    expect(READ_ONLY_TOOLS).toContain(`mcp__${AGENT_BOARD_SERVER_NAME}__board_metrics`);
    expect(METRICS_OWNER_ONLY).toContain("Only the owner's own chat");
  });

  test("since: days or a date", () => {
    const now = Date.parse("2026-12-11T00:00:00.000Z");
    expect(parseSince(undefined, now)).toBeNull();
    expect(parseSince("30d", now)).toBe(now - 30 * 86_400_000);
    expect(parseSince("7", now)).toBe(now - 7 * 86_400_000);
    expect(parseSince("2026-12-01", now)).toBe(Date.parse("2026-12-01"));
    expect(parseSince("last week", now)).toBe("invalid");
  });

  test("the tool result caps the card list and marks deleted cards", () => {
    const one = deriveCardMetrics(firstPass(), T0 + 100 * 60_000);
    const cards = Array.from({ length: 40 }, (_, i) => ({ ...one, cardId: `c${i}`, recorded: i === 0 }));
    const r = metricsToolResult({ since: null, at: min(100), cards, aggregates: aggregateMetrics(cards) });
    expect(r.cards).toHaveLength(30);
    expect(r.cardsShown).toBe(30);
    expect(r.aggregates.cards).toBe(40);
    expect(r.cards[0]).toMatchObject({ id: "c0", deleted: true });
    expect(r.cards[1]).not.toHaveProperty("deleted");
  });
});

describe("card fields: time to start per priority", () => {
  test("from the last entry into To do before the first start (else creation) to that start; never started: null", () => {
    expect(timeToStartOf(min(0), [col(0, "backlog"), col(10, "todo"), col(25, "in_progress"), col(40, "review")])).toBe(15 * 60_000);
    expect(timeToStartOf(min(0), [col(0, "todo"), col(5, "backlog"), col(30, "todo"), col(31, "in_progress")])).toBe(60_000);
    expect(timeToStartOf(min(0), [col(3, "in_progress")])).toBe(3 * 60_000);
    expect(timeToStartOf(min(0), [col(0, "todo")])).toBeNull();
  });
  test("derived on the card with its priority and type", () => {
    const m = deriveCardMetrics(
      { ...input({ column: "in_progress", transitions: [col(0, "todo"), col(20, "in_progress")] }), card: { id: "c1", title: "Card", column: "in_progress", createdAt: min(0), mergeState: null, priority: "urgent", type: "bug" } },
      T0 + 30 * 60_000,
    );
    expect(m.timeToStartMs).toBe(20 * 60_000);
    expect(m.priority).toBe("urgent");
    expect(m.type).toBe("bug");
  });
  test("split urgent → none; a row with no priority counts as medium", () => {
    const row = (priority: CardMetrics["priority"], timeToStartMs: number | null) =>
      ({ ...deriveCardMetrics(input({ column: "todo" }), T0), ...(priority === undefined ? {} : { priority }), timeToStartMs }) as CardMetrics;
    const split = prioritySplit([row("urgent", 60_000), row("urgent", 180_000), row(undefined, 600_000), row("low", null)]);
    expect(split.map((p) => p.priority)).toEqual(["urgent", "high", "medium", "low", "none"]);
    expect(split[0]).toMatchObject({ cards: 2, started: 2, timeToStart: { count: 2 } });
    expect(split[2]).toMatchObject({ cards: 1, started: 1, timeToStart: { medianMs: 600_000 } });
    expect(split[3]).toMatchObject({ cards: 1, started: 0, timeToStart: { count: 0, medianMs: null } });
  });
});

describe("test runs' time queued (harness 2026-12-13)", () => {
  test("each started test run: request → start; the aggregate's spread and its cards", () => {
    const m = deriveCardMetrics(
      input({
        column: "test",
        transitions: [col(0, "test")],
        runs: [
          run("test", 70, 80, { requestedAt: min(5), test: { slot: "test", runMs: 600_000, durationMs: 600_000, failed: 0 } }),
          // Still queued: not started, so no time queued yet (Needs you flags it meanwhile).
          run("test", 0, 0, { state: "queued", requestedAt: min(90), startedAt: null, endedAt: null }),
        ],
      }),
      T0 + 100 * 60_000,
    );
    expect(m.testRuns.map((r) => r.queuedMs)).toEqual([65 * 60_000]);
    const a = aggregateMetrics([m]);
    expect(a.testQueued).toEqual({ count: 1, medianMs: 65 * 60_000, p90Ms: 65 * 60_000 });
    expect(a.behind.testQueued).toEqual(["c1"]);
  });
});
