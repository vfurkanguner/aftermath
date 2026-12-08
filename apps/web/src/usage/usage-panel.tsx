import type { DockPanelParams, UsageRange, UsageSummary, UsageTotals } from "@aftermath/contracts";
import type { IDockviewPanelProps } from "dockview-react";
import { ChartColumnIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Meter } from "@/components/ui/progress";
import { Section } from "@/components/ui/section";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useAgents } from "@/data/store";
import { currentTimeZone, useUsageSummary } from "@/data/usage";
import { openThread } from "@/dock/dock-store";
import { type BreakdownRow, BreakdownList, costText, totalTokens } from "./breakdown-list";
import { type ChartMetric, DailyChart } from "./daily-chart";
import { formatPct, formatTokens } from "./format";
import { PlanLeft } from "./plan-left";
import { StatTile } from "./stat-tile";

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
const EMPTY_TITLE = "No usage yet";
const EMPTY_COPY = "Totals appear after an agent turn finishes.";
const FAILED_COPY = "Could not load usage.";

const ALL_ACCOUNTS = "all";
const accountLabel = (a: { name: string; removed: boolean }): string => (a.removed ? `${a.name} (removed)` : a.name);

const tileTotals = (s: UsageSummary, range: UsageRange): UsageTotals =>
  range === "today" ? s.tiles.today : range === "7d" ? s.tiles.last7 : s.tiles.last30;

/** The UI 0 segmented control, with the testid and current value the specs read on its root. */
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
    <SegmentedControl
      data-testid={testId}
      data-value={value}
      aria-label={label}
      value={value}
      onValueChange={(v) => {
        const next = options.find((o) => o.value === v);
        if (next !== undefined) onChange(next.value);
      }}
      className="shrink-0 tabular-nums"
    >
      {options.map((o) => (
        <SegmentedControlItem key={o.value} value={o.value}>
          {o.label}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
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

function Body({
  summary,
  range,
  visible,
  accountId,
}: {
  summary: UsageSummary;
  range: UsageRange;
  visible: boolean;
  accountId: string | null;
}) {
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

  const cachePct = cache.cacheHitRatio === null ? null : Math.round(cache.cacheHitRatio * 100);
  return (
    <>
      <PlanLeft
        limits={summary.rateLimits}
        extras={summary.extraUsage ?? []}
        accountId={accountId}
        visible={visible}
        accountNames={lists.accountNames}
      />
      <Section title="Spend" grouped={false}>
        <div className="grid grid-cols-2 gap-4 @2xl/usage:grid-cols-4">
          {RANGES.map((r) => (
            <UsageTile key={r.value} range={r.value} label={r.label} totals={tileTotals(summary, r.value)} />
          ))}
          <StatTile
            attrs={{ "data-testid": "usage-cache", "data-range": range }}
            label="Cache hits"
            value={formatPct(cache.cacheHitRatio)}
          >
            <div className="pt-1">
              {cachePct === null ? (
                <div aria-hidden className="h-1.5 w-full rounded-full bg-surface-2" />
              ) : (
                <Meter value={cachePct} tone="neutral" aria-label="Cache hit rate" valueText={`${cachePct}%`} />
              )}
            </div>
          </StatTile>
        </div>
      </Section>
      {summary.tiles.last30.turns === 0 ? (
        <Card>
          <EmptyState data-testid="usage-empty" icon={ChartColumnIcon} title={EMPTY_TITLE} description={EMPTY_COPY} />
        </Card>
      ) : (
        <>
          <Card data-testid="usage-chart" data-metric={metric}>
            <CardHeader>
              <CardTitle>Last 30 days</CardTitle>
              <CardAction>
                <Segmented testId="usage-metric" label="Chart metric" options={METRICS} value={metric} onChange={setMetric} />
              </CardAction>
            </CardHeader>
            <CardBody>
              <DailyChart daily={summary.daily} metric={metric} />
            </CardBody>
          </Card>
          <Section title="Breakdown" grouped={false}>
            <div className="grid grid-cols-1 gap-4 @2xl/usage:grid-cols-2">
              <BreakdownList testId="usage-by-project" title="Projects" rows={lists.byProject} />
              <BreakdownList testId="usage-by-model" title="Models" rows={lists.byModel} />
              <BreakdownList testId="usage-by-account" title="By account" rows={lists.byAccount} wide />
              <BreakdownList testId="usage-threads" title="Top threads" rows={lists.threads} wide />
            </div>
          </Section>
        </>
      )}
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

/** The Usage dock panel: how much plan is left, then spend and tokens from Aftermath's own turns, live. */
export function UsagePanel({ api }: IDockviewPanelProps<DockPanelParams>) {
  const [range, setRange] = useState<UsageRange>(DEFAULT_RANGE);
  const [accountId, setAccountId] = useState<string | null>(null);
  const { summary, state, failed, retry } = useUsageSummary(range, accountId);
  const visible = usePanelVisible(api);
  const timeZone = summary?.timeZone ?? currentTimeZone();
  return (
    <div data-testid="usage-panel" data-state={state} className="@container/usage h-full min-h-0 overflow-y-auto bg-bg">
      <div className="mx-auto flex max-w-5xl flex-col gap-6 p-6">
        <header className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h2 className="text-ui-lg font-semibold text-text">Usage</h2>
          <span className="text-ui-sm text-text-muted">{`Times in ${timeZone}`}</span>
          {summary?.computing === true ? (
            <span data-testid="usage-computing" className="text-ui-sm text-text-muted">
              computing…
            </span>
          ) : summary?.partial === true ? (
            <span data-testid="usage-partial" className="text-ui-sm text-status-warning">
              computing failed — partial
            </span>
          ) : null}
          {summary !== null && summary.byAccount.length > 0 ? (
            <Select value={accountId ?? ALL_ACCOUNTS} onValueChange={(v) => setAccountId(v === ALL_ACCOUNTS ? null : v)}>
              <SelectTrigger data-testid="usage-account-filter" aria-label="Account" size="sm" className="min-w-0 max-w-48">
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
            <Segmented testId="usage-range" label="Range" options={RANGES} value={range} onChange={setRange} />
          </div>
        </header>
        {summary !== null ? (
          <Body summary={summary} range={summary.range} visible={visible} accountId={accountId} />
        ) : failed ? (
          <EmptyState
            data-testid="usage-error"
            role="alert"
            title={FAILED_COPY}
            action={
              <Button data-testid="usage-retry" variant="secondary" size="sm" onClick={retry}>
                Retry
              </Button>
            }
          />
        ) : (
          <div className="py-10 text-center text-ui-base text-text-muted">Loading…</div>
        )}
      </div>
    </div>
  );
}
