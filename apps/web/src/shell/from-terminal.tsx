import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronRightIcon, SquareTerminalIcon } from "lucide-react";
import { elsewhereCopy, type OutsideSession, type OutsideSessionPreview, type ThreadEvent } from "@aftermath/contracts";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useAccounts } from "@/data/accounts";
import { call } from "@/data/connection";
import { openThread } from "@/dock/dock-store";
import { cn } from "@/lib/utils";

/*
 * Agent import (spec 2026-12-06-agent-import-design.md §7): a project's Claude Code sessions
 * started outside Aftermath. Collapsed by default; expanding it lists them (again on every expand,
 * and every 30 s while open). A row opens a read-only preview with one button, Continue in
 * Aftermath: the server continues an idle session in place and forks a live one.
 */

const REFRESH_MS = 30_000;
const MINUTE_MS = 60_000;

const tagOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "_tag" in error ? String((error as { _tag: unknown })._tag) : "Error";

/** An `OutsideSessionRefused`'s fields, when `error` is one. */
const refusalOf = (error: unknown): { readonly reason: "elsewhere" | "taken"; readonly where: string | null; readonly threadId: string | null } | null =>
  tagOf(error) === "OutsideSessionRefused" ? (error as { reason: "elsewhere" | "taken"; where: string | null; threadId: string | null }) : null;

export const TAKEN_COPY = "Another chat already continues this session.";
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

export function FromTerminal({ projectId }: { readonly projectId: string }) {
  const [open, setOpen] = useState(false);
  const [sessions, setSessions] = useState<ReadonlyArray<OutsideSession> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<OutsideSession | null>(null);
  const accounts = useAccounts();
  const showAccount = (accounts?.filter((a) => a.kind === "claude").length ?? 0) > 1;
  const accountName = (id: string) => accounts?.find((a) => a.id === id)?.name ?? id;

  const load = useCallback(async () => {
    const r = await call((c) => c.ListOutsideSessions({ projectId }));
    if (r.ok) {
      setSessions(r.value);
      setError(null);
    } else {
      setError(tagOf(r.error) === "OutsideSessionsUnavailable" ? "Claude Code's sessions could not be read." : "Could not list terminal sessions.");
    }
  }, [projectId]);

  useEffect(() => {
    if (!open) return;
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [open, load]);

  const now = Date.now();
  return (
    <div data-testid="from-terminal" data-project-id={projectId} className="mt-0.5">
      <button
        type="button"
        data-testid="from-terminal-toggle"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex h-7 w-full items-center gap-1.5 rounded-[7px] pl-2 text-left text-[12px] text-text-muted hover:bg-surface hover:text-text"
      >
        <ChevronRightIcon aria-hidden="true" className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")} />
        <SquareTerminalIcon aria-hidden="true" className="size-3.5 shrink-0" />
        <span>From terminal</span>
        {open && sessions !== null && sessions.length > 0 ? <span className="text-[11px]">{sessions.length}</span> : null}
      </button>
      {open ? (
        <div data-testid="from-terminal-list" className="flex flex-col">
          {error !== null ? (
            <p data-testid="from-terminal-error" className="px-6 py-1 text-[12px] text-danger">
              {error}
            </p>
          ) : sessions === null ? (
            <p className="px-6 py-1 text-[12px] text-text-muted">Loading…</p>
          ) : sessions.length === 0 ? (
            <p data-testid="from-terminal-empty" className="px-6 py-1 text-[12px] text-text-muted">
              No Claude Code sessions from the terminal.
            </p>
          ) : (
            sessions.map((s) => (
              <button
                key={`${s.accountId}:${s.sessionId}`}
                type="button"
                data-testid="from-terminal-row"
                data-session-id={s.sessionId}
                // A session from another worktree is listed but cannot be continued here: its chat
                // would run in the wrong folder (spec §1).
                disabled={s.elsewhere !== null}
                aria-disabled={s.elsewhere !== null}
                onClick={() => setPicked(s)}
                title={s.elsewhere === null ? s.title : elsewhereCopy(s.elsewhere)}
                className={cn(
                  "flex min-h-8 w-full flex-col justify-center rounded-[7px] py-1 pr-2 pl-6 text-left",
                  s.elsewhere === null ? "hover:bg-surface" : "cursor-not-allowed opacity-60",
                )}
              >
                <span className="flex w-full items-center gap-1.5">
                  {s.live ? (
                    <span data-testid="from-terminal-live" title="Active in the terminal" className="size-1.5 shrink-0 rounded-full bg-ok" />
                  ) : null}
                  <span className="truncate text-[13px] text-text">{s.title}</span>
                </span>
                <span className="truncate text-[11px] text-text-muted">
                  {[s.branch, agoLabel(s.lastModified, now), showAccount ? accountName(s.accountId) : null].filter(Boolean).join(" · ")}
                </span>
                {s.elsewhere !== null ? (
                  <span data-testid="from-terminal-elsewhere" className="text-[11px] whitespace-normal text-text-muted">
                    {elsewhereCopy(s.elsewhere)}
                  </span>
                ) : null}
              </button>
            ))
          )}
        </div>
      ) : null}
      {picked !== null ? (
        <PreviewDialog
          projectId={projectId}
          session={picked}
          onClose={() => setPicked(null)}
          onImported={() => {
            setPicked(null);
            void load();
          }}
        />
      ) : null}
    </div>
  );
}

/** One readable line per event worth showing; the rest (turn markers) render nothing. */
function PreviewEvent({ event, text }: { readonly event: ThreadEvent; readonly text: string | null }) {
  const body = event.body;
  switch (body.type) {
    case "user-message":
      return (
        <div data-testid="preview-user" className="self-end rounded-lg bg-surface px-3 py-2 text-[13px] whitespace-pre-wrap">
          {body.text}
        </div>
      );
    case "text-delta":
      return text === null ? null : (
        <div data-testid="preview-text" className={cn("text-[13px] whitespace-pre-wrap", body.parentToolCallId !== undefined && "pl-4 text-text-muted")}>
          {text}
        </div>
      );
    case "tool-call":
      return (
        <div data-testid="preview-tool" className={cn("font-mono text-[12px] text-text-muted", body.parentToolCallId !== undefined && "pl-4")}>
          {body.name}
        </div>
      );
    case "notice":
      return (
        <div data-testid="preview-notice" className="text-[12px] text-text-muted italic">
          {body.text}
        </div>
      );
    default:
      return null;
  }
}

function PreviewDialog({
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
    void call((c) => c.PreviewOutsideSession({ projectId, accountId: session.accountId, sessionId: session.sessionId })).then((r) => {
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
  }, [projectId, session.accountId, session.sessionId]);

  const continueIt = async () => {
    setBusy(true);
    setImportError(null);
    const r = await call((c) => c.ImportOutsideSession({ projectId, accountId: session.accountId, sessionId: session.sessionId }));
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
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent data-testid="from-terminal-preview" className="flex max-h-[80vh] max-w-2xl flex-col">
        <DialogHeader>
          <DialogTitle className="truncate">{session.title}</DialogTitle>
          <DialogDescription data-testid="from-terminal-preview-note">
            {live
              ? "Still active in the terminal: Aftermath will continue a copy of it."
              : "Continues this session in Aftermath, as /resume would."}
            {preview !== null && preview.masked > 0
              ? ` ${preview.masked} ${preview.masked === 1 ? "secret" : "secrets"} masked.`
              : ""}
          </DialogDescription>
        </DialogHeader>
        <div data-testid="from-terminal-preview-body" className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto py-2">
          {loadError !== null ? (
            <p data-testid="from-terminal-preview-error" className="text-[13px] text-danger">
              {loadError}
            </p>
          ) : preview === null ? (
            <p className="text-[13px] text-text-muted">Loading…</p>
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
                <p data-testid="from-terminal-preview-truncated" className="text-[12px] text-text-muted">
                  {PREVIEW_TRUNCATED_COPY}
                </p>
              ) : null}
            </>
          )}
        </div>
        {importError !== null ? (
          <p data-testid="from-terminal-import-error" role="alert" className="text-[13px] text-danger">
            {importError}
          </p>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" data-testid="from-terminal-preview-cancel" onClick={onClose}>
            Close
          </Button>
          <Button type="button" data-testid="from-terminal-continue" disabled={busy || preview === null || loadError !== null} onClick={() => void continueIt()}>
            Continue in Aftermath
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
