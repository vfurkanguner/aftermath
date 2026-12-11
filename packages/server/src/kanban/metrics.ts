import {
  BOARD_COLUMNS,
  type BoardColumn,
  type BoardMetricsAggregates,
  type CardMetrics,
  type CardStall,
  type CardTestRunMetrics,
  METRICS_TOP_STALLS,
  type MetricsSpread,
  NEEDS_YOU_KINDS,
  type StallReasonCount,
} from "@aftermath/contracts";

/*
 * Metrics 1 (roadmap C4): a card's pipeline numbers, derived from what the board already stores.
 * Pure: the repository (`db/card-metrics.ts`) reads the rows, this turns them into `CardMetrics`
 * and the aggregates. Every time is an ISO string; a time that does not parse counts as absent.
 */

/** One `card_transitions` row: a column, attention or merge state the card took, or an owner marker. */
export interface MetricsTransition {
  readonly at: string;
  readonly field: "column" | "attention" | "merge" | "owner";
  /** The new value; null: the attention or merge state was cleared. */
  readonly value: string | null;
  /** Seeded by 0058 from the card's state then (its history before 0058 is not known). */
  readonly seeded?: boolean;
}

/** One run of the card, with the parts of its reports the metrics read and its turn's usage. */
export interface MetricsRun {
  readonly id: string;
  readonly kind: string;
  readonly state: string;
  readonly requestedAt: string;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly depth: number;
  readonly caller: string | null;
  /** A review run's verdict (`review_report.verdict`); null: none. */
  readonly verdict: string | null;
  /** A test run's report, when it has one. */
  readonly test: {
    readonly slot: string | null;
    readonly runMs: number | null;
    readonly durationMs: number | null;
    readonly failed: number | null;
  } | null;
  readonly usage: {
    readonly turns: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
    /** Σ known costs; null: none known. */
    readonly costUsd: number | null;
    readonly unknownCostTurns: number;
  };
}

/** An activity line that says the owner acted ("… by the owner", "… for the owner (chat …)"). */
export interface MetricsOwnerLine {
  readonly at: string;
}

export interface MetricsInput {
  readonly card: {
    readonly id: string;
    readonly title: string;
    readonly column: BoardColumn;
    readonly createdAt: string;
    readonly mergeState: string | null;
  };
  /** Oldest first. */
  readonly transitions: ReadonlyArray<MetricsTransition>;
  readonly runs: ReadonlyArray<MetricsRun>;
  readonly ownerLines: ReadonlyArray<MetricsOwnerLine>;
}

const IMPLEMENT_KINDS: ReadonlySet<string> = new Set(["first", "continue", "resume", "reply"]);
/** Runs only the owner asks for (Resume, a reply, a move that starts one, e2e setup). */
const OWNER_RUN_KINDS: ReadonlySet<string> = new Set(["first", "continue", "resume", "reply", "setup"]);
const NEEDS_OWNER: ReadonlySet<string> = new Set([...NEEDS_YOU_KINDS, "merge-conflict", "merge-failed"]);
/** The merge states that stop a card for the owner, as stall reasons. */
const MERGE_STALLS: Readonly<Record<string, string>> = { conflict: "merge-conflict", failed: "merge-failed" };
/** An owner action this close after a stall cleared still counts as what cleared it (the clear is written after the action). */
const OWNER_SLACK_MS = 5_000;

const ms = (iso: string | null | undefined): number | null => {
  if (iso === null || iso === undefined) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
};
const span = (from: number | null, to: number | null): number | null =>
  from === null || to === null ? null : Math.max(0, to - from);

/** The card's metrics at `now` (epoch ms). */
export const deriveCardMetrics = (input: MetricsInput, now: number): CardMetrics => {
  const { card } = input;
  const transitions = [...input.transitions]
    .filter((t) => ms(t.at) !== null)
    .sort((a, b) => ms(a.at)! - ms(b.at)!);
  const started = input.runs.filter((r) => r.startedAt !== null);

  // Runs of each kind; merge checks are the queue's `merging` passes (no run row of their own).
  const runs = { implement: 0, review: 0, test: 0, fix: 0, mergeCheck: 0 };
  for (const r of started) {
    if (IMPLEMENT_KINDS.has(r.kind)) runs.implement++;
    else if (r.kind === "review") runs.review++;
    else if (r.kind === "test" || r.kind === "setup") runs.test++;
    else if (r.kind === "fix") runs.fix++;
  }
  runs.mergeCheck = transitions.filter((t) => t.field === "merge" && t.value === "merging").length;

  // Time in each column: from each column transition to the next (the last one to now).
  const columnMs: Record<string, number> = {};
  const columnMoves = transitions.filter((t) => t.field === "column" && t.value !== null);
  columnMoves.forEach((t, i) => {
    const from = ms(t.at)!;
    const to = i + 1 < columnMoves.length ? ms(columnMoves[i + 1]!.at)! : now;
    columnMs[t.value!] = (columnMs[t.value!] ?? 0) + Math.max(0, to - from);
  });

  const lastDone = [...columnMoves].reverse().find((t) => t.value === "done");
  const finishedAt = card.column === "done" ? (lastDone?.at ?? null) : null;
  const mergedMove = [...transitions].reverse().find((t) => t.field === "merge" && t.value === "merged");
  const revertedMove = [...transitions].reverse().find((t) => t.field === "merge" && t.value === "reverted");
  const reverted = revertedMove !== undefined || card.mergeState === "reverted";
  const mergedAt = mergedMove?.at ?? null;
  // On main: the merge queue merged it. A card in Done without a merge (dragged there, nothing to
  // merge) is finished, not merged, except one already there before 0058 (its merge not known).
  const merged = mergedAt !== null || reverted || (card.column === "done" && lastDone?.seeded === true);
  const firstPassYield = merged ? runs.fix === 0 : null;

  // Review approved → the next test run's start (the last approval that has one).
  const testRuns = started.filter((r) => r.kind === "test");
  let approvedToTestMs: number | null = null;
  for (const review of started.filter((r) => r.kind === "review" && r.verdict === "approve" && r.endedAt !== null)) {
    const approved = ms(review.endedAt)!;
    const next = testRuns.map((r) => ms(r.startedAt)!).filter((t) => t >= approved).sort((a, b) => a - b)[0];
    if (next !== undefined) approvedToTestMs = next - approved;
  }
  // The last test run's end → the merge (the queue's `merged`, else the move into Done).
  const mergeTime = ms(mergedAt) ?? (merged ? ms(lastDone?.at) : null);
  const lastTestEnd = testRuns
    .map((r) => ms(r.endedAt))
    .filter((t): t is number => t !== null && (mergeTime === null || t <= mergeTime))
    .sort((a, b) => b - a)[0];
  const testToMergeMs = span(lastTestEnd ?? null, mergeTime);

  const testRunMetrics: CardTestRunMetrics[] = testRuns.map((r) => ({
    runId: r.id,
    durationMs: r.test?.runMs ?? r.test?.durationMs ?? span(ms(r.startedAt), ms(r.endedAt)),
    scope: r.test === null ? null : r.test.slot === "whole-suite" ? "whole" : r.test.slot === "test" ? "affected" : null,
    passed: r.test === null || r.test.failed === null ? null : r.test.failed === 0 && r.state === "completed",
  }));

  // Cost: every run's turn, review runs included.
  let inputTokens = 0;
  let outputTokens = 0;
  let known: number | null = null;
  let unknownCostTurns = 0;
  let turns = 0;
  for (const r of input.runs) {
    turns += r.usage.turns;
    inputTokens += r.usage.inputTokens;
    outputTokens += r.usage.outputTokens;
    unknownCostTurns += r.usage.unknownCostTurns;
    if (r.usage.costUsd !== null) known = (known ?? 0) + r.usage.costUsd;
  }
  const costUsd = turns === 0 ? 0 : turns === unknownCostTurns ? null : (known ?? 0);

  const stalls = stallsOf(transitions, input.runs, input.ownerLines, now);

  return {
    cardId: card.id,
    title: card.title,
    column: card.column,
    createdAt: card.createdAt,
    finishedAt,
    merged,
    mergedAt: mergedAt ?? (merged ? (lastDone?.at ?? null) : null),
    reverted,
    revertedAt: revertedMove?.at ?? null,
    firstPassYield,
    rounds: runs.fix,
    runs,
    columnMs,
    approvedToTestMs,
    testToMergeMs,
    testRuns: testRunMetrics,
    cost: { inputTokens, outputTokens, costUsd, unknownCostTurns },
    stalls,
    recorded: false,
  };
};

/** The owner's own moves and replies, as epoch ms: the rounds resets, owner-only runs and owner lines. */
const ownerTimes = (
  transitions: ReadonlyArray<MetricsTransition>,
  runs: ReadonlyArray<MetricsRun>,
  lines: ReadonlyArray<MetricsOwnerLine>,
): number[] => [
  ...transitions.filter((t) => t.field === "owner").map((t) => ms(t.at)),
  ...runs
    .filter((r) => OWNER_RUN_KINDS.has(r.kind) && r.depth === 0 && r.caller !== "remote-non-owner")
    .map((r) => ms(r.requestedAt)),
  ...lines.map((l) => ms(l.at)),
].filter((t): t is number => t !== null);

const stallsOf = (
  transitions: ReadonlyArray<MetricsTransition>,
  runs: ReadonlyArray<MetricsRun>,
  lines: ReadonlyArray<MetricsOwnerLine>,
  now: number,
): CardStall[] => {
  const owner = ownerTimes(transitions, runs, lines);
  const stalls: CardStall[] = [];
  const open = new Map<"attention" | "merge", { reason: string; at: string }>();
  const close = (field: "attention" | "merge", at: string | null) => {
    const current = open.get(field);
    if (current === undefined) return;
    open.delete(field);
    const from = ms(current.at)!;
    const to = at === null ? now : ms(at)!;
    // The cancelled attention is an archive, not a stall.
    if (current.reason === "cancelled") return;
    const acted = owner.some((t) => t >= from && t <= to + (at === null ? 0 : OWNER_SLACK_MS));
    stalls.push({
      reason: current.reason,
      startedAt: current.at,
      clearedAt: at,
      durationMs: Math.max(0, to - from),
      ownerActed: acted || (at === null && NEEDS_OWNER.has(current.reason)),
    });
  };
  for (const t of transitions) {
    if (t.field === "attention") {
      const reason = t.value;
      if (reason !== null && open.get("attention")?.reason === reason) continue;
      close("attention", t.at);
      if (reason !== null) open.set("attention", { reason, at: t.at });
    } else if (t.field === "merge") {
      const reason = t.value === null ? null : (MERGE_STALLS[t.value] ?? null);
      if (reason !== null && open.get("merge")?.reason === reason) continue;
      close("merge", t.at);
      if (reason !== null) open.set("merge", { reason, at: t.at });
    }
  }
  close("attention", null);
  close("merge", null);
  return stalls.sort((a, b) => ms(a.startedAt)! - ms(b.startedAt)!);
};

/** Nearest-rank percentile `p` (0..1) of `values`; null when empty. */
export const percentile = (values: ReadonlyArray<number>, p: number): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil(p * sorted.length));
  return sorted[rank - 1]!;
};

export const spreadOf = (values: ReadonlyArray<number>): MetricsSpread => ({
  count: values.length,
  medianMs: percentile(values, 0.5),
  p90Ms: percentile(values, 0.9),
});

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** The aggregates over `cards` (the window's rows). */
export const aggregateMetrics = (cards: ReadonlyArray<CardMetrics>): BoardMetricsAggregates => {
  const merged = cards.filter((c) => c.merged);
  const finished = cards.filter((c) => c.finishedAt !== null);
  const notNull = (values: ReadonlyArray<number | null>) => values.filter((v): v is number => v !== null);

  const columns: Record<string, MetricsSpread> = {};
  for (const column of BOARD_COLUMNS) {
    const values = notNull(cards.map((c) => c.columnMs[column] ?? null));
    if (values.length > 0) columns[column] = spreadOf(values);
  }

  const byReason = new Map<string, { count: number; ownerActed: number; durations: number[] }>();
  for (const stall of cards.flatMap((c) => c.stalls)) {
    const entry = byReason.get(stall.reason) ?? { count: 0, ownerActed: 0, durations: [] };
    entry.count++;
    if (stall.ownerActed) entry.ownerActed++;
    entry.durations.push(stall.durationMs);
    byReason.set(stall.reason, entry);
  }
  const topStallReasons: StallReasonCount[] = [...byReason.entries()]
    .map(([reason, e]) => ({ reason, count: e.count, ownerActed: e.ownerActed, medianMs: percentile(e.durations, 0.5) }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason))
    .slice(0, METRICS_TOP_STALLS);

  const finishedCosts = notNull(finished.map((c) => c.cost.costUsd));
  return {
    cards: cards.length,
    finished: finished.length,
    merged: merged.length,
    reverted: cards.filter((c) => c.reverted).length,
    firstPassYieldPct: merged.length === 0 ? null : round2((100 * merged.filter((c) => c.firstPassYield === true).length) / merged.length),
    meanRounds: merged.length === 0 ? null : round2(merged.reduce((n, c) => n + c.rounds, 0) / merged.length),
    approvedToTest: spreadOf(notNull(cards.map((c) => c.approvedToTestMs))),
    testToMerge: spreadOf(notNull(cards.map((c) => c.testToMergeMs))),
    testRun: spreadOf(notNull(cards.flatMap((c) => c.testRuns.map((r) => r.durationMs)))),
    columns,
    costUsd: cards.reduce((n, c) => n + (c.cost.costUsd ?? 0), 0),
    costPerFinishedCardUsd:
      finishedCosts.length === 0 ? null : finishedCosts.reduce((n, c) => n + c, 0) / finishedCosts.length,
    topStallReasons,
  };
};

/** Newest first: finished cards by when they finished, the others by when they were made. */
export const byNewest = (a: CardMetrics, b: CardMetrics): number =>
  (ms(b.finishedAt ?? b.createdAt) ?? 0) - (ms(a.finishedAt ?? a.createdAt) ?? 0);

/**
 * Whether a row belongs to a window starting at `since` (epoch ms; null: no window): a card
 * reverted in it (a reverted card is parked in Backlog); a finished card that finished in it; one
 * not finished while it is on the way (To do … Merge), or made in it.
 */
export const inWindow = (c: CardMetrics, since: number | null): boolean => {
  if (since === null) return true;
  if ((ms(c.revertedAt) ?? -Infinity) >= since) return true;
  if (c.finishedAt !== null) return (ms(c.finishedAt) ?? 0) >= since;
  return c.column !== "backlog" || (ms(c.createdAt) ?? 0) >= since;
};

/** The most cards `board_metrics` lists (the aggregates cover every card of the window). */
export const METRICS_TOOL_CARDS_MAX = 30;

/**
 * `board_metrics`'s `since`: a number of days (`30d`, `7`) back from `now`, or an ISO date.
 * Absent: no window. Returns null for no window, `"invalid"` for neither.
 */
export const parseSince = (raw: string | undefined, now: number): number | null | "invalid" => {
  if (raw === undefined || raw.trim() === "") return null;
  const days = /^\s*(\d{1,4})\s*d?\s*$/i.exec(raw);
  if (days !== null) return now - Number(days[1]) * 86_400_000;
  const t = Date.parse(raw);
  return Number.isNaN(t) ? "invalid" : t;
};

/** `board_metrics`'s result: the aggregates and the newest cards, the long lists capped. */
export const metricsToolResult = (m: {
  readonly since: string | null;
  readonly at: string;
  readonly cards: ReadonlyArray<CardMetrics>;
  readonly aggregates: BoardMetricsAggregates;
}) => ({
  since: m.since,
  at: m.at,
  aggregates: m.aggregates,
  cardsShown: Math.min(m.cards.length, METRICS_TOOL_CARDS_MAX),
  cards: m.cards.slice(0, METRICS_TOOL_CARDS_MAX).map((c) => ({
    id: c.cardId,
    title: c.title,
    column: c.column,
    finishedAt: c.finishedAt,
    merged: c.merged,
    reverted: c.reverted,
    firstPassYield: c.firstPassYield,
    rounds: c.rounds,
    runs: c.runs,
    columnMs: c.columnMs,
    approvedToTestMs: c.approvedToTestMs,
    testToMergeMs: c.testToMergeMs,
    testRuns: c.testRuns.map((r) => ({ durationMs: r.durationMs, scope: r.scope, passed: r.passed })),
    cost: c.cost,
    stalls: c.stalls,
    ...(c.recorded ? { deleted: true } : {}),
  })),
});
