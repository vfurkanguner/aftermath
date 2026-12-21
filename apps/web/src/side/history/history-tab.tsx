import { type SessionAgent, type SessionHit, type SessionIndexStatus, type SessionScope, type SnippetSegment } from "@aftermath/contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import { AgentLogoMark } from "@/components/agent-logo";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { useAppSettings } from "@/data/accounts";
import {
  clearSessionIndex,
  compactAge,
  indexedCopy,
  messagesCopy,
  refreshSessionIndex,
  SESSION_SEARCH_AGENTS_COPY,
  SESSION_SEARCH_ENABLE,
  SESSION_SEARCH_LEAD,
  SESSION_SEARCH_SETTINGS_COPY,
  SESSION_SEARCH_TITLE,
  searchSessions,
  setSessionSearchEnabled,
  watchSessionIndex,
} from "@/data/session-search";
import { useWorkspace } from "@/data/store";
import type { ActiveChat } from "@/dock/dock-store";
import { openOutsideSession } from "@/shell/from-terminal";
import { openTurnTarget, openThreadTarget } from "@/spotlight/openers";

/*
 * The Agent Session History side-panel kind (card 2026-12-14, owner ref
 * `owner-refs/2026-12-14-session-search.png`): every past agent conversation, found by what was
 * said in it. Aftermath's own chats always; terminal Claude Code sessions once the owner enabled
 * session search (a one-time dialog, then Settings › Agent Session Search). Snippets are server
 * `SnippetSegment` runs set as React text, never HTML. Only this Mac: paired machines do not
 * expose this search over the link.
 */

export const HISTORY_KIND_TITLE = "Agent Session History";
export const HISTORY_SUBTITLE = "Indexed history";
export const THIS_MAC = "This Mac";
export const HISTORY_EMPTY_QUERY = "Search what was said in any past agent session.";
export const HISTORY_NO_RESULTS = "No session matches.";
export const HISTORY_OUTSIDE_OFF = "Claude Code terminal sessions and Codex sessions are not searched.";
const SEARCH_DEBOUNCE_MS = 150;

const SCOPE_LABEL: Record<SessionScope, string> = { workspace: "Workspace", project: "Project", all: "All" };
type AgentFilter = "all" | SessionAgent;
const AGENT_FILTER_LABEL: Record<AgentFilter, string> = { all: "All agents", claude: "Claude", codex: "Codex", other: "Other agents" };
const AGENT_NAME: Record<SessionAgent, string> = { claude: "Claude", codex: "Codex", other: "Agent" };
const ROLE_LABEL = { user: "User: ", assistant: "Assistant: " } as const;

function Snippet({ segments }: { readonly segments: ReadonlyArray<SnippetSegment> }) {
  return (
    <>
      {segments.map((segment, i) =>
        segment.hit ? (
          <mark key={i} className="rounded-sm bg-surface-2 px-0.5 font-medium text-text">
            {segment.text}
          </mark>
        ) : (
          <span key={i}>{segment.text}</span>
        ),
      )}
    </>
  );
}

/** Opens a hit: an Aftermath chat at its turn; an outside session's read-only preview. */
export const openSessionHit = (hit: SessionHit): void => {
  if (hit.source === "aftermath" && hit.threadId !== null) {
    if (hit.turnId !== null) openTurnTarget(hit.threadId, hit.turnId, hit.projectId, { split: false });
    else openThreadTarget(hit.threadId, hit.projectId, { split: false });
    return;
  }
  // A terminal Claude Code session or a Codex thread: its read-only preview, with Continue.
  if (hit.source !== "aftermath" && hit.sessionId !== null && hit.accountId !== null) {
    openOutsideSession(hit.projectId, {
      sessionId: hit.sessionId,
      ...(hit.source === "codex" ? { source: "codex" as const } : {}),
      accountId: hit.accountId,
      title: hit.title,
      branch: null,
      lastModified: Math.max(0, Math.floor(hit.atMs ?? 0)),
      live: false,
      elsewhere: null,
    });
  }
};

function ResultRow({ hit, projectName, now }: { readonly hit: SessionHit; readonly projectName: string | null; readonly now: number }) {
  return (
    <li>
      <button
        type="button"
        data-testid="session-hit"
        data-source={hit.source}
        data-hit-id={hit.id}
        onClick={() => openSessionHit(hit)}
        className="flex w-full flex-col gap-1 border-b border-border px-4 py-3 text-left outline-none hover:bg-surface focus-visible:bg-surface"
      >
        <span data-testid="session-hit-title" className="truncate text-ui-base font-medium text-text">
          {hit.title}
        </span>
        {hit.snippet.length > 0 ? (
          <span data-testid="session-hit-snippet" className="line-clamp-2 text-ui-sm text-text-muted">
            {hit.role !== null ? <span className="font-medium text-text">{ROLE_LABEL[hit.role]}</span> : null}
            <Snippet segments={hit.snippet} />
          </span>
        ) : null}
        <span className="flex min-w-0 items-center gap-1.5 text-ui-xs text-text-muted">
          {/* Another agent (Gemini, Antigravity…): a neutral mark, never another agent's logo. */}
          {hit.agent === "other" ? (
            <Icon name="agent" size="sm" aria-hidden="true" data-testid="session-hit-other-agent" />
          ) : (
            <AgentLogoMark agent={hit.agent} size="sm" />
          )}
          <span>{AGENT_NAME[hit.agent]}</span>
          {hit.messageCount > 0 ? <span className="tabular-nums">{messagesCopy(hit.messageCount)}</span> : null}
          {hit.atMs !== null ? <span aria-hidden="true">·</span> : null}
          {hit.atMs !== null ? <span className="tabular-nums">{compactAge(hit.atMs, now)}</span> : null}
          {hit.source === "claude-code" ? <span className="truncate">· Terminal</span> : null}
          {projectName !== null ? <span className="truncate">· {projectName}</span> : null}
        </span>
      </button>
    </li>
  );
}

/** The one-time opt-in (the owner ref's left column); either answer is remembered. */
function OptInDialog({ onDone }: { readonly onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const answer = (enabled: boolean) => {
    setBusy(true);
    void setSessionSearchEnabled(enabled).then(() => {
      setBusy(false);
      onDone();
    });
  };
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : answer(false))}>
      <DialogContent data-testid="session-search-optin">
        <DialogHeader>
          <DialogTitle>{SESSION_SEARCH_TITLE}</DialogTitle>
          <DialogDescription>{SESSION_SEARCH_LEAD}</DialogDescription>
        </DialogHeader>
        <p className="text-ui-base text-text-muted">{SESSION_SEARCH_AGENTS_COPY}</p>
        <p className="text-ui-base text-text-muted">{SESSION_SEARCH_SETTINGS_COPY}</p>
        <DialogFooter>
          <Button type="button" variant="secondary" data-testid="session-search-optin-later" disabled={busy} onClick={() => answer(false)}>
            Not now
          </Button>
          <Button type="button" data-testid="session-search-enable" disabled={busy} onClick={() => answer(true)}>
            {SESSION_SEARCH_ENABLE}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function HistoryTab({ chat }: { readonly chat: ActiveChat }) {
  const settings = useAppSettings();
  const workspace = useWorkspace();
  const [scope, setScope] = useState<SessionScope>("all");
  const [agent, setAgent] = useState<AgentFilter>("all");
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<ReadonlyArray<SessionHit> | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [optInDismissed, setOptInDismissed] = useState(false);
  const seq = useRef(0);

  const projects = useMemo(() => (workspace?.projects ?? []).map(({ project }) => project), [workspace]);
  const projectName = (id: string): string | null => projects.find((p) => p.id === id)?.name ?? null;
  const projectIds = useMemo((): ReadonlyArray<string> | null => {
    if (scope === "all") return null;
    if (scope === "project") return [chat.projectId];
    return projects.map((p) => p.id);
  }, [scope, chat.projectId, projects]);

  useEffect(() => {
    const trimmed = query.trim();
    const mine = (seq.current += 1);
    if (trimmed === "") {
      setHits(null);
      setFailed(false);
      return;
    }
    const timer = setTimeout(() => {
      void searchSessions({ query: trimmed, projectIds, ...(agent === "all" ? {} : { agents: [agent] }) }).then((r) => {
        if (mine !== seq.current) return;
        setFailed(r === null);
        setHits(r?.hits ?? []);
      });
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query, projectIds, agent, refreshTick, settings?.sessionSearch.enabled]);

  const prefs = settings?.sessionSearch;
  const showOptIn = prefs !== undefined && !prefs.asked && !optInDismissed;

  // What is indexed, followed while a refresh runs; the search runs again once it ends, so a
  // session just finished in the terminal shows up without editing the query.
  const [status, setStatus] = useState<SessionIndexStatus | null>(null);
  const [watchTick, setWatchTick] = useState(0);
  const outsideOn = prefs?.enabled === true;
  useEffect(() => {
    if (!outsideOn) {
      setStatus(null);
      return;
    }
    return watchSessionIndex(setStatus, () => setRefreshTick((n) => n + 1));
  }, [outsideOn, watchTick]);
  const refresh = () => {
    void refreshSessionIndex().then((s) => {
      if (s !== null) setStatus(s);
      setWatchTick((n) => n + 1);
    });
  };
  const clear = () => {
    void clearSessionIndex().then((s) => {
      if (s !== null) setStatus(s);
      setRefreshTick((n) => n + 1);
    });
  };
  const now = Date.now();

  return (
    <div data-testid="side-history" className="flex h-full min-h-0 flex-col">
      {showOptIn ? <OptInDialog onDone={() => setOptInDismissed(true)} /> : null}
      <header className="flex shrink-0 items-start gap-2 px-4 pt-3 pb-2">
        <div className="flex min-w-0 flex-1 flex-col">
          <h2 className="truncate text-ui-base font-semibold text-text">{HISTORY_KIND_TITLE}</h2>
          <p className="truncate text-ui-sm text-text-muted">{HISTORY_SUBTITLE}</p>
        </div>
        {/* Only this Mac: paired machines do not expose session search over the link. */}
        <span data-testid="session-history-machine" className="flex shrink-0 items-center gap-1 text-ui-sm text-text" title="Paired machines do not offer session search">
          <Icon name="server" size="sm" aria-hidden="true" />
          {THIS_MAC}
        </span>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="ghost" size="icon-sm" data-testid="session-history-filter" aria-label={`Agents: ${AGENT_FILTER_LABEL[agent]}`}>
              <Icon name="agent" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44">
            <DropdownMenuLabel className="text-ui-xs font-normal text-text-muted">Agents</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={agent} onValueChange={(v) => setAgent(v as AgentFilter)}>
              {(Object.keys(AGENT_FILTER_LABEL) as AgentFilter[]).map((id) => (
                <DropdownMenuRadioItem key={id} value={id} data-testid="session-history-agent" className="text-ui-sm">
                  {AGENT_FILTER_LABEL[id]}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <Button type="button" variant="ghost" size="icon-sm" data-testid="session-history-refresh" aria-label="Refresh the index" onClick={refresh}>
          <Icon name="refresh" aria-hidden="true" />
        </Button>
      </header>
      <div className="flex shrink-0 flex-col gap-2 px-4 pb-3">
        <SegmentedControl data-testid="session-history-scope" aria-label="Scope" value={scope} onValueChange={(v) => setScope(v as SessionScope)}>
          {(Object.keys(SCOPE_LABEL) as SessionScope[]).map((id) => (
            <SegmentedControlItem key={id} value={id} data-testid={`session-history-scope-${id}`}>
              {SCOPE_LABEL[id]}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        <InputGroup className="h-8 rounded-md shadow-none">
          <InputGroupAddon className="pl-2">
            <Icon name="search" size="sm" aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            data-testid="session-history-query"
            type="search"
            aria-label="Search sessions"
            placeholder="Search sessions"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="h-8 px-1 text-ui-sm [&::-webkit-search-cancel-button]:hidden"
          />
          {query !== "" ? (
            <InputGroupAddon align="inline-end" className="pr-1">
              <InputGroupButton size="icon-xs" data-testid="session-history-clear" aria-label="Clear the search" onClick={() => setQuery("")}>
                <Icon name="close" size="sm" aria-hidden="true" />
              </InputGroupButton>
            </InputGroupAddon>
          ) : null}
        </InputGroup>
        {prefs !== undefined && !prefs.enabled ? (
          <p data-testid="session-history-outside-off" className="flex items-center gap-2 text-ui-sm text-text-muted">
            <span className="min-w-0 flex-1">{HISTORY_OUTSIDE_OFF}</span>
            <Button type="button" variant="link" size="sm" className="h-auto p-0" onClick={() => void setSessionSearchEnabled(true)}>
              Enable
            </Button>
          </p>
        ) : null}
        {outsideOn && status !== null ? (
          <p data-testid="session-history-status" className="flex items-center gap-2 text-ui-sm text-text-muted">
            <span className="min-w-0 flex-1 truncate tabular-nums" aria-live="polite">
              {indexedCopy(status)}
            </span>
            <Button
              type="button"
              variant="link"
              size="sm"
              className="h-auto p-0"
              data-testid="session-history-clear-index"
              disabled={status.claudeCodeSessions + status.codexSessions === 0}
              onClick={clear}
            >
              Clear
            </Button>
          </p>
        ) : null}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto border-t border-border">
        {hits === null ? (
          <EmptyState data-testid="session-history-empty" icon="history" title={HISTORY_KIND_TITLE} description={HISTORY_EMPTY_QUERY} />
        ) : failed ? (
          <p data-testid="session-history-error" className="px-4 py-3 text-ui-sm text-status-danger">
            Could not search. Try again.
          </p>
        ) : hits.length === 0 ? (
          <p data-testid="session-history-none" className="px-4 py-3 text-ui-sm text-text-muted">
            {HISTORY_NO_RESULTS}
          </p>
        ) : (
          <ul data-testid="session-history-results">
            {hits.map((hit) => (
              <ResultRow key={hit.id} hit={hit} projectName={scope === "project" ? null : projectName(hit.projectId)} now={now} />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
