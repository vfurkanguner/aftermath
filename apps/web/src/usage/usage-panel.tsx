import type { DockPanelParams, UsageRange, UsageSummary, UsageTotals } from "@aftermath/contracts";
import type { IDockviewPanelProps } from "dockview-react";
import { useEffect, useMemo, useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useAgents } from "@/data/store";
import { currentTimeZone, useUsageSummary } from "@/data/usage";
import { openThread } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { type BreakdownRow, BreakdownList, costText, totalTokens } from "./breakdown-list";
import { type ChartMetric, DailyChart } from "./daily-chart";
import { formatPct, formatTokens } from "./format";
import { RateLimits } from "./rate-limits";
import { Meter, StatTile } from "./stat-tile";

const DEFAULT_RANGE: UsageRange = "30d";
const RANGES: ReadonlyArray<{ readonly value: UsageRange; readonly label: string }> = [
  { value: "today", label: "Today" },
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
];
const METRICS: ReadonlyArray<{ readonly value: ChartMetric; readonly label: string }> = [
  { value: "cost", label: "Cost" },
  { value: "tokens", label: "Tokens" },
];
const NO_LIMITS_NOTE = "Plan limits appear after a Claude turn (claude.ai sign-in only).";
const EMPTY_COPY = "No usage yet. Totals appear after an agent turn finishes.";
const FAILED_COPY = "Could not load usage.";

const ALL_ACCOUNTS = "all";
const accountLabel = (a: { name: string; removed: boolean }): string => (a.removed ? `${a.name} (removed)` : a.name);

const tileTotals = (s: UsageSummary, range: UsageRange): UsageTotals =>
  range === "today" ? s.tiles.today : range === "7d" ? s.tiles.last7 : s.tiles.last30;

function Segmented<T extends string>({
  testId,
  label,
  options,
  value,
  onChange,
}: {
  readonly testId: string;
  readonly label: string;
  readonly options: ReadonlyArray<{ readonly value: T; readonly label: string }>;
  readonly value: T;
  readonly onChange: (v: T) => void;
}) {
  return (
    <div
      data-testid={testId}
      data-value={value}
      role="group"
      aria-label={label}
      className="flex shrink-0 rounded-lg border border-border bg-surface p-0.5 text-xs"
    >
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          data-value={o.value}
          aria-pressed={o.value === value}
          onClick={() => onChange(o.value)}
          className={cn(
            "h-6 rounded-md px-2.5",
            o.value === value ? "bg-surface-2 text-text" : "text-text-muted hover:text-text",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function UsageTile({ range, label, totals }: { range: UsageRange; label: string; totals: UsageTotals }) {
  return (
    <StatTile
      attrs={{ "data-testid": "usage-tile", "data-range": range }}
      label={label}
      value={costText(totals)}
      sub={`${formatTokens(totalTokens(totals))} tokens · ${totals.turns} ${totals.turns === 1 ? "turn" : "turns"}`}
    />
  );
}

function Body({ summary, range, visible }: { summary: UsageSummary; range: UsageRange; visible: boolean }) {
  const agents = useAgents();
  const [chosenMetric, setMetric] = useState<ChartMetric | null>(null);
  const hasKnownCost = summary.daily.some((d) => d.totals.turns > d.totals.unknownCostTurns);
  const metric = chosenMetric ?? (hasKnownCost ? "cost" : "tokens");
  const cache = tileTotals(summary, range);

  const lists = useMemo(() => {
    const agentLabel = new Map(agents.map((a) => [a.id, a.label]));
    const byProject: BreakdownRow[] = summary.byProject.map((p) => ({
      key: p.projectId,
      label: p.name,
      totals: p.totals,
      attrs: { "data-project-id": p.projectId },
    }));
    const byModel: BreakdownRow[] = summary.byModel.map((m) => ({
      key: `${m.agent}:${m.model}`,
      label: `${agentLabel.get(m.agent) ?? m.agent} · ${m.model}`,
      totals: m.totals,
    }));
    const threads: BreakdownRow[] = summary.topThreads.map((t) => ({
      key: t.threadId,
      label: t.title,
      sub: t.projectName,
      totals: t.totals,
      onOpen: () => openThread(t.threadId, t.projectId),
      attrs: { "data-testid": "usage-thread-row", "data-thread-id": t.threadId },
    }));
    const byAccount: BreakdownRow[] = summary.byAccount.map((a) => ({
      key: a.accountId,
      label: accountLabel(a),
      totals: a.totals,
      attrs: { "data-account-id": a.accountId },
    }));
    const accountNames = new Map(summary.byAccount.map((a) => [a.accountId, accountLabel(a)]));
    return { byProject, byModel, threads, byAccount, accountNames };
  }, [summary, agents]);

  return (
    <>
      <div className="grid grid-cols-2 gap-3 @min-[720px]/usage:grid-cols-4">
        {RANGES.map((r) => (
          <UsageTile
            key={r.value}
            range={r.value}
            label={r.label}
            totals={tileTotals(summary, r.value)}
          />
        ))}
        <StatTile
          attrs={{ "data-testid": "usage-cache", "data-range": range }}
          label="Cache hits"
          value={formatPct(cache.cacheHitRatio)}
        >
          <div className="mt-1.5">
            <Meter ratio={cache.cacheHitRatio} label="Cache hit rate" className="bg-chart-bar" />
          </div>
        </StatTile>
      </div>
      <RateLimits limits={summary.rateLimits} visible={visible} accountNames={lists.accountNames} />
      {summary.tiles.last30.turns === 0 ? (
        <div
          data-testid="usage-empty"
          className="rounded-xl border border-border bg-surface px-4 py-10 text-center text-[13px] text-text-muted"
        >
          {EMPTY_COPY}
        </div>
      ) : (
        <>
          <div
            data-testid="usage-chart"
            data-metric={metric}
            className="flex flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-3"
          >
            <div className="flex items-center justify-between gap-3">
              <div className="text-xs text-text-muted">Last 30 days</div>
              <Segmented
                testId="usage-metric"
                label="Chart metric"
                options={METRICS}
                value={metric}
                onChange={setMetric}
              />
            </div>
            <DailyChart daily={summary.daily} metric={metric} />
          </div>
          <div className="grid grid-cols-1 gap-3 @min-[720px]/usage:grid-cols-2">
            <BreakdownList testId="usage-by-project" title="Projects" rows={lists.byProject} />
            <BreakdownList testId="usage-by-model" title="Models" rows={lists.byModel} />
          </div>
          <BreakdownList testId="usage-by-account" title="By account" rows={lists.byAccount} />
          <BreakdownList testId="usage-threads" title="Top threads" rows={lists.threads} />
        </>
      )}
      {summary.rateLimits.length === 0 ? (
        <div className="text-xs text-text-muted">{NO_LIMITS_NOTE}</div>
      ) : null}
    </>
  );
}

/** Whether the dock shows the panel and the window is not hidden: the minute ticker runs only then. */
function usePanelVisible(api: IDockviewPanelProps<DockPanelParams>["api"]): boolean {
  const [panel, setPanel] = useState(api.isVisible);
  const [page, setPage] = useState(() => document.visibilityState === "visible");
  useEffect(() => {
    setPanel(api.isVisible);
    const sub = api.onDidVisibilityChange((e) => setPanel(e.isVisible));
    const onPage = (): void => setPage(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onPage);
    return () => {
      sub.dispose();
      document.removeEventListener("visibilitychange", onPage);
    };
  }, [api]);
  return panel && page;
}

/** The Usage dock panel: spend and tokens from Aftermath's own agent turns, live. */
export function UsagePanel({ api }: IDockviewPanelProps<DockPanelParams>) {
  const [range, setRange] = useState<UsageRange>(DEFAULT_RANGE);
  const [accountId, setAccountId] = useState<string | null>(null);
  const { summary, state, failed, retry } = useUsageSummary(range, accountId);
  const visible = usePanelVisible(api);
  const timeZone = summary?.timeZone ?? currentTimeZone();
  return (
    <section
      data-testid="usage-panel"
      data-state={state}
      aria-label="Usage"
      className="@container/usage h-full min-h-0 overflow-y-auto bg-bg"
    >
      <div className="mx-auto flex max-w-[960px] flex-col gap-4 px-6 py-6">
        <header className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h2 className="text-lg font-medium text-text">Usage</h2>
          <span className="text-xs text-text-muted">{`Times in ${timeZone}`}</span>
          {summary?.computing === true ? (
            <span data-testid="usage-computing" className="text-xs text-text-muted">
              computing…
            </span>
          ) : summary?.partial === true ? (
            <span data-testid="usage-partial" className="text-xs text-warn">
              computing failed — partial
            </span>
          ) : null}
          {summary !== null && summary.byAccount.length > 0 ? (
            <Select
              value={accountId ?? ALL_ACCOUNTS}
              onValueChange={(v) => setAccountId(v === ALL_ACCOUNTS ? null : v)}
            >
              <SelectTrigger data-testid="usage-account-filter" aria-label="Account" size="sm" className="min-w-0 max-w-[12rem]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_ACCOUNTS}>All accounts</SelectItem>
                {summary.byAccount.map((a) => (
                  <SelectItem key={a.accountId} value={a.accountId}>
                    {accountLabel(a)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
          <div className="ml-auto">
            <Segmented
              testId="usage-range"
              label="Range"
              options={RANGES}
              value={range}
              onChange={setRange}
            />
          </div>
        </header>
        {summary !== null ? (
          <Body summary={summary} range={summary.range} visible={visible} />
        ) : failed ? (
          <div
            data-testid="usage-error"
            role="alert"
            className="flex flex-col items-center gap-2 py-10 text-center text-[13px] text-text-muted"
          >
            <span>{FAILED_COPY}</span>
            <button
              type="button"
              data-testid="usage-retry"
              onClick={retry}
              className="h-7 rounded-md bg-surface-2 px-3 text-[12px] text-text hover:bg-surface"
            >
              Retry
            </button>
          </div>
        ) : (
          <div className="py-10 text-center text-[13px] text-text-muted">Loading…</div>
        )}
      </div>
    </section>
  );
}
