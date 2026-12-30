import { SCM_PR_POLL_MS, type ScmPrAuthor, type ScmPrList, type ScmPrListItem, type ScmPrListState } from "@aftermath/contracts";
import { useCallback, useEffect, useState } from "react";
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
import { Spinner } from "@/components/ui/spinner";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { useNow } from "@/lib/use-now";
import { usePrView } from "@/shell/pull-requests-prefs";
import {
  activeFilterCount,
  matchesPrFilter,
  NO_PR_FILTER,
  PR_CHECKS,
  PR_OPENERS,
  PR_REVIEWS,
  PR_SORTS,
  PR_STATES,
  type PrFilter,
  type PrOpener,
  type PrSort,
  sortPrs,
  unavailableLines,
} from "@/shell/pull-requests-view";
import { HeadButton } from "./git-diff-head";
import { GitNewPullRequest } from "./git-pr-new";
import { GitPullRequestPage } from "./git-pr-page";
import { NotConnected } from "@/settings/connect-forge";
import { matchesPrSearch, prAuthor, prChecks, prReview } from "./git-pr-view";
import { BarButton, GitSearch, ToneMark } from "./git-ui";
import { inPrScope, type PrScope } from "./git-view";
import { errorText, whenIso } from "./scm-view";

/*
 * The Git page's Pull requests: the repository's (`ScmPrList`), Open, Merged or Closed; Mine and
 * "Waiting for my review" narrow them; a search and the filter with the sort (kept per project).
 * A row opens the pull request's own page here (⌘-click: in the browser), "New pull request" the form.
 * Read again every minute while shown.
 */

type Loaded = { readonly list: ScmPrList | null; readonly error: string | null };
type Shown = { readonly kind: "list" } | { readonly kind: "new" } | { readonly kind: "pr"; readonly number: number };
const LIST: Shown = { kind: "list" };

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
  return { list: got?.list ?? null, error: got?.error ?? null, loading: got === undefined, reload: load };
};

export function GitPullRequests({
  projectId,
  visible,
  branch,
  onOpenCount,
  onPushed,
}: {
  readonly projectId: string;
  readonly visible: boolean;
  /** The checked-out branch: where a new pull request comes from. */
  readonly branch: string | null;
  /** Everyone's open pull requests, for the tab's count. */
  readonly onOpenCount: (n: number) => void;
  /** A new pull request pushed its branch. */
  readonly onPushed: () => void;
}) {
  const [shown, setShown] = useState<Shown>(LIST);
  if (shown.kind === "pr")
    return <GitPullRequestPage key={shown.number} projectId={projectId} number={shown.number} visible={visible} onBack={() => setShown(LIST)} />;
  if (shown.kind === "new")
    return (
      <GitNewPullRequest
        projectId={projectId}
        branch={branch}
        onCancel={() => setShown(LIST)}
        onOpen={(number) => setShown({ kind: "pr", number })}
        onPushed={onPushed}
      />
    );
  return <PrTable projectId={projectId} visible={visible} onOpenCount={onOpenCount} onOpen={(number) => setShown({ kind: "pr", number })} onNew={() => setShown({ kind: "new" })} />;
}

function PrTable({
  projectId,
  visible,
  onOpenCount,
  onOpen,
  onNew,
}: {
  readonly projectId: string;
  readonly visible: boolean;
  readonly onOpenCount: (n: number) => void;
  readonly onOpen: (number: number) => void;
  readonly onNew: () => void;
}) {
  const [state, setState] = useState<ScmPrListState>("open");
  const [scope, setScope] = useState<PrScope>("everyone");
  /** The search field: null while it is closed. */
  const [query, setQuery] = useState<string | null>(null);
  const author: ScmPrAuthor = scope === "mine" ? "me" : "anyone";
  const { list, error, loading, reload } = usePrList(projectId, state, author, visible);
  const now = useNow();
  const [view, setView] = usePrView(projectId);

  const all = (list?.items ?? []).filter((pr) => inPrScope(pr, scope));
  useEffect(() => {
    if (state === "open" && scope === "everyone" && list !== null) onOpenCount(list.items.length);
  }, [state, scope, list, onOpenCount]);
  const items = sortPrs(
    all.filter((pr) => matchesPrFilter(pr, view.filter) && matchesPrSearch(pr, query ?? "")),
    view.sort,
  );
  const setFilter = (filter: PrFilter) => setView({ ...view, filter });
  const hints = unavailableLines(list?.unavailable ?? [], 1);
  const missing = list?.unavailable.find((u) => u.connect !== undefined);
  const toggleScope = (s: PrScope) => setScope((cur) => (cur === s ? "everyone" : s));

  return (
    <div data-testid="pull-requests" data-state={state} data-scope={scope} className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-13 shrink-0 flex-wrap items-center gap-0.5 border-b border-sidebar-line py-2.5 pr-3.5 pl-3">
        {PR_STATES.map((s) => (
          <BarButton key={s.value} data-testid={`pull-requests-${s.value}`} aria-pressed={state === s.value} onClick={() => setState(s.value)}>
            {s.value === "open" && state === "open" && list !== null && list.unavailable.length === 0 ? `${s.label} ${all.length}` : s.label}
          </BarButton>
        ))}
        <span aria-hidden="true" className="mx-2 h-4 w-px bg-sidebar-line" />
        <BarButton data-testid="pull-requests-scope-mine" aria-pressed={scope === "mine"} onClick={() => toggleScope("mine")}>
          Mine
        </BarButton>
        <BarButton data-testid="pull-requests-scope-review" aria-pressed={scope === "review"} onClick={() => toggleScope("review")}>
          Waiting for my review
        </BarButton>
        <span className="flex-1" />
        {query === null ? null : (
          <GitSearch
            data-testid="pull-requests-search"
            value={query}
            onChange={setQuery}
            placeholder="Search pull requests"
            autoFocus
            onKeyDown={(e) => {
              if (e.key === "Escape") setQuery(null);
            }}
            className="w-55 bg-transparent"
          />
        )}
        <HeadButton icon="search" label="Search" data-testid="pull-requests-search-open" aria-pressed={query !== null} onClick={() => setQuery((q) => (q === null ? "" : null))} />
        <FilterMenu filter={view.filter} sort={view.sort} onChange={setFilter} onSort={(sort) => setView({ ...view, sort })} />
        <Button type="button" size="compact" data-testid="pull-requests-new" className="ml-2" onClick={onNew}>
          <Icon name="add" size="sm" />
          New pull request
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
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
          <ul data-testid="pull-requests-list" aria-label={`${PR_STATES.find((s) => s.value === state)?.label} pull requests`} className="flex flex-col">
            {items.map((pr) => (
              <li key={`${pr.projectId}:${pr.number}`}>
                <PrRow pr={pr} now={now} onOpen={onOpen} />
              </li>
            ))}
          </ul>
        ) : list !== null && all.length > 0 ? (
          <EmptyState
            data-testid="pull-requests-filtered-empty"
            icon="filter"
            title="No pull requests match"
            description="Clear the search and the filter to see every one."
            action={
              <Button
                variant="outline"
                size="compact"
                onClick={() => {
                  setFilter(NO_PR_FILTER);
                  setQuery(null);
                }}
              >
                Clear
              </Button>
            }
          />
        ) : missing?.connect !== undefined ? (
          <NotConnected place={missing.connect} what="pull requests" projectName={missing.projectName} onConnected={() => void reload()} />
        ) : list !== null ? (
          <EmptyState
            data-testid="pull-requests-empty"
            icon="pullRequest"
            title={
              scope === "review" ? "Nothing waits for your review" : state === "open" ? "No open pull requests" : state === "merged" ? "No merged pull requests" : "No closed pull requests"
            }
            description={hints.length > 0 ? hints[0] : "New pull requests show here."}
          />
        ) : null}

        {hints.length > 0 && all.length > 0 ? (
          <ul data-testid="pull-requests-unavailable" className="flex flex-col gap-1 px-5 py-3 text-ui-sm text-s3-muted">
            {hints.map((h) => (
              <li key={h}>{h}</li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
}

/** Filter: the review, the checks and who opened it, then the sort; the button counts the filters that are on. */
function FilterMenu({
  filter,
  sort,
  onChange,
  onSort,
}: {
  readonly filter: PrFilter;
  readonly sort: PrSort;
  readonly onChange: (f: PrFilter) => void;
  readonly onSort: (s: PrSort) => void;
}) {
  const count = activeFilterCount(filter);
  const toggle = <K extends "review" | "checks">(key: K, value: PrFilter[K][number]) => {
    const now = filter[key] as ReadonlyArray<string>;
    onChange({ ...filter, [key]: now.includes(value) ? now.filter((v) => v !== value) : [...now, value] });
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="quiet"
          size="icon-compact"
          data-testid="pull-requests-filter"
          data-count={count}
          data-sort={sort}
          aria-label={count === 0 ? "Filter and sort" : `Filter and sort, ${count} on`}
          title="Filter and sort"
          className={cn("relative size-7", count > 0 && "text-text")}
        >
          <Icon name="filter" size="sm" />
          {count > 0 ? (
            <span data-testid="pull-requests-filter-count" className="absolute -top-0.5 -right-0.5 inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-s3-fill-2 px-1 text-ui-xs leading-none text-text tabular-nums">
              <span className="scale-85">{count}</span>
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

/** One pull request, 62 px: title and number over who, when and the branch; the checks; the review. */
function PrRow({ pr, now, onOpen }: { readonly pr: ScmPrListItem; readonly now: number; readonly onOpen: (number: number) => void }) {
  const checks = prChecks(pr);
  const review = prReview(pr);
  const who = [prAuthor(pr), whenIso(pr.createdAt || pr.updatedAt, now)].filter((t) => t !== "").join(", ");
  return (
    <div data-testid="pull-requests-row" data-project-id={pr.projectId} data-number={pr.number} className="border-sidebar-line hover:bg-s3-fill [li:not(:last-child)>&]:border-b">
      <a
        data-testid="pull-requests-link"
        href={pr.url}
        target="_blank"
        rel="noreferrer"
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey) return;
          e.preventDefault();
          onOpen(pr.number);
        }}
        className="flex min-h-15.25 items-center gap-3.5 px-5 py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset"
      >
        <Icon name={pr.prState === "MERGED" ? "merge" : "pullRequest"} size="sm" className={pr.prState === "OPEN" && !pr.isDraft ? "text-status-success" : "text-s3-muted"} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.75">
          <span className="flex min-w-0 items-baseline gap-1.75 text-ui-row">
            <span className="truncate font-medium text-text">{pr.title}</span>
            <span className="shrink-0 text-s3-muted">#{pr.number}</span>
          </span>
          <span className="flex min-w-0 items-baseline gap-2.5 text-ui-sm text-s3-muted">
            <span className="shrink-0">{who}</span>
            <span className="truncate font-mono text-ui-xs">{pr.head}</span>
          </span>
        </span>
        <span data-testid="pull-requests-checks" className="hidden w-35 shrink-0 items-center gap-1.5 text-ui-sm whitespace-nowrap text-s3-muted @xl:flex">
          {checks.tone === "none" ? null : <ToneMark tone={checks.tone} />}
          {checks.text}
        </span>
        <span data-testid="pull-requests-review" className={cn("hidden w-32.5 shrink-0 truncate text-ui-sm @2xl:block", review.strong ? "text-text" : "text-s3-muted")}>
          {review.text}
        </span>
      </a>
    </div>
  );
}
