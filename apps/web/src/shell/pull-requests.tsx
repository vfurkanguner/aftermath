import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SCM_PR_POLL_MS, type ScmPrList, type ScmPrListItem, type ScmPrListState } from "@aftermath/contracts";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Spinner } from "@/components/ui/spinner";
import { StatusDot } from "@/components/ui/status";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { call } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { cn } from "@/lib/utils";
import { useNow } from "@/lib/use-now";
import { errorText } from "@/scm/scm-view";
import { usePrView } from "./pull-requests-prefs";
import {
  activeFilterCount,
  agoShort,
  checksLine,
  matchesPrFilter,
  NO_PR_FILTER,
  openSummary,
  PR_CHECKS,
  PR_OPENERS,
  PR_REVIEWS,
  PR_SORTS,
  PR_STATES,
  type PrFilter,
  type PrOpener,
  type PrSort,
  reviewLine,
  sortPrs,
  troubleText,
  unavailableLines,
  updatedAgo,
} from "./pull-requests-view";

/*
 * UI v2 Pull requests (docs/design/ui-v2/PullRequests.dc.html): the owner's pull requests in every
 * project, read through `gh` by the server (`ScmPrList`). Open, Merged or Closed; one project or
 * all. A row opens the pull request on GitHub. Read again every minute while open, and on Refresh.
 * Design sync 2026-12-14: Refresh beside the tabs; Filter and Sort on the summary row, kept per project.
 */

const ALL = "all";
/** The design's 30 px line buttons (project, Filter, Sort). */
const CONTROL = "h-7.5 gap-1.5 rounded-lg px-2.5 text-ui-sm font-normal has-[>svg]:px-2.5";

type Loaded = { readonly list: ScmPrList | null; readonly error: string | null; readonly at: number | null };

/**
 * The pull requests of `state`, read now and every `SCM_PR_POLL_MS`; the last good list stays on a
 * failed read. `refresh` reads again at once (`refreshing` while it runs); `at`: the last good read.
 */
const usePrList = (state: ScmPrListState) => {
  const [byState, setByState] = useState<Partial<Record<ScmPrListState, Loaded>>>({});
  const [refreshing, setRefreshing] = useState(false);
  const load = useCallback(async () => {
    const r = await call((c) => c.ScmPrList({ state }));
    setByState((prev) => ({
      ...prev,
      [state]: r.ok
        ? { list: r.value, error: null, at: Date.now() }
        : { list: prev[state]?.list ?? null, error: errorText(r.error), at: prev[state]?.at ?? null },
    }));
  }, [state]);
  useEffect(() => {
    void load();
    const id = setInterval(() => void load(), SCM_PR_POLL_MS);
    return () => clearInterval(id);
  }, [load]);
  const busy = useRef(false);
  const refresh = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    setRefreshing(true);
    try {
      await load();
    } finally {
      busy.current = false;
      setRefreshing(false);
    }
  }, [load]);
  const got = byState[state];
  return { list: got?.list ?? null, error: got?.error ?? null, at: got?.at ?? null, loading: got === undefined, refreshing, refresh };
};

export function PullRequestsPanel() {
  const workspace = useWorkspace();
  const projects = useMemo(() => (workspace?.projects ?? []).map(({ project }) => ({ id: project.id, name: project.name })), [workspace]);
  const [state, setState] = useState<ScmPrListState>("open");
  const [projectId, setProjectId] = useState<string>(ALL);
  const { list, error, at, loading, refreshing, refresh } = usePrList(state);
  const now = useNow();

  const picked = projects.find((p) => p.id === projectId);
  const inScope = <T extends { readonly projectId: string }>(rows: ReadonlyArray<T>): T[] =>
    rows.filter((r) => picked === undefined || r.projectId === picked.id);
  const [view, setView] = usePrView(picked?.id ?? ALL);
  const all = inScope(list?.items ?? []);
  const items = sortPrs(
    all.filter((pr) => matchesPrFilter(pr, view.filter)),
    view.sort,
  );
  const filters = activeFilterCount(view.filter);
  const setFilter = (filter: PrFilter) => setView({ ...view, filter });
  const updated = at === null ? null : updatedAgo(at, Math.max(now, at));
  const hints = unavailableLines(inScope(list?.unavailable ?? []), picked === undefined ? projects.length : 1);
  const summary = openSummary(all);
  const trouble = troubleText(summary);

  return (
    <div data-testid="pull-requests" data-state={state} className="flex h-full min-h-0 flex-col overflow-auto bg-bg">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-8 pt-8 pb-12">
        <header className="flex items-center gap-2">
          <div className="mr-auto flex min-w-0 flex-col gap-1">
            <h2 className="screen-title font-semibold text-text">Pull requests</h2>
            <span className="text-ui-sm text-text-muted">Branches agents opened, across your projects</span>
          </div>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
<<<<<<< HEAD
              <Button data-testid="pull-requests-project" variant="outline" size="sm" className={CONTROL}>
=======
              <Button data-testid="pull-requests-project" variant="outline" size="compact">
>>>>>>> 7e74a66e2313006c59be71f2fc84098be7157037
                <span className="max-w-40 truncate">{picked?.name ?? "All projects"}</span>
                <Icon name="chevronDown" size="sm" className="text-text-muted" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuRadioGroup value={picked?.id ?? ALL} onValueChange={setProjectId}>
                <DropdownMenuRadioItem value={ALL}>All projects</DropdownMenuRadioItem>
                {projects.length > 0 ? <DropdownMenuSeparator /> : null}
                {projects.map((p) => (
                  <DropdownMenuRadioItem key={p.id} value={p.id} data-testid="pull-requests-project-item" data-project-id={p.id}>
                    {p.name}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <SegmentedControl size="sm" aria-label="Pull request state" value={state} onValueChange={(v) => setState(v as ScmPrListState)}>
            {PR_STATES.map((s) => (
              <SegmentedControlItem key={s.value} value={s.value} data-testid={`pull-requests-${s.value}`}>
                {s.value === "open" && state === "open" && list !== null ? `${s.label} · ${all.length}` : s.label}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                data-testid="pull-requests-refresh"
                variant="outline"
                size="icon-sm"
                className="size-7.5 rounded-lg"
                aria-label={updated === null ? "Refresh" : `Refresh, ${updated.toLowerCase()}`}
                aria-busy={refreshing}
                data-refreshing={refreshing ? "true" : undefined}
                onClick={() => void refresh()}
              >
                {refreshing ? <Spinner /> : <Icon name="reload" />}
              </Button>
            </TooltipTrigger>
            <TooltipContent data-testid="pull-requests-updated">{updated ?? "Refresh"}</TooltipContent>
          </Tooltip>
        </header>

<<<<<<< HEAD
        <div data-testid="pull-requests-summary" className="flex items-center gap-2">
          {state === "open" && summary.needReview > 0 ? (
            <span className="inline-flex h-7.5 items-center gap-2 rounded-lg bg-surface-2 pr-1.5 pl-2.5 text-ui-sm font-medium text-text">
              <StatusDot tone="waiting" />
              {summary.needReview} {summary.needReview === 1 ? "needs" : "need"} your review
            </span>
          ) : null}
          {state !== "open" || trouble === "" ? null : <span className="text-ui-sm text-text-muted">{trouble}</span>}
          <span className="flex-1" />
          <FilterMenu filter={view.filter} count={filters} onChange={setFilter} />
          <SortMenu sort={view.sort} onChange={(sort) => setView({ ...view, sort })} />
        </div>
=======
        {state === "open" && (summary.needReview > 0 || trouble !== "") ? (
          <div data-testid="pull-requests-summary" className="flex items-center gap-2">
            {summary.needReview > 0 ? (
              <span className="inline-flex h-7.5 items-center gap-2 rounded-md bg-surface-2 pr-1.5 pl-2.5 text-ui-sm font-medium text-text">
                <StatusDot tone="waiting" />
                {summary.needReview} {summary.needReview === 1 ? "needs" : "need"} your review
              </span>
            ) : null}
            {trouble === "" ? null : <span className="text-ui-sm text-text-muted">{trouble}</span>}
          </div>
        ) : null}
>>>>>>> 7e74a66e2313006c59be71f2fc84098be7157037

        {error !== null ? (
          <p data-testid="pull-requests-error" role="alert" className="text-ui-sm text-status-danger">
            Could not read the pull requests: {error}
          </p>
        ) : null}

        {loading ? (
          <div className="flex justify-center py-12">
            <Spinner />
          </div>
        ) : items.length > 0 ? (
          <Card data-testid="pull-requests-list" aria-label={`${PR_STATES.find((s) => s.value === state)?.label} pull requests`} className="overflow-hidden rounded-2xl">
            <ul className="divide-y divide-border">
              {items.map((pr) => (
                <li key={`${pr.projectId}:${pr.number}`}>
                  <PrRow pr={pr} now={now} />
                </li>
              ))}
            </ul>
          </Card>
        ) : list !== null && all.length > 0 ? (
          <EmptyState
            data-testid="pull-requests-filtered-empty"
            icon="filter"
            title="No pull requests match the filter"
            description="Clear the filter to see every one."
            action={
              <Button variant="outline" size="sm" className={CONTROL} onClick={() => setFilter(NO_PR_FILTER)}>
                Clear filter
              </Button>
            }
          />
        ) : list !== null ? (
          <EmptyState
            data-testid="pull-requests-empty"
            icon="pullRequest"
            title={state === "open" ? "No open pull requests" : state === "merged" ? "No merged pull requests" : "No closed pull requests"}
            description={hints.length > 0 && items.length === 0 ? hints[0] : "Pull requests you or your agents open on GitHub show here."}
          />
        ) : null}

        {hints.length > 0 && all.length > 0 ? (
          <ul data-testid="pull-requests-unavailable" className="flex flex-col gap-1 text-ui-sm text-text-muted">
            {hints.map((h) => (
              <li key={h}>{h}</li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
}

/** Filter: the review, the checks and who opened it; the button counts the filters that are on. */
function FilterMenu({ filter, count, onChange }: { readonly filter: PrFilter; readonly count: number; readonly onChange: (f: PrFilter) => void }) {
  const toggle = <K extends "review" | "checks">(key: K, value: PrFilter[K][number]) => {
    const now = filter[key] as ReadonlyArray<string>;
    onChange({ ...filter, [key]: now.includes(value) ? now.filter((v) => v !== value) : [...now, value] });
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button data-testid="pull-requests-filter" data-count={count} variant="outline" size="sm" className={CONTROL}>
          <Icon name="filter" size="sm" />
          Filter
          {count > 0 ? (
            <span data-testid="pull-requests-filter-count" className="inline-flex h-4 items-center rounded-lg bg-surface-2 px-[5px] font-mono text-[10.5px] text-text-muted">
              {count}
            </span>
          ) : null}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-52">
        <DropdownMenuLabel className="text-ui-xs font-normal text-text-muted">Review</DropdownMenuLabel>
        {PR_REVIEWS.map((r) => (
          <DropdownMenuCheckboxItem
            key={r.value}
            data-testid="pull-requests-filter-review"
            data-value={r.value}
            checked={filter.review.includes(r.value)}
            onSelect={(e) => e.preventDefault()}
            onCheckedChange={() => toggle("review", r.value)}
          >
            {r.label}
          </DropdownMenuCheckboxItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-ui-xs font-normal text-text-muted">Checks</DropdownMenuLabel>
        {PR_CHECKS.map((c) => (
          <DropdownMenuCheckboxItem
            key={c.value}
            data-testid="pull-requests-filter-checks"
            data-value={c.value}
            checked={filter.checks.includes(c.value)}
            onSelect={(e) => e.preventDefault()}
            onCheckedChange={() => toggle("checks", c.value)}
          >
            {c.label}
          </DropdownMenuCheckboxItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-ui-xs font-normal text-text-muted">Opened by</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={filter.opener} onValueChange={(v) => onChange({ ...filter, opener: v as PrOpener })}>
          {PR_OPENERS.map((o) => (
            <DropdownMenuRadioItem key={o.value} value={o.value} data-testid="pull-requests-filter-opener" data-value={o.value} onSelect={(e) => e.preventDefault()}>
              {o.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {count > 0 ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem data-testid="pull-requests-filter-clear" onSelect={() => onChange(NO_PR_FILTER)}>
              Clear filters
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Sort: Recently updated (the default), Newest or Oldest. */
function SortMenu({ sort, onChange }: { readonly sort: PrSort; readonly onChange: (s: PrSort) => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button data-testid="pull-requests-sort" data-sort={sort} variant="outline" size="sm" className={CONTROL}>
          <span className="text-text-muted">Sort</span>
          {PR_SORTS.find((s) => s.value === sort)?.label}
          <Icon name="chevronDown" size="sm" className="text-text-muted" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuRadioGroup value={sort} onValueChange={(v) => onChange(v as PrSort)}>
          {PR_SORTS.map((s) => (
            <DropdownMenuRadioItem key={s.value} value={s.value} data-testid="pull-requests-sort-item" data-value={s.value}>
              {s.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** One pull request: title; project · branch → base · agent · when; checks and review; the diff's size. */
function PrRow({ pr, now }: { readonly pr: ScmPrListItem; readonly now: number }) {
  const checks = checksLine(pr);
  const review = reviewLine(pr);
  const ago = agoShort(pr.updatedAt, now);
  return (
    <a
      data-testid="pull-requests-row"
      data-project-id={pr.projectId}
      data-number={pr.number}
      href={pr.url}
      target="_blank"
      rel="noreferrer"
      className="flex min-h-18 items-center gap-3.5 px-4 py-3 outline-none hover:bg-surface-2 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
    >
      <Icon name={pr.prState === "MERGED" ? "merge" : "pullRequest"} className="text-text-muted" />
      <span className="flex min-w-0 flex-1 flex-col gap-1.5">
        <span className="truncate text-ui-base font-medium text-text">{pr.title}</span>
        <span className="flex min-w-0 items-center gap-1.5 overflow-hidden text-ui-sm whitespace-nowrap text-text-muted">
          <Icon name="folder" size="sm" />
          <span>{pr.projectName}</span>
          <span aria-hidden="true">·</span>
          <span className="truncate font-mono text-ui-xs">
            {pr.head} → {pr.base}
          </span>
          {pr.byAgent ? (
            <>
              <span aria-hidden="true">·</span>
              <Icon name="agent" size="sm" label="Opened by an agent" />
            </>
          ) : null}
          {ago === "" ? null : (
            <>
              <span aria-hidden="true">·</span>
              <span>{ago}</span>
            </>
          )}
        </span>
      </span>
      <span className="flex w-36 shrink-0 flex-col gap-1.5 text-ui-sm">
        <span data-testid="pull-requests-checks" className={cn("flex items-center gap-1.5", checks.loud ? "text-text" : "text-text-muted")}>
          {checks.tone === "pass" ? <Icon name="check" size="sm" /> : checks.tone === null ? null : <StatusDot tone={checks.tone} />}
          {checks.text}
        </span>
        <span data-testid="pull-requests-review" className={review.loud ? "font-medium text-text" : "text-text-muted"}>
          {review.text}
        </span>
      </span>
      <span className="font-mono text-ui-xs whitespace-nowrap text-text">
        +{pr.additions} <span className="text-text-muted">−{pr.deletions}</span>
      </span>
      <Icon name="chevronRight" size="sm" className="text-text-muted" />
    </a>
  );
}
