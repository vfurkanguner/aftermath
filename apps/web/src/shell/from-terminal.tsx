import { useEffect, useMemo, useRef, useState } from "react";
import { CODEX_LIVE_COPY, elsewhereCopy, isGeneralProject, type OutsideSession, type OutsideSessionPreview, type ThreadEvent } from "@aftermath/contracts";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { ListItem } from "@/components/ui/list-item";
import { CollapsibleSection } from "@/components/ui/section";
import { StatusBadge, StatusDot } from "@/components/ui/status";
import { useAccounts } from "@/data/accounts";
import { call } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { openFromTerminal, openThread } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { reloadOutsideSessions, useOutsideLists, useOutsidePanelOpen } from "./global-lists";

/*
 * Agent import (spec 2026-12-06-agent-import-design.md §7): Claude Code sessions started outside
 * Aftermath. UI 1: one From terminal entry in the sidebar (under Usage) opens this dock panel,
 * every project's sessions in a collapsible section each, newest first (listed again every 30 s).
 * Selecting one shows its read-only preview beside the list, with one button, Continue in
 * Aftermath: the server continues an idle session in place and forks a live one.
 */

const MINUTE_MS = 60_000;

const tagOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "_tag" in error ? String((error as { _tag: unknown })._tag) : "Error";

/** An `OutsideSessionRefused`'s fields, when `error` is one. */
type Refusal = { readonly reason: "elsewhere" | "taken" | "live"; readonly where: string | null; readonly threadId: string | null };
const refusalOf = (error: unknown): Refusal | null => (tagOf(error) === "OutsideSessionRefused" ? (error as Refusal) : null);

export const TAKEN_COPY = "Another thread already continues this session.";
export const IMPORT_FAILED_COPY = "Could not continue this session. Try again.";
/** The preview's note when it shows only the first messages (an import keeps the newest ones). */
export const PREVIEW_TRUNCATED_COPY = "Only the beginning is shown here; the session is imported (older messages may be left out).";

/** "just now", "5 min ago", "3 h ago", "2 d ago". */
export const agoLabel = (lastModified: number, now: number): string => {
  const minutes = Math.floor(Math.max(0, now - lastModified) / MINUTE_MS);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
};

const sessionKey = (projectId: string, s: OutsideSession): string => `${projectId}:${s.accountId}:${s.sessionId}`;

interface Picked {
  readonly projectId: string;
  readonly session: OutsideSession;
  /** Opened from a search result: it may be older than the list's newest sessions, so never "gone". */
  readonly fromSearch?: boolean;
}

/*
 * Agent session search: a result opens this panel with its session picked (its read-only preview
 * and Continue in Aftermath). Held until the panel takes it, so a panel mounting now sees it too.
 */
let pendingPick: Picked | null = null;
const pickListeners = new Set<() => void>();

/** Opens the From terminal panel with `session` of `projectId` previewed. */
export const openOutsideSession = (projectId: string, session: OutsideSession): void => {
  pendingPick = { projectId, session, fromSearch: true };
  for (const l of pickListeners) l();
  openFromTerminal();
};

const takePick = (): Picked | null => {
  const next = pendingPick;
  pendingPick = null;
  return next;
};

/** The session's source, as the preview and import calls take it (absent: Claude Code). */
const sourceOf = (session: OutsideSession): { readonly source?: "codex" } => (session.source === "codex" ? { source: "codex" } : {});

/** The From terminal dock panel: the list on the left, the picked session's preview beside it. */
export function FromTerminalPanel() {
  const workspace = useWorkspace();
  const projects = useMemo(
    () =>
      (workspace?.projects ?? [])
        .filter(({ project }) => !isGeneralProject(project))
        .map(({ project }) => ({ id: project.id, name: project.name })),
    [workspace],
  );
  const projectIds = useMemo(() => projects.map((p) => p.id), [projects]);
  const lists = useOutsideLists(projectIds, true);
  useOutsidePanelOpen();
  // Opening the panel reads every project's sessions again: the sidebar's count may hold the lists
  // since before a session was written, and the next 30 s read would leave the panel stale.
  // Keyed by the ids' text: the workspace (so `projectIds`) is a new object on every update, and a
  // reload per update would rescan the terminal sessions over and over while the panel is open.
  const projectKey = projectIds.join("\n");
  useEffect(() => {
    if (projectKey === "") return;
    for (const id of projectKey.split("\n")) reloadOutsideSessions(id);
  }, [projectKey]);
  const [picked, setPicked] = useState<Picked | null>(takePick);
  useEffect(() => {
    const listener = () => {
      const next = takePick();
      if (next !== null) setPicked(next);
    };
    pickListeners.add(listener);
    return () => {
      pickListeners.delete(listener);
    };
  }, []);
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const accounts = useAccounts();
  const showAccount = (accounts?.filter((a) => a.kind === "claude").length ?? 0) > 1;
  const accountName = (id: string) => accounts?.find((a) => a.id === id)?.name ?? id;

  // Each project's sessions newest first; the project with the newest session first.
  const groups = projects
    .flatMap((project) => {
      const list = lists.get(project.id);
      if (list === undefined || (list.error === null && (list.items?.length ?? 0) === 0)) return [];
      const sessions = [...(list.items ?? [])].sort((a, b) => b.lastModified - a.lastModified);
      return [{ project, error: list.error, sessions, newest: sessions[0]?.lastModified ?? 0 }];
    })
    .sort((a, b) => b.newest - a.newest);
  const loading = projects.some((p) => lists.get(p.id) === undefined || (lists.get(p.id)?.items == null && lists.get(p.id)?.error == null));
  // A picked session that left the lists (imported elsewhere, its file deleted) closes its preview:
  // Continue would only fail on a session that is gone. A loading or failed read keeps it.
  const pickedKey = picked === null ? null : sessionKey(picked.projectId, picked.session);
  const pickedList = picked === null ? undefined : lists.get(picked.projectId);
  const pickedGone =
    picked !== null &&
    picked.fromSearch !== true &&
    (!projectIds.includes(picked.projectId) ||
      (pickedList?.error === null && pickedList.items !== null && !pickedList.items.some((s) => sessionKey(picked.projectId, s) === pickedKey)));
  useEffect(() => {
    if (pickedGone) setPicked(null);
  }, [pickedGone]);
  const now = Date.now();

  return (
    <div data-testid="from-terminal-panel" className="flex h-full min-h-0 bg-bg">
      <div data-testid="from-terminal-list" className="flex w-96 min-w-0 shrink-0 flex-col gap-6 overflow-y-auto border-r border-border px-4 py-6">
        <header className="flex flex-col gap-1">
          <h2 className="truncate text-ui-lg font-semibold text-text">From terminal</h2>
          <p className="text-ui-sm text-text-muted">Claude Code sessions started outside Aftermath.</p>
        </header>
        {groups.length === 0 ? (
          loading ? (
            <p className="text-ui-sm text-text-muted">Loading…</p>
          ) : (
            <EmptyState
              data-testid="from-terminal-empty"
              icon="terminal"
              title="No sessions from the terminal"
              description="Claude Code sessions you start in a project's folder show up here, ready to continue in Aftermath."
            />
          )
        ) : (
          groups.map(({ project, error, sessions }) => (
            <CollapsibleSection
              key={project.id}
              data-testid="from-terminal-group"
              data-project-id={project.id}
              title={project.name}
              open={!closed.has(project.id)}
              onOpenChange={(open) =>
                setClosed((prev) => {
                  const next = new Set(prev);
                  if (open) next.delete(project.id);
                  else next.add(project.id);
                  return next;
                })
              }
            >
              {error !== null ? (
                <p data-testid="from-terminal-error" className="px-3 py-2 text-ui-sm text-status-danger">
                  {error}
                </p>
              ) : null}
              {sessions.map((s) => {
                const key = sessionKey(project.id, s);
                return (
                  <ListItem
                    key={key}
                    asChild
                    selected={key === pickedKey}
                    data-testid="from-terminal-row"
                    data-session-id={s.sessionId}
                    data-project-id={project.id}
                    className="disabled:cursor-not-allowed disabled:opacity-60"
                    title={
                      <span className="flex min-w-0 items-center gap-2">
                        {s.live ? <StatusDot data-testid="from-terminal-live" tone="success" label="Active in the terminal" /> : null}
                        <span className="truncate">{s.title}</span>
                      </span>
                    }
                    meta={
                      s.elsewhere !== null ? (
                        <span data-testid="from-terminal-elsewhere">{elsewhereCopy(s.elsewhere)}</span>
                      ) : (
                        [s.branch, agoLabel(s.lastModified, now)].filter(Boolean).join(" · ")
                      )
                    }
                    trailing={showAccount ? <StatusBadge data-testid="from-terminal-account">{accountName(s.accountId)}</StatusBadge> : undefined}
                  >
                    {/* A session from another worktree is listed but cannot be continued here: its
                        chat would run in the wrong folder (spec §1). */}
                    <button
                      type="button"
                      disabled={s.elsewhere !== null}
                      aria-disabled={s.elsewhere !== null}
                      title={s.elsewhere === null ? s.title : elsewhereCopy(s.elsewhere)}
                      onClick={() => setPicked({ projectId: project.id, session: s })}
                    />
                  </ListItem>
                );
              })}
            </CollapsibleSection>
          ))
        )}
      </div>
      {picked === null ? (
        <div className="flex min-w-0 flex-1 items-center justify-center">
          <EmptyState
            data-testid="from-terminal-pick"
            icon="terminal"
            title="Pick a session"
            description="Its messages show here before you continue it in Aftermath."
          />
        </div>
      ) : (
        <PreviewPane
          key={pickedKey}
          projectId={picked.projectId}
          session={picked.session}
          onClose={() => setPicked(null)}
          onImported={() => {
            setPicked(null);
            reloadOutsideSessions(picked.projectId);
          }}
        />
      )}
    </div>
  );
}

/** One readable line per event worth showing; the rest (turn markers) render nothing. */
function PreviewEvent({ event, text }: { readonly event: ThreadEvent; readonly text: string | null }) {
  const body = event.body;
  switch (body.type) {
    case "user-message":
      return (
        <div data-testid="preview-user" className="self-end rounded-lg bg-surface px-3 py-2 text-ui-base whitespace-pre-wrap">
          {body.text}
        </div>
      );
    case "text-delta":
      return text === null ? null : (
        <div data-testid="preview-text" className={cn("text-ui-base whitespace-pre-wrap", body.parentToolCallId !== undefined && "pl-4 text-text-muted")}>
          {text}
        </div>
      );
    case "tool-call":
      return (
        <div data-testid="preview-tool" className={cn("font-mono text-ui-sm text-text-muted", body.parentToolCallId !== undefined && "pl-4")}>
          {body.name}
        </div>
      );
    case "notice":
      return (
        <div data-testid="preview-notice" className="text-ui-sm text-text-muted italic">
          {body.text}
        </div>
      );
    default:
      return null;
  }
}

function PreviewPane({
  projectId,
  session,
  onClose,
  onImported,
}: {
  readonly projectId: string;
  readonly session: OutsideSession;
  readonly onClose: () => void;
  readonly onImported: () => void;
}) {
  const [preview, setPreview] = useState<OutsideSessionPreview | null>(null);
  // Two kinds of error: the preview could not be read (nothing to continue), or an import failed
  // (the preview stays and Continue can be pressed again).
  const [loadError, setLoadError] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);

  /** A chat of this project already holds it: open that chat instead (never a second writer). */
  const openExisting = (threadId: string) => {
    onImported();
    openThread(threadId, projectId);
  };

  useEffect(() => {
    alive.current = true;
    void call((c) => c.PreviewOutsideSession({ projectId, accountId: session.accountId, sessionId: session.sessionId, ...sourceOf(session) })).then((r) => {
      if (!alive.current) return;
      if (r.ok) {
        setPreview(r.value);
        return;
      }
      const refused = refusalOf(r.error);
      if (refused?.reason === "taken" && refused.threadId !== null) return openExisting(refused.threadId);
      setLoadError(
        refused?.reason === "taken"
          ? TAKEN_COPY
          : refused?.reason === "elsewhere" && refused.where !== null
            ? elsewhereCopy(refused.where)
            : tagOf(r.error) === "NotFound"
              ? "This session is gone."
              : "Could not read this session.",
      );
    });
    return () => {
      alive.current = false;
    };
    // `openExisting` reads only props that are in the list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, session.accountId, session.sessionId, session.source]);

  const continueIt = async () => {
    setBusy(true);
    setImportError(null);
    const r = await call((c) => c.ImportOutsideSession({ projectId, accountId: session.accountId, sessionId: session.sessionId, ...sourceOf(session) }));
    if (!alive.current) return;
    setBusy(false);
    if (r.ok) return openExisting(r.value.threadId);
    const refused = refusalOf(r.error);
    if (refused?.reason === "taken" && refused.threadId !== null) return openExisting(refused.threadId);
    setImportError(
      refused?.reason === "taken"
        ? TAKEN_COPY
        : refused?.reason === "elsewhere" && refused.where !== null
          ? elsewhereCopy(refused.where)
          : refused?.reason === "live"
            ? CODEX_LIVE_COPY
            : IMPORT_FAILED_COPY,
    );
  };

  // Text parts arrive as deltas: join each part's text once, at its first event.
  const texts = new Map<string, string>();
  for (const e of preview?.events ?? []) {
    if (e.body.type === "text-delta") texts.set(e.body.partId, (texts.get(e.body.partId) ?? "") + e.body.text);
  }
  const shown = new Set<string>();
  const live = preview?.live ?? session.live;

  return (
    <section data-testid="from-terminal-preview" aria-label={session.title} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex flex-col gap-1 border-b border-border px-6 py-4">
        <h2 className="truncate text-ui-lg font-semibold text-text">{session.title}</h2>
        <p data-testid="from-terminal-preview-note" className="text-ui-sm text-text-muted">
          {session.source === "codex"
            ? live
              ? CODEX_LIVE_COPY
              : "A Codex session: continues it in a Codex thread in Aftermath."
            : live
              ? "Still active in the terminal: Aftermath will continue a copy of it."
              : "Continues this session in Aftermath, as /resume would."}
          {preview !== null && preview.masked > 0 ? ` ${preview.masked} ${preview.masked === 1 ? "secret" : "secrets"} masked.` : ""}
        </p>
      </header>
      <div data-testid="from-terminal-preview-body" className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-6 py-4">
        {loadError !== null ? (
          <p data-testid="from-terminal-preview-error" className="text-ui-base text-status-danger">
            {loadError}
          </p>
        ) : preview === null ? (
          <p className="text-ui-base text-text-muted">Loading…</p>
        ) : (
          <>
            {preview.events.map((e) => {
              let text: string | null = null;
              if (e.body.type === "text-delta") {
                if (shown.has(e.body.partId)) return null;
                shown.add(e.body.partId);
                text = texts.get(e.body.partId) ?? null;
              }
              return <PreviewEvent key={e.seq} event={e} text={text} />;
            })}
            {preview.truncated ? (
              <p data-testid="from-terminal-preview-truncated" className="text-ui-sm text-text-muted">
                {PREVIEW_TRUNCATED_COPY}
              </p>
            ) : null}
          </>
        )}
      </div>
      <footer className="flex items-center gap-2 border-t border-border px-6 py-3">
        {importError !== null ? (
          <p data-testid="from-terminal-import-error" role="alert" className="min-w-0 flex-1 text-ui-base text-status-danger">
            {importError}
          </p>
        ) : (
          <span className="flex-1" />
        )}
        <Button type="button" variant="outline" data-testid="from-terminal-preview-cancel" onClick={onClose}>
          Close
        </Button>
        <Button type="button" data-testid="from-terminal-continue" disabled={busy || preview === null || loadError !== null} onClick={() => void continueIt()}>
          Continue in Aftermath
        </Button>
      </footer>
    </section>
  );
}
