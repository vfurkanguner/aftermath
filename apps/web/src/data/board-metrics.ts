import {
  type BoardMetrics,
  type BoardReports,
  CARD_PRIORITY_LABELS,
  type CardMetrics,
  durationText,
  type MetricsLinkKey,
  type MetricsSpread,
  PROBLEM_KIND_COPY,
  RISK_LEVEL_LABELS,
  stallLinkKey,
  usdText,
} from "@aftermath/contracts";
import { call } from "./connection";

/*
 * Metrics 2 (roadmap C4): the side panel's Metrics tab. The numbers come from `BoardMetrics` (the
 * window's cards and aggregates, each number with the cards behind it) and the daily reports from
 * `BoardReports`; both are the owner's (owner-remote RPCs). Read when the tab opens, its range
 * changes or the owner refreshes it; nothing here is pushed.
 */

export const METRICS_RANGES = ["today", "7d", "30d"] as const;
export type MetricsRange = (typeof METRICS_RANGES)[number];
export const METRICS_RANGE_LABELS: Readonly<Record<MetricsRange, string>> = { today: "Today", "7d": "7 days", "30d": "30 days" };

const DAY_MS = 86_400_000;

/** The range's start as ISO: today's local midnight, or 7 / 30 days back from `nowMs`. */
export const sinceOf = (range: MetricsRange, nowMs: number): string => {
  if (range === "today") {
    const d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    return d.toISOString();
  }
  return new Date(nowMs - (range === "7d" ? 7 : 30) * DAY_MS).toISOString();
};

// The same words as the server's summary and reports (one copy, in contracts).
export { durationText, usdText };

const NONE = "–";

/**
 * One number of the panel: what it is, its value, a line under it, and the `behind` key of its
 * cards (null: no card list counts it, so it opens none).
 */
export interface PanelNumber {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly hint: string | null;
  readonly link: string | null;
}

const spread = (s: MetricsSpread): { value: string; hint: string | null } =>
  s.medianMs === null
    ? { value: NONE, hint: null }
    : { value: durationText(s.medianMs), hint: `median · p90 ${durationText(s.p90Ms ?? s.medianMs)} · ${s.count} card${s.count === 1 ? "" : "s"}` };

const EMPTY_SPREAD: MetricsSpread = { count: 0, medianMs: null, p90Ms: null };

const link = (key: MetricsLinkKey): string => key;

/** The panel's numbers, in the order shown. */
export const panelNumbers = (m: BoardMetrics): PanelNumber[] => {
  const a = m.aggregates;
  const toTest = spread(a.approvedToTest);
  const toMerge = spread(a.approvedToMerge);
  const t = a.testTime;
  return [
    {
      id: "yield",
      label: "First-pass yield",
      value: a.firstPassYieldPct === null ? NONE : `${Math.round(a.firstPassYieldPct)}%`,
      hint: a.merged === 0 ? "nothing merged" : `of ${a.merged} merged · ${a.meanRounds ?? 0} fix rounds on average`,
      link: link("firstPass"),
    },
    { id: "merged", label: "Merged", value: String(a.merged), hint: null, link: link("merged") },
    { id: "reverted", label: "Reverted", value: String(a.reverted), hint: null, link: link("reverted") },
    { id: "stuck", label: "Stuck", value: String(a.stuck), hint: a.stuck === 0 ? null : "waiting for you now", link: link("stuck") },
    { id: "approvedToTest", label: "Approved → test", ...toTest, link: link("approvedToTest") },
    // Harness 2026-12-13: how long test runs waited for their slots (request → start).
    { id: "testQueued", label: "Test run queued", ...spread(a.testQueued ?? EMPTY_SPREAD), link: link("testQueued") },
    { id: "approvedToMerge", label: "Approved → merged", ...toMerge, link: link("approvedToMerge") },
    { id: "testWhole", label: "Whole-suite runs", value: durationText(t.wholeMs), hint: null, link: link("testWhole") },
    { id: "testAffected", label: "Affected-test runs", value: durationText(t.affectedMs), hint: null, link: link("testAffected") },
    {
      id: "cost",
      label: "Spent",
      value: usdText(a.costUsd),
      hint: a.costPerFinishedCardUsd === null ? null : `${usdText(a.costPerFinishedCardUsd)} per finished card`,
      link: link("cost"),
    },
    {
      id: "rateLimit",
      label: "Rate-limit pauses",
      value: String(a.rateLimit.pauses),
      hint: a.rateLimit.pauses === 0 ? null : `${durationText(a.rateLimit.pausedMs)} lost`,
      link: link("rateLimit"),
    },
    ...outcomeNumbers(m),
  ];
};

/**
 * 2026-12-12 (outcome metrics): what broke after a merge: main found red (the nightly, a merge
 * check failing on main alone) and the merged cards that later needed a fix-forward or a revert.
 * None when the numbers carry no outcomes (an older server).
 */
const outcomeNumbers = (m: BoardMetrics): PanelNumber[] => {
  const o = m.aggregates.outcomes;
  if (o === undefined) return [];
  const red = o.mainRedNightly + o.mainRedMergeCheck;
  return [
    {
      id: "mainRed",
      label: "Main red after a merge",
      value: String(red),
      hint: red === 0 ? null : `nightly ${o.mainRedNightly} · merge check ${o.mainRedMergeCheck} · ${o.mainRedCards} “main is red” cards · ${o.traced} traced`,
      // Red events, not cards: "Broke later" is a different count, so this opens no list.
      link: null,
    },
    {
      id: "brokeLater",
      label: "Broke later",
      value: String(o.brokeLater.length),
      hint:
        o.brokeLater.length === 0
          ? null
          : `${o.brokeLater.filter((c) => c.why === "fix-forward").length} fix-forward · ${o.brokeLater.filter((c) => c.why === "reverted").length} reverted`,
      link: link("brokeLater"),
    },
  ];
};

/**
 * 2026-12-12 (review precision): per severity, the findings approves left open and the share of
 * the follow-up ones that led to a change (fixed of fixed + skipped). Only severities that had any.
 */
export const findingRows = (m: BoardMetrics) =>
  (m.aggregates.outcomes?.findings ?? [])
    .filter((f) => f.raised > 0)
    .map((f) => ({
      severity: f.severity,
      raised: f.raised,
      followUp: f.followUp,
      note: f.note,
      worked: `${f.fixed} fixed · ${f.skipped} skipped`,
      ledToChange: f.ledToChangePct === null ? "—" : `${Math.round(f.ledToChangePct)}%`,
    }));

/**
 * 2026-12-12: the problems card agents reported (`board_report_problem`), newest first: kind, what
 * it means, the card and the message. None when the numbers carry none (or an older server).
 */
export const problemRows = (m: BoardMetrics) =>
  (m.aggregates.problems ?? []).map((p) => ({
    id: p.id,
    kind: p.kind,
    meaning: PROBLEM_KIND_COPY[p.kind],
    cardId: p.cardId,
    cardTitle: p.cardTitle,
    message: p.message,
    at: p.at,
  }));

/** The top stall reasons, each with its `behind` key. */
export const stallRows = (m: BoardMetrics) =>
  m.aggregates.topStallReasons.map((r) => ({
    reason: r.reason,
    count: r.count,
    ownerActed: r.ownerActed,
    median: r.medianMs === null ? null : durationText(r.medianMs),
    link: stallLinkKey(r.reason),
  }));

/**
 * Risk policy: first-pass yield and cost per risk level (light → strict), only the levels that
 * have cards ("—": none merged, or no finished card with a known cost).
 */
export const riskRows = (m: BoardMetrics) =>
  (m.aggregates.byRisk ?? [])
    .filter((r) => r.cards > 0)
    .map((r) => ({
      level: r.level,
      label: RISK_LEVEL_LABELS[r.level],
      cards: r.cards,
      firstPass: r.firstPassYieldPct === null ? "—" : `${Math.round(r.firstPassYieldPct)}%`,
      perCard: r.costPerFinishedCardUsd === null ? "—" : usdText(r.costPerFinishedCardUsd),
      spent: usdText(r.costUsd),
    }));

/**
 * Card fields: cards and time to start per priority (urgent → none), only the priorities that have
 * cards ("—": none started yet).
 */
export const priorityRows = (m: BoardMetrics) =>
  (m.aggregates.byPriority ?? [])
    .filter((p) => p.cards > 0)
    .map((p) => ({
      priority: p.priority,
      label: CARD_PRIORITY_LABELS[p.priority],
      cards: p.cards,
      started: p.started,
      median: p.timeToStart.medianMs === null ? "—" : durationText(p.timeToStart.medianMs),
      p90: p.timeToStart.p90Ms === null ? "—" : durationText(p.timeToStart.p90Ms),
    }));

/** Card fields: the window's bug cards, each with the merged cards it was traced to (none: not known). */
export const bugRows = (m: BoardMetrics) =>
  (m.aggregates.outcomes?.bugs ?? []).map((b) => ({
    cardId: b.cardId,
    title: b.title,
    causedBy: b.causedBy,
  }));

/** The cards behind a number (`behind[key]`), in that order; a deleted card's row is kept (not openable). */
export const cardsBehind = (m: BoardMetrics, key: string): CardMetrics[] => {
  const ids = m.aggregates.behind[key] ?? [];
  const byId = new Map(m.cards.map((c) => [c.cardId, c]));
  return ids.flatMap((id) => {
    const c = byId.get(id);
    return c === undefined ? [] : [c];
  });
};

export type Loaded<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

export const loadMetrics = async (projectId: string, range: MetricsRange, nowMs = Date.now()): Promise<Loaded<BoardMetrics>> => {
  const r = await call((c) => c.BoardMetrics({ projectId, since: sinceOf(range, nowMs) }));
  return r.ok ? { ok: true, value: r.value } : { ok: false };
};

export const loadReports = async (projectId: string): Promise<Loaded<BoardReports>> => {
  const r = await call((c) => c.BoardReports({ projectId }));
  return r.ok ? { ok: true, value: r.value } : { ok: false };
};

/** Switches the project's report task on or off; false: it could not be changed. */
export const setReportTaskEnabled = async (taskId: string, enabled: boolean): Promise<boolean> =>
  (await call((c) => c.SetScheduledTaskEnabled({ taskId, enabled }))).ok;
