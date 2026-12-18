import { SCM_PR_POLL_MS, type ScmPrAuthor, type ScmPrList, type ScmPrListItem, type ScmPrListState } from "@aftermath/contracts";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { Avatar } from "@/components/ui/avatar";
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
import { StatusGlyph } from "@/components/run-lamp";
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
} from "@/shell/pull-requests-view";
import { GitHubItems } from "./git-github-items";
import { GitRowMenu } from "./git-row-menu";
import { GitBar, GitCell, GitWho } from "./git-ui";
import { inPrScope, type PrScope } from "./git-view";
import { errorText } from "./scm-view";

/*
 * UI v3 Git page, Pull requests (VSlackGitPullRequests): the repository's pull requests, everyone's
 * (`ScmPrList` with `author: "anyone"`), or the owner's own, the ones waiting for the owner's
 * review, or the agents'. Open, Merged or Closed; Filter (with the sort) kept per project. What the
 * open ones ask of the owner sits above the list. A row opens the pull request on GitHub; its "…"
 * also copies the link. Read again every minute while shown.
 */

const SCOPES: ReadonlyArray<{ readonly value: PrScope; readonly label: string }> = [
  { value: "everyone", label: "Everyone" },
  { value: "mine", label: "Created by me" },
  { value: "review", label: "Review requests" },
  { value: "agents", label: "Agents" },
];

type Loaded = { readonly list: ScmPrList | null; readonly error: string | null };

/** One project's pull requests of `state` by `author`, read now and every `SCM_PR_POLL_MS`; the last good list stays on a failed read. */
export const usePrList = (projectId: string, state: ScmPrListState, author: ScmPrAuthor, live: boolean) => {
  const key = `${projectId}:${state}:${author}`;
  const [byKey, setByKey] = useState<Partial<Record<string, Loaded>>>({});
  const load = useCallback(async () => {
    const r = await call((c) => c.ScmPrList({ state, projectId, author }));
    setByKey((prev) => ({
      ...prev,
      [key]: r.ok ? { list: r.value, error: null } : { list: prev[key]?.list ?? null, error: errorText(r.error) },
    }));
  }, [key, state, projectId, author]);
  useEffect(() => {
    if (!live) return;
    void load();
    const id = setInterval(() => void load(), SCM_PR_POLL_MS);
    return () => clearInterval(id);
  }, [load, live]);
  const got = byKey[key];
  return { list: got?.list ?? null, error: got?.error ?? null, loading: got === undefined };
};

export function GitPullRequests({
  projectId,
  visible,
  thisBranch,
  onOpenCount,
}: {
  readonly projectId: string;
  readonly visible: boolean;
  /** The checked-out branch's own pull request card, under the list (none: the design has none). */
  readonly thisBranch?: ReactNode;
  /** Everyone's open pull requests, for the tab's count. */
  readonly onOpenCount: (n: number) => void;
}) {
  const [state, setState] = useState<ScmPrListState>("open");
  const [scope, setScope] = useState<PrScope>("everyone");
  const author: ScmPrAuthor = scope === "mine" ? "me" : "anyone";
  const { list, error, loading } = usePrList(projectId, state, author, visible);
  const now = useNow();
  const [view, setView] = usePrView(projectId);

  const listed = list?.items ?? [];
  const all = listed.filter((pr) => inPrScope(pr, scope));
  useEffect(() => {
    if (state === "open" && scope === "everyone" && list !== null) onOpenCount(list.items.length);
  }, [state, scope, list, onOpenCount]);
  const items = sortPrs(
    all.filter((pr) => matchesPrFilter(pr, view.filter)),
    view.sort,
  );
  const filters = activeFilterCount(view.filter);
  const setFilter = (filter: PrFilter) => setView({ ...view, filter });
  const hints = unavailableLines(list?.unavailable ?? [], 1);
  const summary = openSummary(all);
  const trouble = troubleText(summary);
  // "Review requests · 3": what waits for the owner among those listed, whatever the scope.
  const asked = state === "open" ? listed.filter((pr) => inPrScope(pr, "review")).length : 0;

  return (
    <div data-testid="pull-requests" data-state={state} data-scope={scope} className="flex min-h-0 flex-1 flex-col overflow-auto">
      <GitBar>
        <SegmentedControl size="sm" aria-label="Whose pull requests" value={scope} onValueChange={(v) => setScope(v as PrScope)}>
          {SCOPES.map((s) => (
            <SegmentedControlItem key={s.value} value={s.value} data-testid={`pull-requests-scope-${s.value}`} className="flex-none">
              {s.value === "review" && asked > 0 ? `${s.label} · ${asked}` : s.label}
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
        <FilterMenu filter={view.filter} count={filters} sort={view.sort} onChange={setFilter} onSort={(sort) => setView({ ...view, sort })} />
      </GitBar>

      <div data-testid="pull-requests-summary" className="flex min-h-0 items-center gap-2 px-5 text-ui-sm empty:hidden">
        {state === "open" && summary.needReview > 0 ? (
          <span className="flex items-center gap-2 pb-2.5 font-semibold text-text">
            <StatusGlyph state="needs-you" label="Waiting for your review" />
            {summary.needReview} {summary.needReview === 1 ? "waits" : "wait"} for your review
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

      {thisBranch ?? null}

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

/** Filter: the review, the checks and who opened it, then the sort; the button counts the filters that are on. */
function FilterMenu({
  filter,
  count,
  sort,
  onChange,
  onSort,
}: {
  readonly filter: PrFilter;
  readonly count: number;
  readonly sort: PrSort;
  readonly onChange: (f: PrFilter) => void;
  readonly onSort: (s: PrSort) => void;
}) {
  const toggle = <K extends "review" | "checks">(key: K, value: PrFilter[K][number]) => {
    const now = filter[key] as ReadonlyArray<string>;
    onChange({ ...filter, [key]: now.includes(value) ? now.filter((v) => v !== value) : [...now, value] });
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button data-testid="pull-requests-filter" data-count={count} data-sort={sort} variant="outline" size="compact">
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
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-ui-xs font-normal text-text-muted">Sort</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={sort} onValueChange={(v) => onSort(v as PrSort)}>
          {PR_SORTS.map((s) => (
            <DropdownMenuRadioItem key={s.value} value={s.value} data-testid="pull-requests-sort-item" data-value={s.value} onSelect={(e) => e.preventDefault()}>
              {s.label}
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

/** The checks' word and its mark: a ringed cross failing, a tick passing, needs-you on a conflict, a notch running. */
function ChecksMark({ tone }: { readonly tone: ReturnType<typeof checksLine>["tone"] }) {
  if (tone === "pass") return <Icon name="check" size="sm" />;
  if (tone === "danger") return <Icon name="failed" size="sm" className="text-status-danger" />;
  if (tone === "waiting") return <StatusGlyph state="needs-you" label="Merge conflict" />;
  if (tone === "running") return <Icon name="spinner" size="sm" />;
  return null;
}

/**
 * One pull request (`.s3-li`, 56): title and number; who · branch · when; checks over review;
 * reviewers; comments; "…". The row opens it on GitHub.
 */
function PrRow({ pr, now }: { readonly pr: ScmPrListItem; readonly now: number }) {
  const checks = checksLine(pr);
  const review = reviewLine(pr);
  const ago = agoShort(pr.updatedAt, now);
  const reviewers = pr.reviewers ?? [];
  return (
    <div
      data-testid="pull-requests-row"
      data-project-id={pr.projectId}
      data-number={pr.number}
      className="flex min-h-14 items-center gap-3 border-b border-sidebar-line px-5 py-2 hover:bg-s3-fill"
    >
      <a
        data-testid="pull-requests-link"
        href={pr.url}
        target="_blank"
        rel="noreferrer"
        className="flex min-w-0 flex-1 items-center gap-3 self-stretch rounded-md outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <Icon name={pr.prState === "MERGED" ? "merge" : "pullRequest"} className="text-s3-muted" />
        <span className="flex min-w-0 flex-1 flex-col gap-0.75">
          <span className="flex min-w-0 items-baseline gap-1.5">
            <span className="truncate text-ui-base font-medium text-text">{pr.title}</span>
            <span className="shrink-0 font-mono text-ui-sm text-s3-muted">#{pr.number}</span>
          </span>
          <span className="flex min-w-0 items-center gap-1.25 overflow-hidden text-ui-sm whitespace-nowrap text-s3-muted">
            <GitWho name={pr.author ?? ""} agent={pr.byAgent} />
            {pr.author === undefined || pr.author === "" ? null : <span aria-hidden="true">·</span>}
            <span className="truncate font-mono">{pr.head}</span>
            {ago === "" ? null : (
              <>
                <span aria-hidden="true">·</span>
                <span>{ago}</span>
              </>
            )}
          </span>
        </span>
      </a>
      <GitCell className="w-42.5 flex-col items-start gap-0.5">
        <span data-testid="pull-requests-checks" className={cn("flex items-center gap-1.25", checks.loud ? "text-text" : undefined)}>
          <ChecksMark tone={checks.tone} />
          {checks.text}
        </span>
        <span data-testid="pull-requests-review" className="text-text">
          {review.text}
        </span>
      </GitCell>
      <GitCell data-testid="pull-requests-reviewers" className="w-14">
        {reviewers.slice(0, 3).map((r, i) => (
          <Avatar key={r} name={r} size="xs" label={`Reviewer ${r}`} className={cn("ring-2 ring-bg", i > 0 && "-ml-1.5")} />
        ))}
      </GitCell>
      <GitCell data-testid="pull-requests-comments" className="w-10 tabular-nums">
        {pr.comments === undefined || pr.comments === 0 ? null : (
          <span className="flex items-center gap-1.25" aria-label={`${pr.comments} ${pr.comments === 1 ? "comment" : "comments"}`}>
            <Icon name="chatCircle" size="sm" />
            {pr.comments}
          </span>
        )}
      </GitCell>
      <GitRowMenu label={`More for #${pr.number}`} data-testid="pull-requests-row-menu">
        <GitHubItems url={pr.url} />
      </GitRowMenu>
    </div>
  );
}
