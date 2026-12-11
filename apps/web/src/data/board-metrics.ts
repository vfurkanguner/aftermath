import { type BoardMetrics, type BoardReports, type CardMetrics, type MetricsLinkKey, type MetricsSpread, stallLinkKey } from "@aftermath/contracts";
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

/** "45 s", "12 min", "3 h 5 min", "2 d 4 h" (the server's summary says it the same way). */
export const durationText = (ms: number): string => {
  const s = Math.round(Math.max(0, ms) / 1000);
  if (s < 60) return `${s} s`;
  const min = Math.round(s / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 === 0 ? `${h} h` : `${h} h ${min % 60} min`;
  const d = Math.floor(h / 24);
  return h % 24 === 0 ? `${d} d` : `${d} d ${h % 24} h`;
};

export const usdText = (usd: number): string => (usd > 0 && usd < 0.005 ? "<$0.01" : `$${usd.toFixed(2)}`);

const NONE = "–";

/** One number of the panel: what it is, its value, a line under it, and the `behind` key of its cards. */
export interface PanelNumber {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly hint: string | null;
  readonly link: string;
}

const spread = (s: MetricsSpread): { value: string; hint: string | null } =>
  s.medianMs === null
    ? { value: NONE, hint: null }
    : { value: durationText(s.medianMs), hint: `median · p90 ${durationText(s.p90Ms ?? s.medianMs)} · ${s.count} card${s.count === 1 ? "" : "s"}` };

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
  ];
};

/** The top stall reasons, each with its `behind` key. */
export const stallRows = (m: BoardMetrics) =>
  m.aggregates.topStallReasons.map((r) => ({
    reason: r.reason,
    count: r.count,
    ownerActed: r.ownerActed,
    median: r.medianMs === null ? null : durationText(r.medianMs),
    link: stallLinkKey(r.reason),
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
