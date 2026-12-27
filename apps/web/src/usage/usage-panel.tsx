import { ACCOUNT_KIND_INFO, type Account, accountLabel, accountName, accountSignedIn, type DockPanelParams, type UsageRange, type UsageSummary, type UsageTotals } from "@aftermath/contracts";
import type { IDockviewPanelProps } from "dockview-react";
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { PageBody, PageHeader } from "@/components/ui/page";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useAccounts } from "@/data/accounts";
import { useAgents } from "@/data/store";
import { currentTimeZone, useUsageSummary } from "@/data/usage";
import { openThread } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { type BreakdownRow, BreakdownList, costText, totalTokens } from "./breakdown-list";
import { type ChartMetric, DailyChart } from "./daily-chart";
import { formatPct, formatTokens } from "./format";
import { openAddAccount } from "@/settings/settings-store";
import { PlanLeft, USAGE_BUTTON, usePlanChecks } from "./plan-left";
import { planName } from "./plan-math";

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
/** One name for an account all over the page: the live account's label, else (removed) its stored name. */
const spendLabel = (a: { accountId: string; name: string; removed: boolean }, live: ReadonlyArray<Account> | null): string => {
  const account = live?.find((x) => x.id === a.accountId);
  return account !== undefined ? accountLabel(account) : a.removed ? `${accountName(a)} (removed)` : accountName(a);
};

/** A usage card (UI v3): 14 px corners, the card face, a quiet hairline, 16 px in. */
const CARD = "flex flex-col rounded-panel border border-sidebar-line bg-surface p-4";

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
      size="sm"
      data-testid={testId}
      data-value={value}
      aria-label={label}
      value={value}
      onValueChange={(v) => {
        const next = options.find((o) => o.value === v);
        if (next !== undefined) onChange(next.value);
      }}
      className="h-7.5 shrink-0 tabular-nums"
    >
      {options.map((o) => (
        <SegmentedControlItem key={o.value} value={o.value} className="h-6.5 flex-none px-2.5">
          {o.label}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}

/** The spend card's words for a range: "Spend · last 30 days". */
const RANGE_WORDS: Readonly<Record<UsageRange, string>> = { today: "today", "7d": "last 7 days", "30d": "last 30 days" };

const subText = (t: UsageTotals): string =>
  `${formatTokens(totalTokens(t))} tokens · ${t.turns} ${t.turns === 1 ? "turn" : "turns"}`;

/** One line of the Totals card: muted label and detail, the amount at the end. */
function TotalsRow({
  attrs,
  label,
  sub,
  value,
}: {
  attrs: Readonly<Record<`data-${string}`, string>>;
  label: string;
  sub: string;
  value: string;
}) {
  return (
    <div {...attrs} className="flex items-baseline gap-3">
      <span className="min-w-0 flex-1 truncate text-ui-base text-text">{label}</span>
      <span data-sub title={sub} className="min-w-0 truncate text-ui-sm text-s3-muted tabular-nums">
        {sub}
      </span>
      <span data-value className="min-w-14 shrink-0 text-right font-mono text-ui-base font-semibold text-text tabular-nums">
        {value}
      </span>
    </div>
  );
}

function Body({
  summary,
  range,
  visible,
  accountId,
  checks,
  filters,
}: {
  summary: UsageSummary;
  range: UsageRange;
  visible: boolean;
  accountId: string | null;
  checks: ReturnType<typeof usePlanChecks>;
  /** The account and range pickers, at the end of "Spend". */
  filters: React.ReactNode;
}) {
  const agents = useAgents();
  const accounts = useAccounts();
  const [chosenMetric, setMetric] = useState<ChartMetric | null>(null);
  const hasKnownCost = summary.daily.some((d) => d.totals.turns > d.totals.unknownCostTurns);
  const metric = chosenMetric ?? (hasKnownCost ? "cost" : "tokens");
  const spend = tileTotals(summary, range);

  const lists = useMemo(() => {
    // A model's own label ("Opus 5.5") where its agent lists it, else its id.
    const modelLabel = (agent: string, model: string): string =>
      agents.find((a) => a.id === agent)?.models.find((m) => m.id === model)?.label ?? model;
    // UI v3: models grouped by provider (the agent), the biggest provider first; each keeps its order.
    const providerOrder = [...new Set(summary.byModel.map((m) => m.agent))];
    const models = [...summary.byModel].sort((a, b) => providerOrder.indexOf(a.agent) - providerOrder.indexOf(b.agent));
    /** The models each account's own turns used, by label: an account card's "models used" (P8c). */
    const modelsByAccount = new Map<string, string[]>(
      summary.byAccount.map((a) => [a.accountId, (a.models ?? []).map((m) => modelLabel(m.agent, m.model))]),
    );
    const byProject: BreakdownRow[] = summary.byProject.map((p) => ({
      key: p.projectId,
      label: p.name,
      totals: p.totals,
      attrs: { "data-project-id": p.projectId },
    }));
    const byModel: BreakdownRow[] = models.map((m) => ({
      key: `${m.agent}:${m.model}`,
      label: modelLabel(m.agent, m.model),
      agent: m.agent,
      totals: m.totals,
      attrs: { "data-agent": m.agent },
    }));
    const threads: BreakdownRow[] = summary.topThreads.map((t) => ({
      key: t.threadId,
      label: t.title,
      sub: t.projectName,
      totals: t.totals,
      onOpen: () => openThread(t.threadId, t.projectId),
      attrs: { "data-testid": "usage-thread-row", "data-thread-id": t.threadId },
    }));
    // An account's provider (its logo), plan and the models its provider's turns used.
    const byAccount: BreakdownRow[] = summary.byAccount.map((a) => {
      const plan = planName(accounts?.find((x) => x.id === a.accountId)?.identity?.plan) ?? ACCOUNT_KIND_INFO[a.kind].label;
      const used = modelsByAccount.get(a.accountId) ?? [];
      return {
        key: a.accountId,
        label: spendLabel(a, accounts),
        sub: used.length === 0 ? plan : `${plan} · ${used.join(", ")}`,
        agent: a.kind,
        totals: a.totals,
        attrs: { "data-account-id": a.accountId },
      };
    });
    const accountNames = new Map(summary.byAccount.map((a) => [a.accountId, spendLabel(a, accounts)]));
    const accountKinds = new Map(summary.byAccount.map((a) => [a.accountId, a.kind]));
    return { byProject, byModel, threads, byAccount, accountNames, accountKinds, modelsByAccount };
  }, [summary, agents, accounts]);

  const empty = summary.tiles.last30.turns === 0;
  return (
    <>
      <PlanLeft
        limits={summary.rateLimits}
        extras={summary.extraUsage ?? []}
        accountId={accountId}
        visible={visible}
        accountNames={lists.accountNames}
        accountKinds={lists.accountKinds}
        modelsByAccount={lists.modelsByAccount}
        checks={checks}
      />
      <div className="flex flex-col gap-2.5">
        <div className="flex min-h-8 flex-wrap items-center gap-2.5">
          <h3 className="mr-auto text-ui-md font-semibold text-text">Spend</h3>
          {filters}
        </div>
        <div className="grid grid-cols-1 gap-2.5 @3xl/usage:grid-cols-8">
          <section
            data-testid="usage-chart"
            data-metric={metric}
            role="region"
            aria-label={`Spend, ${RANGE_WORDS[range]}`}
            className={cn(CARD, "min-w-0 gap-3 @3xl/usage:col-span-5 @3xl/usage:self-start")}
          >
            <div className="flex items-start gap-3">
              <div data-testid="usage-tile" data-range={range} className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-ui-sm text-s3-muted">{`Spend · ${RANGE_WORDS[range]}`}</span>
                <span data-value title={costText(spend)} className="usage-figure truncate font-bold text-text tabular-nums">
                  {costText(spend)}
                </span>
                <span data-sub className="truncate text-ui-sm text-s3-muted tabular-nums">
                  {subText(spend)}
                </span>
              </div>
              {empty ? null : (
                <Segmented testId="usage-metric" label="Chart metric" options={METRICS} value={metric} onChange={setMetric} />
              )}
            </div>
            {empty ? (
              <EmptyState data-testid="usage-empty" icon="usage" title={EMPTY_TITLE} description={EMPTY_COPY} />
            ) : (
              <DailyChart daily={summary.daily} metric={metric} />
            )}
          </section>
          <BreakdownList testId="usage-by-account" title="By account" rows={lists.byAccount} plain className="@3xl/usage:col-span-3" />
        </div>
      </div>
      {empty ? null : (
        <div className="grid grid-cols-1 gap-3 @2xl/usage:grid-cols-3">
          <BreakdownList testId="usage-by-project" title="Projects" rows={lists.byProject} />
          <BreakdownList testId="usage-by-model" title="Models" rows={lists.byModel} />
          <section role="region" aria-label="Totals" className={cn(CARD, "gap-2.5")}>
            {/* The ranges the spend card is not showing, so every range's total stays in view. */}
            {RANGES.filter((r) => r.value !== range).map((r) => {
              const t = tileTotals(summary, r.value);
              return (
                <TotalsRow
                  key={r.value}
                  attrs={{ "data-testid": "usage-tile", "data-range": r.value }}
                  label={r.label}
                  sub={subText(t)}
                  value={costText(t)}
                />
              );
            })}
            <TotalsRow
              attrs={{ "data-testid": "usage-cache", "data-range": range }}
              label="Cache hits"
              sub="of input tokens"
              value={formatPct(spend.cacheHitRatio)}
            />
          </section>
          <BreakdownList testId="usage-threads" title="Top threads" rows={lists.threads} wide />
        </div>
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
  const liveAccounts = useAccounts();
  const { summary, state, failed, retry } = useUsageSummary(range, accountId);
  const [shownAccountId, setShownAccountId] = useState<string | null>(null);
  useEffect(() => {
    if (state !== "loading") setShownAccountId(accountId);
  }, [state, accountId]);
  const visible = usePanelVisible(api);
  const checks = usePlanChecks();
  const timeZone = summary?.timeZone ?? currentTimeZone();
  // Merge live accounts with summary accounts so switching ranges (e.g. 30d -> Today) never hides
  // the filter dropdown or traps the user on an account with zero turns in the new range. A signed-out
  // account is listed only for what it already spent.
  const filterAccounts = useMemo(() => {
    const byId = new Map<string, { accountId: string; label: string }>();
    for (const a of liveAccounts ?? []) {
      if (accountSignedIn(a) || a.id === accountId) byId.set(a.id, { accountId: a.id, label: accountLabel(a) });
    }
    for (const a of summary?.byAccount ?? []) {
      byId.set(a.accountId, { accountId: a.accountId, label: spendLabel(a, liveAccounts) });
    }
    // One email often signs in to several agents: those say which.
    const list = [...byId.values()];
    const kindOf = (id: string) => (liveAccounts ?? []).find((a) => a.id === id)?.kind ?? summary?.byAccount.find((a) => a.accountId === id)?.kind;
    return list.map((a) => {
      const kind = kindOf(a.accountId);
      const shared = list.some((o) => o.accountId !== a.accountId && o.label === a.label);
      return shared && kind !== undefined ? { ...a, label: `${a.label} · ${ACCOUNT_KIND_INFO[kind].label}` } : a;
    });
  }, [liveAccounts, summary, accountId]);
  const filters = (
    <>
        {filterAccounts.length > 0 || accountId !== null ? (
          <Select value={accountId ?? ALL_ACCOUNTS} onValueChange={(v) => setAccountId(v === ALL_ACCOUNTS ? null : v)}>
            <SelectTrigger
              data-testid="usage-account-filter"
              aria-label="Account"
              size="sm"
              title={`Times in ${timeZone}`}
              className="h-7 w-auto max-w-48 min-w-0 gap-1.5 rounded-md border-0 bg-s3-fill px-2.5 text-ui-sm text-text shadow-none hover:bg-s3-fill-2"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL_ACCOUNTS}>All accounts</SelectItem>
              {filterAccounts.map((a) => (
                <SelectItem key={a.accountId} value={a.accountId}>
                  {a.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
        <Segmented testId="usage-range" label="Range" options={RANGES} value={range} onChange={setRange} />
    </>
  );
  return (
    <div data-testid="usage-panel" data-state={state} className="@container/usage flex h-full min-h-0 flex-col bg-bg">
      <PageHeader icon="usage" title="Usage">
        {summary?.computing === true ? (
          <span data-testid="usage-computing" title={`Times in ${timeZone}`} className="text-ui-sm text-s3-muted">
            computing…
          </span>
        ) : summary?.partial === true ? (
          <span data-testid="usage-partial" className="text-ui-sm text-status-warning">
            computing failed — partial
          </span>
        ) : null}
        <Button data-testid="usage-refresh" variant="outline" className={USAGE_BUTTON} disabled={checks.running} onClick={checks.runAll}>
          <Icon name="refresh" size="sm" className={checks.running ? "animate-spin" : undefined} />
          Refresh
        </Button>
        <Button data-testid="usage-add-account" variant="outline" className={USAGE_BUTTON} onClick={openAddAccount}>
          <Icon name="add" size="sm" />
          Add account
        </Button>
      </PageHeader>
      <PageBody className="max-w-245 gap-7 pt-6">
        {summary !== null ? (
          <Body summary={summary} range={summary.range} visible={visible} accountId={state === "loading" ? shownAccountId : accountId} checks={checks} filters={filters} />
        ) : failed ? (
          <EmptyState
            data-testid="usage-error"
            role="alert"
            title={FAILED_COPY}
            action={
              <Button data-testid="usage-retry" variant="outline" size="row" className="px-3 font-semibold" onClick={retry}>
                <Icon name="refresh" size="auto" className="size-3" />
                Retry
              </Button>
            }
          />
        ) : (
          <div className="py-10 text-center text-ui-base text-s3-muted">Loading…</div>
        )}
      </PageBody>
    </div>
  );
}
