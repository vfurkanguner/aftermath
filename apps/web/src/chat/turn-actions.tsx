import { useBotOf } from "@/bots/bots-store";
import { isGeneralProject, lineCommentsOf, pagePicksOf, pullFixWord } from "@aftermath/contracts";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { call } from "@/data/connection";
import { editMessage, forkThread, undoTurn, useThreadMeta, useWorkspaceSelector } from "@/data/store";
import type { ThreadView, TurnView } from "@/data/thread-view";
import { useThreadSelector } from "@/data/use-thread";
import { openThread, openThreadReview } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { isRemoteWindow } from "@/remote/remote-config";
import { OpenPulls } from "@/repos/open-pulls";
import { isOver } from "@/repos/pulls-words";
import { useThreadPulls } from "@/repos/thread-pulls";
import { changedRepos, UndoTurnDialog } from "@/repos/undo-turn";
import { useThreadRepos } from "@/repos/repos-store";
import { openInBrowser } from "@/side/browser/browser-store";
import { distinctPorts, portUrl } from "@/shell/status-ports-words";
import { useThreadPlace } from "./thread-place";
import { announceMessageSent } from "./sent-signal";
import { NextSteps, useNextSteps } from "./next-steps";
import { checksOf, checksText } from "./steps";
import { CopyAction } from "./turn-chrome";
import { startEdit } from "./turn-editing";

/*
 * What the owner can do with a finished turn: try it, review or undo its changes, send its message
 * again, fork from it. Each piece reads the thread by itself, so a turn's own row never re-renders
 * because another turn ended.
 */

const isLast = (view: ThreadView, turnId: string): boolean => view.turns.at(-1)?.turnId === turnId;

/** Whether the thread can be rewritten now: idle, and no card's record. */
const useRewritable = (threadId: string): boolean => {
  const idle = useThreadSelector(threadId, (view) => view.turns.at(-1)?.state !== "running");
  const free = useWorkspaceSelector((w) => {
    const thread = w?.projects.flatMap((p) => p.threads).find((t) => t.id === threadId);
    return thread !== undefined && thread.card === undefined && (thread.move === undefined || thread.move.state === "moved") && (thread.worktree?.cardId ?? null) === null;
  });
  return idle && free;
};

/** The project, when the thread works in its root on this Mac (a worktree's servers are not told apart). */
const useRootProject = (threadId: string): string | null =>
  useWorkspaceSelector((w) => {
    const entry = w?.projects.find((p) => p.threads.some((t) => t.id === threadId));
    const thread = entry?.threads.find((t) => t.id === threadId);
    return entry === undefined || thread === undefined || thread.worktree !== undefined || isGeneralProject(entry.project) ? null : entry.project.id;
  });

interface TryProps {
  threadId: string;
  variant: "primary" | "chip";
}

/** "Try it" for a thread that works on another machine: its own dev server there (`localhost` in its Browser tab is that machine). */
function TryItThere({ threadId, variant }: TryProps) {
  const projectId = useWorkspaceSelector((w) => w?.projects.find((p) => p.threads.some((t) => t.id === threadId))?.project.id ?? null);
  const up = useThreadPlace(threadId)?.state === "up";
  const [port, setPort] = useState<number | null>(null);
  const able = projectId !== null && window.aftermathShell?.browser !== undefined;
  useEffect(() => {
    if (!able || !up) return setPort(null);
    let live = true;
    const ask = (): void => {
      if (document.visibilityState === "hidden") return;
      void call((c) => c.ListPorts({ threadId })).then((r) => {
        if (live && r.ok) setPort(distinctPorts(r.value.ports)[0]?.port ?? null);
      });
    };
    ask();
    window.addEventListener("focus", ask);
    return () => {
      live = false;
      window.removeEventListener("focus", ask);
    };
  }, [able, up, threadId]);
  if (projectId === null || port === null) return null;
  return (
    <Button data-testid="turn-try" variant={variant} size="sm" onClick={() => openInBrowser(threadId, projectId, portUrl(port))}>
      <Icon name="play" weight="fill" aria-hidden />
      Try it
    </Button>
  );
}

/** "Try it": the project's own running dev server, in the browser beside the thread. */
function TryIt({ threadId, variant }: TryProps) {
  const projectId = useRootProject(threadId);
  const [port, setPort] = useState<number | null>(null);
  const able = projectId !== null && !isRemoteWindow() && window.aftermathShell?.browser !== undefined;
  useEffect(() => {
    if (!able) return;
    let live = true;
    const ask = (): void => {
      if (document.visibilityState === "hidden") return;
      void call((c) => c.ListPorts({})).then((r) => {
        if (!live || !r.ok) return;
        setPort(distinctPorts(r.value.ports).find((p) => p.workspace?.projectId === projectId && p.workspace.worktreeId === null)?.port ?? null);
      });
    };
    ask();
    window.addEventListener("focus", ask);
    return () => {
      live = false;
      window.removeEventListener("focus", ask);
    };
  }, [able, projectId]);
  if (!able || port === null) return null;
  return (
    <Button data-testid="turn-try" variant={variant} size="sm" title={portUrl(port)} onClick={() => openInBrowser(threadId, projectId, portUrl(port))}>
      <Icon name="play" weight="fill" aria-hidden />
      Try it
    </Button>
  );
}

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;
/** "2 files changed, +12 -3", for the button that opens them. */
const changedText = (changes: NonNullable<TurnView["changes"]>): string => {
  const total = (key: "additions" | "deletions"): number => changes.files.reduce((sum, f) => sum + (f[key] ?? 0), 0);
  return `${plural(changes.files.length + (changes.more ?? 0), "file")} changed, +${total("additions")} -${total("deletions")}`;
};

/**
 * One row where all of it fits, else one under the other, never two and one. Set on the element
 * itself, before it is drawn; what does not fit wraps, so a button that comes or goes is seen too.
 */
const stackWhenTight = (row: HTMLDivElement | null): (() => void) | undefined => {
  if (row === null) return undefined;
  const fit = (): void => {
    const items = [...row.children].flatMap((group) => [...group.children]);
    const gap = Number.parseFloat(getComputedStyle(row).columnGap) || 0;
    const needed = items.reduce((sum, item) => sum + item.getBoundingClientRect().width, gap * (items.length - 1));
    row.toggleAttribute("data-stacked", needed > row.getBoundingClientRect().width + 0.5);
  };
  const observer = new ResizeObserver(fit);
  observer.observe(row);
  fit();
  return () => observer.disconnect();
};

/** Under a finished turn, in one row: the ways on, what can be done with its changes, how the checks went. */
export function TurnFoot({ threadId, turn }: { threadId: string; turn: TurnView }) {
  const steps = useNextSteps(threadId, turn);
  if (steps.length === 0 && turn.changes === undefined && checksOf(turn.parts) === null) return null;
  return (
    <div ref={stackWhenTight} data-testid="turn-foot" className="group/foot flex min-h-8 flex-wrap items-center gap-2 data-stacked:flex-col data-stacked:flex-nowrap data-stacked:items-start">
      <NextSteps threadId={threadId} steps={steps} />
      <TurnActions threadId={threadId} turn={turn} led={steps.length > 0} />
    </div>
  );
}

/** What can be done with a turn that changed files (or ran the checks). `led`: a way on comes first, as the row's one bright button. */
function TurnActions({ threadId, turn, led }: { threadId: string; turn: TurnView; led: boolean }) {
  const last = useThreadSelector(threadId, useCallback((view: ThreadView) => isLast(view, turn.turnId), [turn.turnId]));
  const busy = useThreadSelector(threadId, (view) => view.turns.at(-1)?.state === "running");
  const [undoing, setUndoing] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const several = useThreadRepos(threadId);
  const repos = changedRepos(turn.changes?.files ?? [], several);
  const pulls = useThreadPulls(threadId);
  // What a thread changed in several repositories goes out as pull requests of one set; once that is through, the next.
  const mergedAt = Math.max(0, ...(pulls?.pulls.map((p) => p.mergedAt ?? 0) ?? []));
  // While one is open: a repository it leaves out.
  const left = isOver(pulls) ? repos : repos.filter((r) => pulls?.pulls.every((p) => p.repoId !== r.id) === true);
  const openable = several.length > 1 && left.length > 0 && (turn.endedAt ?? 0) > mergedAt;
  const elsewhere = useThreadMeta(threadId)?.move !== undefined;
  const { changes } = turn;
  const checks = checksOf(turn.parts);
  if (changes === undefined && checks === null) return null;
  const undone = turn.undone !== undefined;
  const undo = (only?: ReadonlyArray<string>): void => {
    setChoosing(false);
    setUndoing(true);
    void undoTurn(threadId, turn.turnId, only).finally(() => setUndoing(false));
  };
  const tryIt = led ? "chip" : "primary";
  return (
    <div data-testid="turn-actions" className="contents text-ui-base text-text-muted">
      {changes === undefined ? null : undone ? (
        <span data-testid="turn-undone" className="inline-flex items-center gap-1.5">
          <Icon name="undo" size="sm" aria-hidden />
          {`Undone. ${turn.undone === 1 ? "1 file is" : `${turn.undone} files are`} back as before.`}
        </span>
      ) : (
        <>
          {!last ? null : elsewhere ? <TryItThere threadId={threadId} variant={tryIt} /> : <TryIt threadId={threadId} variant={tryIt} />}
          {last && !busy && openable ? <OpenPulls threadId={threadId} count={left.length} /> : null}
          <Button data-testid="turn-review" variant="chip" size="sm" title={changedText(changes)} onClick={() => openThreadReview(threadId)}>
            <Icon name="diff" aria-hidden />
            Review changes
          </Button>
          {changes.undo ? (
            <Button
              data-testid="turn-undo"
              variant="quiet"
              size="sm"
              disabled={undoing || busy}
              onClick={() => (repos.length > 1 ? setChoosing(true) : undo())}
            >
              <Icon name={undoing ? "spinner" : "undo"} aria-hidden className={undoing ? "motion-safe:animate-spin" : undefined} />
              Undo
            </Button>
          ) : null}
          {choosing ? <UndoTurnDialog repos={repos} onCancel={() => setChoosing(false)} onUndo={undo} /> : null}
        </>
      )}
      {checks === null ? null : (
        <span data-testid="turn-checks" data-ok={checks.ok} className="ml-auto inline-flex items-center gap-1.5 group-data-stacked/foot:ml-0">
          <Icon name={checks.ok ? "check" : "close"} size="sm" aria-hidden className={checks.ok ? "text-ok" : "text-danger"} />
          {checksText(checks)}
        </span>
      )}
    </div>
  );
}

/** A quiet 26 px icon under a message, as `CopyAction` is. */
function IconAction({ icon, label, testId, disabled, onClick, className }: { icon: IconName; label: string; testId: string; disabled?: boolean; onClick: () => void; className?: string }) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "inline-flex size-6.5 items-center justify-center rounded-md text-text-muted outline-none hover:bg-surface-2 hover:text-text focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
        className,
      )}
    >
      <Icon name={icon} size="sm" aria-hidden />
    </button>
  );
}

/** Under a finished turn: Copy, Try again (the last turn), Fork from here, then when it ended. */
export function MessageActions({ threadId, turn, copyText, children }: { threadId: string; turn: TurnView; copyText: string; children: ReactNode }) {
  const last = useThreadSelector(threadId, useCallback((view: ThreadView) => isLast(view, turn.turnId), [turn.turnId]));
  const rewritable = useRewritable(threadId);
  const [working, setWorking] = useState(false);
  const run = (work: () => Promise<unknown>): void => {
    setWorking(true);
    void work().finally(() => setWorking(false));
  };
  return (
    // Pulled up from the gap-5 stack so it reads as part of the message (8 px).
    <div data-testid="message-actions" className="-mt-3 -ml-1.5 flex items-start gap-0.5">
      {copyText === "" ? null : <CopyAction text={copyText} label="Copy response" />}
      {last && rewritable && (turn.userText !== "" || turn.userAttachments.length > 0) ? (
        <IconAction
          icon="retry"
          label="Try again"
          testId="message-again"
          disabled={working}
          onClick={() =>
            run(async () => {
              if (await editMessage(threadId, turn.turnId, turn.userText, false)) announceMessageSent(threadId);
            })
          }
        />
      ) : null}
      {rewritable ? (
        <IconAction
          icon="newBranch"
          label="Fork from here"
          testId="message-fork"
          disabled={working}
          onClick={() =>
            run(async () => {
              const fork = await forkThread(threadId, turn.turnId);
              if (fork !== null) openThread(fork.id, fork.projectId);
            })
          }
        />
      ) : null}
      {children}
    </div>
  );
}

const ON_HOVER = "opacity-0 focus:opacity-100 group-hover/user:opacity-100";

/** At a sent message's left, on hover or focus only: it takes no room in the thread. */
export function UserActions({ threadId, turn }: { threadId: string; turn: TurnView }) {
  // Someone a bot is shared with takes nothing of its conversation back.
  const guest = useBotOf(threadId)?.owner !== undefined;
  const rewritable = useRewritable(threadId) && !guest;
  if (turn.userText === "") return null;
  return (
    <div className="absolute top-2 right-full mr-1 flex gap-0.5">
      {/* Comments are changed where they were written: under their lines; what was selected, on its page. */}
      {rewritable && lineCommentsOf(turn.userText) === null && pagePicksOf(turn.userText) === null && pullFixWord(turn.userText) === null ? (
        <IconAction icon="edit" label="Edit message" testId="message-user-edit" className={ON_HOVER} onClick={() => startEdit(threadId, turn.turnId, turn.userText)} />
      ) : null}
      <CopyAction text={turn.userText} label="Copy message" testId="message-user-copy" className={ON_HOVER} />
    </div>
  );
}
