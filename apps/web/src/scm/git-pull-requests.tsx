import { SCM_PR_POLL_MS, type ScmPrAuthor, type ScmPrList, type ScmPrListItem, type ScmPrListState } from "@aftermath/contracts";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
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
import { cn } from "@/lib/utils";
import { useNow } from "@/lib/use-now";
import { usePrView } from "@/shell/pull-requests-prefs";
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
} from "@/shell/pull-requests-view";
import { GitBar, GitCell, GitWho } from "./git-ui";
import { inPrScope, type PrScope } from "./git-view";
import { errorText } from "./scm-view";

/*
 * UI v3 Git page, Pull requests (VSlackGitPullRequests): the repository's pull requests, everyone's
 * (`ScmPrList` with `author: "anyone"`), or the owner's own, the ones waiting for a review, or the
 * agents'. Open, Merged or Closed; Filter and Sort kept per project (UI v2's, design sync
 * 2026-12-14). What the open ones ask of the owner sits above the list. A row opens the pull
 * request on GitHub. Read again every minute while shown, and on Refresh.
 */


const SCOPES: ReadonlyArray<{ readonly value: PrScope; readonly label: string }> = [
  { value: "everyone", label: "Everyone" },
  { value: "mine", label: "Created by me" },
  { value: "review", label: "Review requests" },
  { value: "agents", label: "Agents" },
];

type Loaded = { readonly list: ScmPrList | null; readonly error: string | null; readonly at: number | null };

/**
 * One project's pull requests of `state` by `author`, read now and every `SCM_PR_POLL_MS`; the last
 * good list stays on a failed read. `refresh` reads again at once; `at`: the last good read.
 */
export const usePrList = (projectId: string, state: ScmPrListState, author: ScmPrAuthor, live: boolean) => {
  const key = `${projectId}:${state}:${author}`;
  const [byKey, setByKey] = useState<Partial<Record<string, Loaded>>>({});
  const [refreshing, setRefreshing] = useState(false);
  const load = useCallback(async () => {
    const r = await call((c) => c.ScmPrList({ state, projectId, author }));
    setByKey((prev) => ({
      ...prev,
      [key]: r.ok
        ? { list: r.value, error: null, at: Date.now() }
        : { list: prev[key]?.list ?? null, error: errorText(r.error), at: prev[key]?.at ?? null },
    }));
  }, [key, state, projectId, author]);
  useEffect(() => {
    if (!live) return;
    void load();
    const id = setInterval(() => void load(), SCM_PR_POLL_MS);
    return () => clearInterval(id);
  }, [load, live]);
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
  const got = byKey[key];
  return { list: got?.list ?? null, error: got?.error ?? null, at: got?.at ?? null, loading: got === undefined, refreshing, refresh };
};

export function GitPullRequests({
  projectId,
  visible,
  thisBranch,
  onOpenCount,
}: {
  readonly projectId: string;
  readonly visible: boolean;
  /** The checked-out branch's own pull request card (the project checkout only), under the list. */
  readonly thisBranch: ReactNode;
  /** Everyone's open pull requests, for the tab's count. */
  readonly onOpenCount: (n: number) => void;
}) {
  const [state, setState] = useState<ScmPrListState>("open");
  const [scope, setScope] = useState<PrScope>("everyone");
  const author: ScmPrAuthor = scope === "mine" ? "me" : "anyone";
  const { list, error, at, loading, refreshing, refresh } = usePrList(projectId, state, author, visible);
  const now = useNow();
  const [view, setView] = usePrView(projectId);

  const all = (list?.items ?? []).filter((pr) => inPrScope(pr, scope));
  useEffect(() => {
    if (state === "open" && scope === "everyone" && list !== null) onOpenCount(list.items.length);
  }, [state, scope, list, onOpenCount]);
  const items = sortPrs(
    all.filter((pr) => matchesPrFilter(pr, view.filter)),
    view.sort,
  );
  const filters = activeFilterCount(view.filter);
  const setFilter = (filter: PrFilter) => setView({ ...view, filter });
  const updated = at === null ? null : updatedAgo(at, Math.max(now, at));
  const hints = unavailableLines(list?.unavailable ?? [], 1);
  const summary = openSummary(all);
  const trouble = troubleText(summary);

  return (
    <div data-testid="pull-requests" data-state={state} data-scope={scope} className="flex min-h-0 flex-1 flex-col overflow-auto">
      <GitBar>
        <SegmentedControl size="sm" aria-label="Whose pull requests" value={scope} onValueChange={(v) => setScope(v as PrScope)}>
          {SCOPES.map((s) => (
            <SegmentedControlItem key={s.value} value={s.value} data-testid={`pull-requests-scope-${s.value}`} className="flex-none">
              {s.label}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        <span className="flex-1" />
        <SegmentedControl size="sm" aria-label="Pull request state" value={state} onValueChange={(v) => setState(v as ScmPrListState)}>
          {PR_STATES.map((s) => (
            <SegmentedControlItem key={s.value} value={s.value} data-testid={`pull-requests-${s.value}`} className="flex-none">
              {s.value === "open" && state === "open" && list !== null ? `${s.label} · ${all.length}` : s.label}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        <FilterMenu filter={view.filter} count={filters} onChange={setFilter} />
        <SortMenu sort={view.sort} onChange={(sort) => setView({ ...view, sort })} />
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              data-testid="pull-requests-refresh"
              variant="quiet"
              size="icon-compact"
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
      </GitBar>

      <div data-testid="pull-requests-summary" className="flex min-h-0 items-center gap-2 px-5 text-ui-sm empty:hidden">
        {state === "open" && summary.needReview > 0 ? (
          <span className="flex items-center gap-2 pb-2.5 font-semibold text-text">
            <StatusDot tone="waiting" />
            {summary.needReview} {summary.needReview === 1 ? "needs" : "need"} your review
          </span>
        ) : null}
        {state !== "open" || trouble === "" ? null : <span className="pb-2.5 text-s3-muted">{trouble}</span>}
      </div>

      {error !== null ? (
        <p data-testid="pull-requests-error" role="alert" className="px-5 py-2 text-ui-sm text-status-danger">
          Could not read the pull requests: {error}
        </p>
      ) : null}

      {loading ? (
        <div className="flex justify-center py-12">
          <Spinner />
        </div>
      ) : items.length > 0 ? (
        <ul data-testid="pull-requests-list" aria-label={`${PR_STATES.find((s) => s.value === state)?.label} pull requests`} className="flex flex-col border-t border-sidebar-line">
          {items.map((pr) => (
            <li key={`${pr.projectId}:${pr.number}`}>
              <PrRow pr={pr} now={now} />
            </li>
          ))}
        </ul>
      ) : list !== null && all.length > 0 ? (
        <EmptyState
          data-testid="pull-requests-filtered-empty"
          icon="filter"
          title="No pull requests match the filter"
          description="Clear the filter to see every one."
          action={
            <Button variant="outline" size="compact" onClick={() => setFilter(NO_PR_FILTER)}>
              Clear filter
            </Button>
          }
        />
      ) : list !== null ? (
        <EmptyState
          data-testid="pull-requests-empty"
          icon="pullRequest"
          title={state === "open" ? "No open pull requests" : state === "merged" ? "No merged pull requests" : "No closed pull requests"}
          description={hints.length > 0 ? hints[0] : "Pull requests opened on GitHub show here."}
        />
      ) : null}

      {thisBranch}

      {hints.length > 0 && all.length > 0 ? (
        <ul data-testid="pull-requests-unavailable" className="flex flex-col gap-1 px-5 py-3 text-ui-sm text-s3-muted">
          {hints.map((h) => (
            <li key={h}>{h}</li>
          ))}
        </ul>
      ) : null}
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
        <Button data-testid="pull-requests-filter" data-count={count} variant="outline" size="compact">
          <Icon name="filter" size="sm" />
          Filter
          {count > 0 ? (
            <span data-testid="pull-requests-filter-count" className="inline-flex h-4 items-center rounded-md bg-s3-fill px-1.25 font-mono text-ui-xs text-s3-muted tabular-nums">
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
        <Button data-testid="pull-requests-sort" data-sort={sort} variant="outline" size="compact">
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

/** One pull request (`.s3-li`): title and number; who · branch · when; checks over review; the diff's size. */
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
      className="flex min-h-15 items-center gap-3 border-b border-sidebar-line px-5 py-2.5 outline-none hover:bg-s3-fill focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
    >
      <Icon name={pr.prState === "MERGED" ? "merge" : "pullRequest"} className="text-s3-muted" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.75">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-ui-base font-medium text-text">{pr.title}</span>
          <span className="shrink-0 font-mono text-ui-sm text-s3-muted">#{pr.number}</span>
        </span>
        <span className="flex min-w-0 items-center gap-1.25 overflow-hidden text-ui-sm whitespace-nowrap text-s3-muted">
          <GitWho name={pr.author ?? ""} agent={pr.byAgent} />
          {pr.author === undefined || pr.author === "" ? null : <span aria-hidden="true">·</span>}
          <span className="truncate font-mono text-ui-xs">
            {pr.head} → {pr.base}
          </span>
          {ago === "" ? null : (
            <>
              <span aria-hidden="true">·</span>
              <span>{ago}</span>
            </>
          )}
        </span>
      </span>
      <GitCell className="w-42.5 flex-col items-start gap-0.5">
        <span data-testid="pull-requests-checks" className={cn("flex items-center gap-1.25", checks.loud ? "text-text" : undefined)}>
          {checks.tone === "pass" ? <Icon name="check" size="sm" /> : checks.tone === null ? null : <StatusDot tone={checks.tone} />}
          {checks.text}
        </span>
        <span data-testid="pull-requests-review" className={review.loud ? "font-medium text-text" : undefined}>
          {review.text}
        </span>
      </GitCell>
      <GitCell className="w-20 justify-end font-mono text-ui-xs text-text">
        +{pr.additions} <span className="text-s3-muted">−{pr.deletions}</span>
      </GitCell>
      <Icon name="external" size="sm" className="text-s3-muted" />
    </a>
  );
}
