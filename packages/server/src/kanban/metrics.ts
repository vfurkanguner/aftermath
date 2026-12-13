import {
  BOARD_COLUMNS,
  CARD_PRIORITIES,
  type CardPriority,
  type CardType,
  DEFAULT_CARD_PRIORITY,
  type PriorityMetrics,
  type BoardColumn,
  type BoardOutcomes,
  type BoardMetricsAggregates,
  type CardMetrics,
  type CardRateLimit,
  type CardStall,
  type CardTestRunMetrics,
  durationText,
  METRICS_TOP_STALLS,
  type MetricsLinkKey,
  type MetricsSpread,
  NEEDS_YOU_KINDS,
  RISK_LEVELS,
  type RiskLevel,
  type RiskLevelMetrics,
  stallLinkKey,
  type StallReasonCount,
  usdText,
} from "@aftermath/contracts";
import { outcomeLines } from "./outcomes.js";
import { stewardStallOf } from "./pipeline.js";
import { problemsSummaryLine } from "./problem-reports.js";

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
  /** C1 §3: the run is a rate-limit requeue when above 0 (Metrics 2). Absent: 0. */
  readonly rateLimitStreak?: number;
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
    /** Risk policy: the card's level (`CardRisk.level`); null: never read nor raised. */
    readonly risk?: RiskLevel | null;
    /** Card fields: the card's priority and type (null: not set). */
    readonly priority?: CardPriority;
    readonly type?: CardType | null;
  };
  /** Oldest first. */
  readonly transitions: ReadonlyArray<MetricsTransition>;
  readonly runs: ReadonlyArray<MetricsRun>;
  readonly ownerLines: ReadonlyArray<MetricsOwnerLine>;
  /** 2026-12-12: the steward's automatic action lines (`stewardStallOf`), oldest first. Absent: none. */
  readonly stewardLines?: ReadonlyArray<{ readonly at: string; readonly text: string }>;
  /** 2026-12-11: the card's pre-review e2e runs (`board_run_e2e`), oldest first. Absent: none. */
  readonly prechecks?: ReadonlyArray<MetricsPrecheck>;
}

/** One pre-review e2e run (`card_prechecks`): it counts toward the card's test time, never as a Test stage run. */
export interface MetricsPrecheck {
  readonly id: string;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly outcome: string;
  /** The report's slot (`whole-suite` or `test`), own time and failures; null when it kept none. */
  readonly slot: string | null;
  readonly runMs: number | null;
  readonly failed: number | null;
}

const IMPLEMENT_KINDS: ReadonlySet<string> = new Set(["first", "continue", "resume", "reply"]);
/** Runs only the owner asks for (Resume, a reply, a move that starts one, e2e setup). */
const OWNER_RUN_KINDS: ReadonlySet<string> = new Set(["first", "continue", "resume", "reply", "setup"]);
const NEEDS_OWNER: ReadonlySet<string> = new Set([...NEEDS_YOU_KINDS, "merge-conflict", "merge-failed"]);
/** The merge states that stop a card for the owner, as stall reasons. */
const MERGE_STALLS: Readonly<Record<string, string>> = {
  conflict: "merge-conflict",
  failed: "merge-failed",
  // 2026-12-11 (board steward): held while main is red (`recordStewardStall`); clears by itself.
  "main-red": "main-red",
};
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
  // Metrics 2: the last approval before the merge → the merge.
  const lastApproval = started
    .filter((r) => r.kind === "review" && r.verdict === "approve")
    .map((r) => ms(r.endedAt))
    .filter((t): t is number => t !== null && mergeTime !== null && t <= mergeTime)
    .sort((a, b) => b - a)[0];
  const approvedToMergeMs = span(lastApproval ?? null, mergeTime);

  const testRunMetrics: CardTestRunMetrics[] = testRuns.map((r) => ({
    runId: r.id,
    durationMs: r.test?.runMs ?? r.test?.durationMs ?? span(ms(r.startedAt), ms(r.endedAt)),
    scope: r.test === null ? null : r.test.slot === "whole-suite" ? "whole" : r.test.slot === "test" ? "affected" : null,
    passed: r.test === null || r.test.failed === null ? null : r.test.failed === 0 && r.state === "completed",
    // Harness 2026-12-13: its wait in the queue (request → start).
    ...queuedOf(r),
  }));
  // 2026-12-11: the agent's own pre-review runs take test slots and machine time too. A run still
  // going has no time yet; a stopped one counts what it ran.
  for (const p of input.prechecks ?? []) {
    if (p.outcome === "running") continue;
    testRunMetrics.push({
      runId: p.id,
      durationMs: p.runMs ?? span(ms(p.startedAt), ms(p.endedAt)),
      scope: p.slot === "whole-suite" ? "whole" : p.slot === "test" ? "affected" : null,
      passed: p.outcome === "passed" ? true : p.outcome === "failed" ? false : null,
      precheck: true,
    });
  }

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

  const stalls = [...stallsOf(transitions, input.runs, input.ownerLines, now), ...stewardStalls(input.stewardLines ?? [])].sort(
    (a, b) => ms(a.startedAt)! - ms(b.startedAt)!,
  );
  const timeToStartMs = timeToStartOf(card.createdAt, columnMoves);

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
    approvedToMergeMs,
    testRuns: testRunMetrics,
    cost: { inputTokens, outputTokens, costUsd, unknownCostTurns },
    stalls,
    rateLimit: rateLimitOf(input.runs, now),
    risk: card.risk ?? null,
    ...(card.priority === undefined ? {} : { priority: card.priority }),
    ...(card.type === undefined ? {} : { type: card.type }),
    timeToStartMs,
    recorded: false,
  };
};

/**
 * Card fields: from the card's last entry into To do before its first start (else its creation)
 * to that start (its first move into In progress); null: it never started.
 */
export const timeToStartOf = (
  createdAt: string,
  columnMoves: ReadonlyArray<Pick<MetricsTransition, "at" | "value">>,
): number | null => {
  const startIndex = columnMoves.findIndex((t) => t.value === "in_progress");
  if (startIndex === -1) return null;
  const start = ms(columnMoves[startIndex]!.at);
  const todo = columnMoves.slice(0, startIndex).reverse().find((t) => t.value === "todo");
  const from = ms(todo?.at ?? createdAt);
  return span(from, start);
};

/** Harness 2026-12-13: a started test run's time queued, request → start (`{}` when not known). */
const queuedOf = (r: Pick<MetricsRun, "requestedAt" | "startedAt">): { queuedMs?: number } => {
  const q = span(ms(r.requestedAt), ms(r.startedAt));
  return q === null ? {} : { queuedMs: q };
};

/** How long a rate-limit requeue waited: from its request to its start (else its end, else now). */
export const pauseMs = (r: Pick<MetricsRun, "requestedAt" | "startedAt" | "endedAt">, now: number): number =>
  span(ms(r.requestedAt), ms(r.startedAt) ?? ms(r.endedAt) ?? now) ?? 0;

/** Metrics 2: the runs that were rate-limit requeues, and the time they waited. */
export const rateLimitOf = (runs: ReadonlyArray<MetricsRun>, now: number): CardRateLimit => {
  const paused = runs.filter((r) => (r.rateLimitStreak ?? 0) > 0);
  return { pauses: paused.length, pausedMs: paused.reduce((n, r) => n + pauseMs(r, now), 0) };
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

/**
 * 2026-12-12: each automatic action of the steward (`stewardStallOf`: a merge conflict resolved
 * with no round, a catch-up with main, leftovers saved, rounds given back) as a stall it cleared
 * itself at once: the owner never acted.
 */
const stewardStalls = (lines: ReadonlyArray<{ readonly at: string; readonly text: string }>): CardStall[] =>
  lines.flatMap((l) => {
    const reason = stewardStallOf(l.text);
    return reason === null || ms(l.at) === null
      ? []
      : [{ reason, startedAt: l.at, clearedAt: l.at, durationMs: 0, ownerActed: false }];
  });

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

/**
 * The aggregates over `cards` (the window's rows). `outcomes` (2026-12-12): the window's outcomes,
 * when read; their broke-later cards are linked (`brokeLater`).
 */
export const aggregateMetrics = (cards: ReadonlyArray<CardMetrics>, outcomes?: BoardOutcomes): BoardMetricsAggregates => {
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

  // Metrics 2: the panel's extra numbers and the cards behind each.
  const stuck = cards.filter(isStuck);
  const testTime = { wholeMs: 0, affectedMs: 0, otherMs: 0 };
  for (const r of cards.flatMap((c) => c.testRuns)) {
    const d = r.durationMs ?? 0;
    if (r.scope === "whole") testTime.wholeMs += d;
    else if (r.scope === "affected") testTime.affectedMs += d;
    else testTime.otherMs += d;
  }
  const rateLimit = cards.reduce(
    (n, c) => ({ pauses: n.pauses + (c.rateLimit?.pauses ?? 0), pausedMs: n.pausedMs + (c.rateLimit?.pausedMs ?? 0) }),
    { pauses: 0, pausedMs: 0 },
  );
  const ids = (list: ReadonlyArray<CardMetrics>) => list.map((c) => c.cardId);
  const links: Record<MetricsLinkKey, ReadonlyArray<string>> = {
    cards: ids(cards),
    merged: ids(merged),
    reverted: ids(cards.filter((c) => c.reverted)),
    stuck: ids(stuck),
    firstPass: ids(merged.filter((c) => c.firstPassYield === true)),
    approvedToTest: ids(cards.filter((c) => c.approvedToTestMs !== null)),
    approvedToMerge: ids(cards.filter((c) => (c.approvedToMergeMs ?? null) !== null)),
    testWhole: ids(cards.filter((c) => c.testRuns.some((r) => r.scope === "whole"))),
    testAffected: ids(cards.filter((c) => c.testRuns.some((r) => r.scope === "affected"))),
    testQueued: ids(cards.filter((c) => c.testRuns.some((r) => r.queuedMs !== undefined))),
    cost: ids(cards.filter((c) => (c.cost.costUsd ?? 0) > 0)),
    rateLimit: ids(cards.filter((c) => (c.rateLimit?.pauses ?? 0) > 0)),
    brokeLater: (outcomes?.brokeLater ?? []).map((c) => c.cardId),
  };
  const behind: Record<string, ReadonlyArray<string>> = {};
  for (const [key, list] of Object.entries(links)) if (list.length > 0) behind[key] = list;
  for (const { reason } of topStallReasons) {
    behind[stallLinkKey(reason)] = ids(cards.filter((c) => c.stalls.some((s) => s.reason === reason)));
  }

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
    testQueued: spreadOf(notNull(cards.flatMap((c) => c.testRuns.map((r) => r.queuedMs ?? null)))),
    columns,
    costUsd: cards.reduce((n, c) => n + (c.cost.costUsd ?? 0), 0),
    costPerFinishedCardUsd:
      finishedCosts.length === 0 ? null : finishedCosts.reduce((n, c) => n + c, 0) / finishedCosts.length,
    topStallReasons,
    approvedToMerge: spreadOf(notNull(cards.map((c) => c.approvedToMergeMs ?? null))),
    stuck: stuck.length,
    testTime,
    rateLimit,
    behind,
    byRisk: riskSplit(cards),
    byPriority: prioritySplit(cards),
    ...(outcomes === undefined ? {} : { outcomes }),
  };
};

/**
 * Card fields: cards and time-to-start per priority, urgent → none. A row from before the fields
 * counts as the default (Medium).
 */
export const prioritySplit = (cards: ReadonlyArray<CardMetrics>): ReadonlyArray<PriorityMetrics> =>
  CARD_PRIORITIES.map((priority) => {
    const mine = cards.filter((c) => (c.priority ?? DEFAULT_CARD_PRIORITY) === priority);
    const waits = mine.map((c) => c.timeToStartMs ?? null).filter((v): v is number => v !== null);
    return { priority, cards: mine.length, started: waits.length, timeToStart: spreadOf(waits) };
  });

/**
 * Risk policy: first-pass yield and cost per level, light → strict. A card whose level was never
 * read (or a row from before the policy) counts as `normal`, the level its pipeline followed.
 */
export const riskSplit = (cards: ReadonlyArray<CardMetrics>): ReadonlyArray<RiskLevelMetrics> =>
  RISK_LEVELS.map((level) => {
    const mine = cards.filter((c) => (c.risk ?? "normal") === level);
    const merged = mine.filter((c) => c.merged);
    const finishedCosts = mine
      .filter((c) => c.finishedAt !== null)
      .map((c) => c.cost.costUsd)
      .filter((v): v is number => v !== null);
    return {
      level,
      cards: mine.length,
      merged: merged.length,
      firstPassYieldPct:
        merged.length === 0 ? null : round2((100 * merged.filter((c) => c.firstPassYield === true).length) / merged.length),
      costUsd: mine.reduce((n, c) => n + (c.cost.costUsd ?? 0), 0),
      costPerFinishedCardUsd:
        finishedCosts.length === 0 ? null : finishedCosts.reduce((n, c) => n + c, 0) / finishedCosts.length,
    };
  });

/** Metrics 2: a card stuck now: a stall still set, and not in Done (a deleted card's row never is). */
export const isStuck = (c: CardMetrics): boolean =>
  !c.recorded && c.column !== "done" && c.stalls.some((s) => s.clearedAt === null);

/** Newest first: finished cards by when they finished, the others by when they were made. */
export const byNewest = (a: CardMetrics, b: CardMetrics): number =>
  (ms(b.finishedAt ?? b.createdAt) ?? 0) - (ms(a.finishedAt ?? a.createdAt) ?? 0);

/**
 * Whether a row belongs to a window starting at `since` (epoch ms; null: no window): a card
 * reverted in it (a reverted card is parked in Backlog); a finished card that finished in it; one
 * not finished while it is on the way (To do … Merge), or made in it. `goneAt`: when a deleted
 * card's row was recorded (Follow-ups 5.3): one deleted unfinished was on the way only until then,
 * so a window starting after its delete leaves it out (else it counts as on the way for ever).
 */
export const inWindow = (c: CardMetrics, since: number | null, goneAt: string | null = null): boolean => {
  if (since === null) return true;
  if ((ms(c.revertedAt) ?? -Infinity) >= since) return true;
  if (c.finishedAt !== null) return (ms(c.finishedAt) ?? 0) >= since;
  if (c.column !== "backlog") return goneAt === null || (ms(goneAt) ?? Infinity) >= since;
  return (ms(c.createdAt) ?? 0) >= since;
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

// Shared with the metrics panel (contracts), so the panel and the summaries agree.
export { durationText, usdText };

const spreadText = (s: MetricsSpread): string | null =>
  s.medianMs === null ? null : `median ${durationText(s.medianMs)} (p90 ${durationText(s.p90Ms ?? s.medianMs)}, ${s.count} card${s.count === 1 ? "" : "s"})`;

const STUCK_IN_SUMMARY = 5;

/**
 * Metrics 2: the board's numbers as a few ready-to-read sentences (the owner asks "how are we
 * doing?" and `board_metrics` answers in one call).
 */
export const metricsSummary = (m: {
  readonly since: string | null;
  readonly at: string;
  readonly cards: ReadonlyArray<CardMetrics>;
  readonly aggregates: BoardMetricsAggregates;
}): string => {
  const a = m.aggregates;
  const lines: string[] = [];
  const sinceMs = ms(m.since);
  const atMs = ms(m.at);
  const period =
    sinceMs === null || atMs === null
      ? "All time"
      : `Since ${m.since!.slice(0, 10)} (${durationText(atMs - sinceMs)})`;
  lines.push(`${period}: ${a.cards} card${a.cards === 1 ? "" : "s"}, ${a.finished} finished.`);
  const yieldText = a.firstPassYieldPct === null ? "" : `, first-pass yield ${Math.round(a.firstPassYieldPct)}% (mean ${a.meanRounds ?? 0} fix rounds)`;
  lines.push(`${a.merged} merged${yieldText}; ${a.reverted} reverted; ${a.stuck} stuck now.`);
  const toTest = spreadText(a.approvedToTest);
  const toMerge = spreadText(a.approvedToMerge);
  if (toTest !== null || toMerge !== null) {
    lines.push(
      `Waits from review approved: to test start ${toTest ?? "none yet"}; to merged ${toMerge ?? "none yet"}.`,
    );
  }
  // Harness 2026-12-13: how long test runs waited in the queue.
  const queued = a.testQueued === undefined ? null : spreadText(a.testQueued);
  if (queued !== null) lines.push(`Test runs queued: ${queued}.`);
  const t = a.testTime;
  if (t.wholeMs + t.affectedMs + t.otherMs > 0) {
    lines.push(
      `Test runs: ${durationText(t.wholeMs + t.affectedMs + t.otherMs)} (whole suite ${durationText(t.wholeMs)}, affected tests ${durationText(t.affectedMs)}).`,
    );
  }
  const perCard = a.costPerFinishedCardUsd === null ? "" : `, ${usdText(a.costPerFinishedCardUsd)} per finished card`;
  lines.push(`Cost: ${usdText(a.costUsd)} total${perCard}.`);
  const byLevel = (a.byRisk ?? []).filter((r) => r.cards > 0);
  if (byLevel.some((r) => r.level !== "normal")) {
    lines.push(
      `By risk level: ${byLevel
        .map(
          (r) =>
            `${r.level} ${r.cards} card${r.cards === 1 ? "" : "s"}${r.firstPassYieldPct === null ? "" : `, first-pass ${Math.round(r.firstPassYieldPct)}%`}${
              r.costPerFinishedCardUsd === null ? "" : `, ${usdText(r.costPerFinishedCardUsd)} per finished card`
            }`,
        )
        .join("; ")}.`,
    );
  }
  // Card fields: how long each priority waited to start (the priorities that started any), once
  // there are two to compare.
  const byPriority = (a.byPriority ?? []).filter((p) => p.timeToStart.medianMs !== null);
  if (byPriority.length > 1) {
    lines.push(
      `Time to start by priority: ${byPriority
        .map((p) => `${p.priority} median ${durationText(p.timeToStart.medianMs ?? 0)} (${p.started} started)`)
        .join("; ")}.`,
    );
  }
  if (a.rateLimit.pauses > 0) {
    lines.push(`Rate-limit pauses: ${a.rateLimit.pauses} (${durationText(a.rateLimit.pausedMs)} lost).`);
  }
  if (a.outcomes !== undefined) lines.push(...outcomeLines(a.outcomes));
  const problemLine = problemsSummaryLine(a.problems ?? []);
  if (problemLine !== null) lines.push(problemLine);
  if (a.topStallReasons.length > 0) {
    lines.push(
      `Top stall reasons: ${a.topStallReasons.map((r) => `${r.reason} ×${r.count}${r.ownerActed > 0 ? ` (owner acted ${r.ownerActed})` : ""}`).join(", ")}.`,
    );
  }
  const stuck = m.cards.filter(isStuck);
  if (stuck.length > 0) {
    const named = stuck.slice(0, STUCK_IN_SUMMARY).map((c) => {
      const open = c.stalls.find((s) => s.clearedAt === null);
      return `“${c.title}” (${open?.reason ?? "stalled"}, ${durationText(open?.durationMs ?? 0)})`;
    });
    const more = stuck.length > STUCK_IN_SUMMARY ? ` and ${stuck.length - STUCK_IN_SUMMARY} more` : "";
    lines.push(`Stuck: ${named.join(", ")}${more}.`);
  }
  return lines.join("\n");
};

/** `board_metrics`'s result: a summary, the aggregates and the newest cards, the long lists capped. */
export const metricsToolResult = (m: {
  readonly since: string | null;
  readonly at: string;
  readonly cards: ReadonlyArray<CardMetrics>;
  readonly aggregates: BoardMetricsAggregates;
}) => ({
  summary: metricsSummary(m),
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
    approvedToMergeMs: c.approvedToMergeMs ?? null,
    rateLimit: c.rateLimit ?? null,
    testRuns: c.testRuns.map((r) => ({
      durationMs: r.durationMs,
      scope: r.scope,
      passed: r.passed,
      ...(r.precheck ? { precheck: true } : {}),
      ...(r.queuedMs === undefined ? {} : { queuedMs: r.queuedMs }),
    })),
    cost: c.cost,
    stalls: c.stalls,
    ...(c.recorded ? { deleted: true } : {}),
  })),
});
