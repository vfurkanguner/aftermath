import {
  type Board,
  type BoardOutcomes,
  type BoardReport,
  type BoardReportCard,
  type BoardReportStuck,
  type CardMetrics,
  type CardRateLimit,
  NOTIFY_BODY_MAX,
  NOTIFY_TITLE_MAX,
  needsYouOf,
} from "@aftermath/contracts";
import { durationText, usdText } from "./metrics.js";
import { outcomeLines } from "./outcomes.js";

/*
 * Metrics 2 (roadmap C4): the daily board report, built from the numbers (no agent turn). Pure:
 * `db/board-reports.ts` reads the rows and stores the result, the scheduler's `board-report` task
 * runs it, and `notify/report-notices.ts` folds the reports of one tick into one notification.
 */

/** A report with no previous one covers the day before it. */
export const REPORT_FIRST_PERIOD_MS = 86_400_000;
/** Cards a list of the report's text names; the rest are counted. */
const NAMED_MAX = 5;

const ms = (iso: string | null | undefined): number | null => {
  if (iso === null || iso === undefined) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
};
const within = (iso: string | null, since: number, now: number): boolean => {
  const t = ms(iso);
  return t !== null && t >= since && t <= now;
};

/** The board's cards that wait for the owner now, with the one action that unblocks each (`needsYouOf`). */
export const stuckOf = (board: Pick<Board, "cards" | "autoRounds">): BoardReportStuck[] =>
  board.cards.flatMap((card) => {
    const needs = needsYouOf(card, board.autoRounds);
    if (needs === null) return [];
    const action = needs.action === "open-card" && needs.targetTitle !== undefined ? `${needs.actionLabel}: “${needs.targetTitle}”` : needs.actionLabel;
    return [{ cardId: card.id, title: card.title, reason: needs.reason, action }];
  });

export interface ReportInput {
  readonly id: string;
  readonly projectId: string;
  readonly sinceMs: number;
  readonly nowMs: number;
  /** Every card's metrics (no window): merges and reverts are picked by their own times. */
  readonly cards: ReadonlyArray<CardMetrics>;
  readonly stuck: ReadonlyArray<BoardReportStuck>;
  /** Rate-limit pauses of the period's requeued runs. */
  readonly rateLimit: CardRateLimit;
  /** $ of the project's turns in the period. */
  readonly costUsd: number;
  /** 2026-12-12: the period's outcomes (main red after a merge, what broke later, findings). */
  readonly outcomes?: BoardOutcomes;
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

const named = (cards: ReadonlyArray<{ readonly title: string }>): string => {
  const shown = cards.slice(0, NAMED_MAX).map((c) => `“${c.title}”`);
  return cards.length > NAMED_MAX ? `${shown.join(", ")} and ${cards.length - NAMED_MAX} more` : shown.join(", ");
};

/** "6 merged, 1 stuck" (a revert is named only when there is one). */
export const reportHeadline = (r: { readonly merged: number; readonly reverted: number; readonly stuck: number }): string =>
  [`${r.merged} merged`, ...(r.reverted > 0 ? [`${r.reverted} reverted`] : []), `${r.stuck} stuck`].join(", ");

export const buildBoardReport = (input: ReportInput): BoardReport => {
  const { sinceMs, nowMs } = input;
  const byTime = (at: (c: CardMetrics) => string | null) => (a: CardMetrics, b: CardMetrics) => (ms(at(a)) ?? 0) - (ms(at(b)) ?? 0);
  const card = (c: CardMetrics): BoardReportCard => ({ cardId: c.cardId, title: c.title });
  const merged = input.cards
    .filter((c) => c.merged && within(c.mergedAt, sinceMs, nowMs))
    .sort(byTime((c) => c.mergedAt))
    .map(card);
  const reverted = input.cards
    .filter((c) => c.reverted && within(c.revertedAt, sinceMs, nowMs))
    .sort(byTime((c) => c.revertedAt))
    .map(card);
  const stuck = [...input.stuck];
  const headline = reportHeadline({ merged: merged.length, reverted: reverted.length, stuck: stuck.length });

  const lines: string[] = [];
  lines.push(merged.length === 0 ? "Nothing merged." : `Merged: ${named(merged)}.`);
  if (reverted.length > 0) lines.push(`Reverted: ${named(reverted)}.`);
  if (stuck.length === 0) lines.push("Nothing is stuck.");
  else {
    lines.push(`Stuck: ${plural(stuck.length, "card")}.`);
    for (const s of stuck.slice(0, NAMED_MAX)) lines.push(`• “${s.title}”: ${s.reason}. ${s.action}.`);
    if (stuck.length > NAMED_MAX) lines.push(`• and ${stuck.length - NAMED_MAX} more.`);
  }
  if (input.rateLimit.pauses > 0) {
    lines.push(`Rate-limit pauses: ${input.rateLimit.pauses} (${durationText(input.rateLimit.pausedMs)} lost).`);
  }
  if (input.outcomes !== undefined) lines.push(...outcomeLines(input.outcomes));
  lines.push(`Spent: ${usdText(input.costUsd)}.`);

  return {
    id: input.id,
    projectId: input.projectId,
    at: new Date(nowMs).toISOString(),
    since: new Date(sinceMs).toISOString(),
    merged,
    reverted,
    stuck,
    rateLimit: input.rateLimit,
    costUsd: input.costUsd,
    ...(input.outcomes === undefined ? {} : { outcomes: input.outcomes }),
    headline,
    text: lines.join("\n"),
  };
};

/** One report waiting for the notification, with its project's name. */
export interface ReportNoticeEntry {
  readonly report: BoardReport;
  readonly projectName: string | undefined;
}

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/**
 * The one notification for a batch of reports (one tick's, coalesced): the summed headline as
 * the title ("Aftermath: 6 merged, 1 stuck"), and as the body the stuck cards' reasons (one
 * project) or each project's headline (several), then the time lost to rate limits and $ spent.
 */
export const reportNotice = (entries: ReadonlyArray<ReportNoticeEntry>): { readonly title: string; readonly body: string } => {
  const sum = (f: (r: BoardReport) => number) => entries.reduce((n, e) => n + f(e.report), 0);
  const title = clip(
    `Aftermath: ${reportHeadline({ merged: sum((r) => r.merged.length), reverted: sum((r) => r.reverted.length), stuck: sum((r) => r.stuck.length) })}`,
    NOTIFY_TITLE_MAX,
  );
  const parts: string[] = [];
  if (entries.length === 1) {
    const r = entries[0]!.report;
    if (entries[0]!.projectName !== undefined) parts.push(entries[0]!.projectName);
    for (const s of r.stuck.slice(0, 2)) parts.push(`“${s.title}”: ${s.reason}`);
    if (r.stuck.length > 2) parts.push(`${r.stuck.length - 2} more stuck`);
  } else {
    for (const e of entries) parts.push(`${e.projectName ?? "A project"}: ${e.report.headline}`);
  }
  const pauses = sum((r) => r.rateLimit.pauses);
  if (pauses > 0) parts.push(`${plural(pauses, "rate-limit pause")} (${durationText(sum((r) => r.rateLimit.pausedMs))})`);
  parts.push(`${usdText(sum((r) => r.costUsd))} spent`);
  return { title, body: clip(parts.join(" · "), NOTIFY_BODY_MAX) };
};
