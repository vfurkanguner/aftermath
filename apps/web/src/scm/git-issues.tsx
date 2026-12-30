import { SCM_PR_POLL_MS, type ScmIssueFilter, type ScmIssueList, type ScmIssueListItem, type ScmIssueListState } from "@aftermath/contracts";
import { useCallback, useEffect, useState } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Spinner } from "@/components/ui/spinner";
import { call } from "@/data/connection";
import { openCardTarget } from "@/spotlight/openers";
import { useNow } from "@/lib/use-now";
import { NotConnected } from "@/settings/connect-forge";
import { agoShort, unavailableLines } from "@/shell/pull-requests-view";
import { PageItems } from "./git-page-items";
import { GitRowMenu } from "./git-row-menu";
import { GitBar, GitCell, GitLabel, GitWho } from "./git-ui";
import { labelsOf, newIssueUrl } from "./git-view";
import { errorText } from "./scm-view";

/*
 * UI v3 Git page, Issues (VSlackGitIssues): the repository's issues through `gh` (`ScmIssueList`),
 * everyone's, or the ones assigned to or opened by the owner; Open or Closed; a Label filter over
 * what is listed. A row opens the issue on GitHub (its "…" also copies the link); Make a card puts
 * it on the board, then "On the board" opens its card. New issue opens GitHub's form. Read again
 * every minute while shown.
 */

type Scope = "everyone" | ScmIssueFilter;
const SCOPES: ReadonlyArray<{ readonly value: Scope; readonly label: string }> = [
  { value: "everyone", label: "Everyone" },
  { value: "assigned", label: "Assigned to me" },
  { value: "created", label: "Created by me" },
];
const STATES: ReadonlyArray<{ readonly value: ScmIssueListState; readonly label: string }> = [
  { value: "open", label: "Open" },
  { value: "closed", label: "Closed" },
];

export function GitIssues({ projectId, visible, onOpenCount }: { readonly projectId: string; readonly visible: boolean; readonly onOpenCount: (n: number) => void }) {
  const [state, setState] = useState<ScmIssueListState>("open");
  const [scope, setScope] = useState<Scope>("everyone");
  const [labels, setLabels] = useState<ReadonlyArray<string>>([]);
  const key = `${projectId}:${state}:${scope}`;
  const [byKey, setByKey] = useState<Partial<Record<string, { readonly list: ScmIssueList | null; readonly error: string | null }>>>({});
  const now = useNow();

  const load = useCallback(async () => {
    const r = await call((c) => c.ScmIssueList({ state, projectId, ...(scope === "everyone" ? {} : { filter: scope }) }));
    setByKey((prev) => ({ ...prev, [key]: r.ok ? { list: r.value, error: null } : { list: prev[key]?.list ?? null, error: errorText(r.error) } }));
  }, [key, state, projectId, scope]);
  useEffect(() => {
    if (!visible) return;
    void load();
    const id = setInterval(() => void load(), SCM_PR_POLL_MS);
    return () => clearInterval(id);
  }, [load, visible]);

  // "Assigned to me · 1": the owner's open issues, read once when the tab is first shown.
  const assignedKey = `${projectId}:open:assigned`;
  const haveAssigned = byKey[assignedKey] !== undefined;
  useEffect(() => {
    if (!visible || haveAssigned || key === assignedKey) return;
    let alive = true;
    void call((c) => c.ScmIssueList({ state: "open", projectId, filter: "assigned" })).then((r) => {
      if (alive && r.ok) setByKey((prev) => (prev[assignedKey] === undefined ? { ...prev, [assignedKey]: { list: r.value, error: null } } : prev));
    });
    return () => {
      alive = false;
    };
  }, [visible, haveAssigned, key, assignedKey, projectId]);
  const assigned = byKey[assignedKey]?.list?.items.length ?? 0;

  const got = byKey[key];
  const list = got?.list ?? null;
  useEffect(() => {
    if (state === "open" && scope === "everyone" && list !== null) onOpenCount(list.items.length);
  }, [state, scope, list, onOpenCount]);
  const all = list?.items ?? [];
  const items = labels.length === 0 ? all : all.filter((i) => i.labels.some((l) => labels.includes(l)));
  const known = labelsOf(all);
  const hints = unavailableLines(list?.unavailable ?? [], 1);
  const missing = list?.unavailable.find((u) => u.connect !== undefined);
  const newUrl = newIssueUrl(all[0]?.url);
  // P8b "Make a card": one issue at a time; a refusal shows above the list.
  const [adding, setAdding] = useState<number | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const addToBoard = async (issue: ScmIssueListItem) => {
    setAdding(issue.number);
    setAddError(null);
    const r = await call((c) => c.ScmIssueAddToBoard({ projectId: issue.projectId, number: issue.number }));
    setAdding(null);
    if (!r.ok) {
      setAddError(errorText(r.error));
      return;
    }
    // The row shows "On the board" at once; the next read confirms it.
    setByKey((prev) => {
      const cur = prev[key];
      if (cur?.list == null) return prev;
      const items = cur.list.items.map((i) => (i.projectId === issue.projectId && i.number === issue.number ? { ...i, cardId: r.value.cardId } : i));
      return { ...prev, [key]: { ...cur, list: { ...cur.list, items } } };
    });
  };

  return (
    <div data-testid="git-issues" data-state={state} data-scope={scope} className="flex min-h-0 flex-1 flex-col overflow-auto">
      <GitBar>
        <SegmentedControl size="sm" aria-label="Whose issues" value={scope} onValueChange={(v) => setScope(v as Scope)}>
          {SCOPES.map((s) => (
            <SegmentedControlItem key={s.value} value={s.value} data-testid={`git-issues-scope-${s.value}`} className="flex-none">
              {s.value === "assigned" && assigned > 0 ? `${s.label} · ${assigned}` : s.label}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="chip" size="compact" data-testid="git-issues-label" disabled={known.length === 0 && labels.length === 0}>
              {labels.length === 0 ? "Label" : labels.length === 1 ? labels[0] : `${labels.length} labels`}
              <Icon name="chevronDown" size="sm" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="min-w-44">
            {known.map((l) => (
              <DropdownMenuCheckboxItem
                key={l}
                checked={labels.includes(l)}
                onSelect={(e) => e.preventDefault()}
                onCheckedChange={() => setLabels((cur) => (cur.includes(l) ? cur.filter((x) => x !== l) : [...cur, l]))}
              >
                {l}
              </DropdownMenuCheckboxItem>
            ))}
            {labels.length > 0 ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => setLabels([])}>Clear labels</DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
        <span className="flex-1" />
        <SegmentedControl size="sm" aria-label="Issue state" value={state} onValueChange={(v) => setState(v as ScmIssueListState)}>
          {STATES.map((s) => (
            <SegmentedControlItem key={s.value} value={s.value} data-testid={`git-issues-${s.value}`} className="flex-none">
              {s.value === "open" && state === "open" && list !== null ? `${s.label} · ${all.length}` : s.label}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        {newUrl === null ? null : (
          <Button asChild variant="outline" size="compact">
            <a data-testid="git-issues-new" href={newUrl} target="_blank" rel="noreferrer">
              <Icon name="add" size="sm" />
              New issue
            </a>
          </Button>
        )}
      </GitBar>

      {got?.error != null ? (
        <p role="alert" className="px-5 py-2 text-ui-sm text-status-danger">
          Could not read the issues: {got.error}
        </p>
      ) : null}

      {addError !== null ? (
        <p role="alert" data-testid="git-issues-add-error" className="px-5 py-2 text-ui-sm text-status-danger">
          Could not make the card: {addError}
        </p>
      ) : null}

      {got === undefined ? (
        <div className="flex justify-center py-12">
          <Spinner />
        </div>
      ) : items.length > 0 ? (
        <ul data-testid="git-issues-list" className="flex flex-col border-t border-sidebar-line">
          {items.map((i) => (
            <li key={`${i.projectId}:${i.number}`}>
              <IssueRow issue={i} now={now} adding={adding === i.number} busy={adding !== null} onAdd={() => void addToBoard(i)} />
            </li>
          ))}
        </ul>
      ) : missing?.connect !== undefined ? (
        <NotConnected place={missing.connect} what="issues" projectName={missing.projectName} onConnected={() => void load()} />
      ) : (
        <EmptyState
          data-testid="git-issues-empty"
          icon="todo"
          title={labels.length > 0 ? "No issue has those labels" : state === "open" ? "No open issues" : "No closed issues"}
          description={hints.length > 0 ? hints[0] : "New issues show here."}
        />
      )}
    </div>
  );
}

function IssueRow({
  issue,
  now,
  adding,
  busy,
  onAdd,
}: {
  readonly issue: ScmIssueListItem;
  readonly now: number;
  readonly adding: boolean;
  readonly busy: boolean;
  readonly onAdd: () => void;
}) {
  const ago = agoShort(issue.createdAt === "" ? issue.updatedAt : issue.createdAt, now);
  const open = issue.issueState === "OPEN";
  const cardId = issue.cardId;
  const assignee = issue.assignees[0];
  return (
    <div
      data-testid="git-issue-row"
      data-number={issue.number}
      data-on-board={cardId === undefined ? undefined : true}
      className="flex min-h-14 items-center gap-3 border-b border-sidebar-line px-5 py-2 hover:bg-s3-fill"
    >
      <a
        data-testid="git-issue-link"
        href={issue.url}
        target="_blank"
        rel="noreferrer"
        className="flex min-w-0 flex-1 items-center gap-3 self-stretch rounded-md outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <Icon name={open ? "todo" : "done"} className="text-s3-muted" label={open ? "Open" : "Closed"} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.75">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-ui-base font-medium text-text">{issue.title}</span>
            {issue.labels.slice(0, 3).map((l) => (
              <GitLabel key={l}>{l}</GitLabel>
            ))}
          </span>
          <span className="flex min-w-0 items-center gap-1.25 overflow-hidden text-ui-sm whitespace-nowrap text-s3-muted">
            <span className="font-mono">#{issue.number}</span>
            <span aria-hidden="true">·</span>
            <GitWho name={issue.author} />
            <span>{ago === "" ? "opened" : `opened ${ago}`}</span>
          </span>
        </span>
      </a>
      {/* Who works on it: the agent's mark once it is a card, else its first assignee. */}
      <GitCell data-testid="git-issue-who" className="w-7.5">
        {cardId !== undefined ? (
          <Icon name="claude" size="sm" label="On the board" className="text-brand-claude" />
        ) : assignee !== undefined ? (
          <Avatar name={assignee} size="xs" label={`Assigned to ${assignee}`} />
        ) : null}
      </GitCell>
      <GitCell className="w-10 tabular-nums" data-testid="git-issue-comments">
        {issue.comments === undefined || issue.comments === 0 ? null : (
          <span className="flex items-center gap-1.25" aria-label={`${issue.comments} ${issue.comments === 1 ? "comment" : "comments"}`}>
            <Icon name="chatCircle" size="sm" />
            {issue.comments}
          </span>
        )}
      </GitCell>
      <GitCell className="w-24 justify-center">
        {cardId !== undefined ? (
          <button
            type="button"
            data-testid="git-issue-on-board"
            onClick={() => openCardTarget(cardId, issue.projectId)}
            className="inline-flex h-5 w-24 items-center justify-center gap-1 rounded-md bg-s3-fill px-1.75 text-ui-xs font-medium whitespace-nowrap text-s3-muted outline-none hover:text-text focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            <Icon name="board" size="sm" />
            On the board
          </button>
        ) : open ? (
          <Button type="button" size="compact" variant="outline" data-testid="git-issue-add" aria-label="Add to board" disabled={busy} onClick={onAdd} className="w-24 px-0">
            {adding ? <Spinner className="size-icon-sm" /> : <Icon name="board" size="sm" className="text-s3-muted" />}
            Make a card
          </Button>
        ) : null}
      </GitCell>
      <GitRowMenu label={`More for #${issue.number}`} data-testid="git-issue-menu">
        <PageItems url={issue.url} />
      </GitRowMenu>
    </div>
  );
}
