import type { RemoveWorktreeResult } from "@aftermath/contracts";
import { type ReactElement, useEffect, useRef, useState } from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { call } from "@/data/connection";
import { invalidateWorkdir } from "@/data/diff";
import { closeChatTerminals } from "@/side/side-terminal-relief";
import { ThreadReposItems } from "@/repos/thread-repos-menu";
import { Icon } from "@/components/ui/icon";

/*
 * A worktree chat's header menu (phase 10 T12, ruling 11.6.21): "Remove worktree…" through the
 * board service's own guarded removal (a confirm with "Also delete the branch", off; then, when
 * git refuses a dirty tree, a second dialog naming the risk before `force`), and "Recreate
 * worktree" once the folder is gone. Never shown for a card thread: its removal stays in the
 * card drawer. Copy is fixed text, never server text.
 */

const COPY = {
  options: "Worktree options",
  remove: "Remove worktree…",
  recreate: "Recreate worktree",
  removeTitle: "Remove worktree?",
  removeText: (branch: string) => `The folder is deleted. The branch ${branch} and its commits are kept.`,
  deleteBranch: "Also delete the branch",
  dirtyTitle: "Remove worktree?",
  dirty: "This worktree has uncommitted changes. Remove it anyway? They will be lost.",
  dirtyConfirm: "Remove anyway",
  locked: "The worktree is locked, so it was not removed.",
  terminalOpen: "Close this thread's terminals (in the dock or the side panel) first.",
  closeAndRemove: "Close terminals and remove",
  closeAndRecreate: "Close terminals and recreate",
  running: "Wait for the turn to finish, then remove the worktree.",
  removing: "The worktree is already being removed. Wait for it to finish.",
  removalFailed: "The removal did not finish. The worktree may be half-deleted: retry the removal or recreate it.",
  branchKeptUnmerged: "Worktree removed. Branch kept: it has unmerged commits.",
  branchKeptCheckedOut: "Worktree removed. Branch kept: it is checked out elsewhere.",
  branchDeleted: "Worktree and branch removed.",
  removed: "Worktree removed.",
  recreateFailed: "Couldn't recreate the worktree.",
  staleFolder: "A folder is in the way of the worktree. Move it away, then recreate.",
  branchMissing: "The thread's branch is gone, so its worktree cannot be recreated.",
  failed: "Couldn't remove the worktree.",
} as const;

const reasonOf = (error: unknown): string | null =>
  typeof error === "object" && error !== null && "reason" in error && typeof error.reason === "string"
    ? error.reason
    : null;

const REMOVE_ERROR_COPY: Readonly<Record<string, string>> = {
  "terminal-open": COPY.terminalOpen,
  running: COPY.running,
  removing: COPY.removing,
  "removal-failed": COPY.removalFailed,
};
const RECREATE_ERROR_COPY: Readonly<Record<string, string>> = {
  "terminal-open": COPY.terminalOpen,
  running: COPY.running,
  removing: COPY.removing,
  "stale-folder": COPY.staleFolder,
  "branch-missing": COPY.branchMissing,
};

const resultNote = (r: RemoveWorktreeResult): string =>
  r.refused === "locked"
    ? COPY.locked
    : r.branchKept === "unmerged"
      ? COPY.branchKeptUnmerged
      : r.branchKept === "checked-out"
        ? COPY.branchKeptCheckedOut
        : r.branchDeleted
          ? COPY.branchDeleted
          : COPY.removed;

type Step = "closed" | "confirm" | "dirty";

export function WorktreeMenu({
  threadId,
  projectId,
  branch,
  running,
  onChanged,
  trigger,
}: {
  threadId: string;
  projectId: string;
  branch: string;
  running: boolean;
  /** The worktree changed on disk: the header re-reads its head. */
  onChanged: () => void;
  /**
   * The menu's trigger (UI v2: the header's branch button), rendered `asChild`; it must forward
   * its ref and props. Without it, a small branch icon button.
   */
  trigger?: ReactElement;
}) {
  const [step, setStep] = useState<Step>("closed");
  const [deleteBranch, setDeleteBranch] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  /**
   * The operation a `terminal-open` refusal stopped (final review I3): the note offers to close
   * the chat's terminals, dock and side panel alike, and run it again.
   */
  const [blocked, setBlocked] = useState<"remove" | "recreate" | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const changed = () => {
    invalidateWorkdir(projectId, threadId);
    onChanged();
  };

  const remove = async (force: boolean) => {
    setBusy(true);
    setBlocked(null);
    const r = await call((c) => c.RemoveThreadWorktree({ threadId, force, deleteBranch }));
    if (!alive.current) return;
    setBusy(false);
    if (!r.ok) {
      setStep("closed");
      const reason = reasonOf(r.error);
      setNote((reason === null ? undefined : REMOVE_ERROR_COPY[reason]) ?? COPY.failed);
      if (reason === "terminal-open") setBlocked("remove");
      changed();
      return;
    }
    if (r.value.refused === "dirty") {
      setStep("dirty");
      return;
    }
    setStep("closed");
    setNote(resultNote(r.value));
    changed();
  };

  const recreate = async () => {
    setBusy(true);
    setBlocked(null);
    const r = await call((c) => c.RecreateThreadWorktree({ threadId }));
    if (!alive.current) return;
    setBusy(false);
    if (r.ok) {
      setNote(null);
    } else {
      const reason = reasonOf(r.error);
      setNote((reason === null ? undefined : RECREATE_ERROR_COPY[reason]) ?? COPY.recreateFailed);
      if (reason === "terminal-open") setBlocked("recreate");
    }
    changed();
  };

  // Recreate is always offered (ruling 11.6.21): the menu cannot tell a half-deleted tree from a
  // healthy one (`Thread.worktree` carries no state), and the server's Recreate is a no-op on a
  // healthy `active` row, so a part-way removal stays recoverable after a reload.
  return (
    <>
      {/* Not modal: a modal menu hides the rest of the page with aria-hidden while it still holds focusable controls (G07). */}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          {trigger ?? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="chat-worktree-menu"
            aria-label={COPY.options}
            title={COPY.options}
            className="size-6 shrink-0 text-text-muted"
          >
            <Icon name="branch" size="sm" aria-hidden="true" />
          </Button>
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-66">
          <ThreadReposItems threadId={threadId} projectId={projectId} branch={branch} running={running || busy} onAdded={changed} />
          <DropdownMenuItem
            data-testid="chat-worktree-remove"
            disabled={running || busy}
            onSelect={() => {
              setNote(null);
              setBlocked(null);
              setDeleteBranch(false);
              setStep("confirm");
            }}
          >
            {COPY.remove}
          </DropdownMenuItem>
          <DropdownMenuItem
            data-testid="chat-worktree-recreate"
            disabled={running || busy}
            onSelect={() => void recreate()}
          >
            {COPY.recreate}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {note !== null ? (
        <span data-testid="chat-worktree-note" role="status" title={note} className="min-w-0 truncate text-[12px]">
          {note}
        </span>
      ) : null}
      {blocked !== null ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="chat-worktree-close-terminals"
          disabled={busy}
          className="h-6 shrink-0 px-2 text-[12px]"
          onClick={() => {
            const retry = blocked;
            setBusy(true);
            void closeChatTerminals(threadId).then(() => {
              if (!alive.current) return;
              setNote(null);
              if (retry === "remove") void remove(false);
              else void recreate();
            });
          }}
        >
          {blocked === "remove" ? COPY.closeAndRemove : COPY.closeAndRecreate}
        </Button>
      ) : null}
      <ConfirmDialog
        open={step === "confirm"}
        title={COPY.removeTitle}
        description={COPY.removeText(branch)}
        confirmLabel="Remove"
        busy={busy}
        testId="chat-remove-confirm-dialog"
        onConfirm={() => void remove(false)}
        onCancel={() => setStep("closed")}
      >
        <label className="flex items-center gap-2 text-[13px] text-text">
          <input
            type="checkbox"
            data-testid="chat-remove-delete-branch"
            checked={deleteBranch}
            onChange={(e) => setDeleteBranch(e.target.checked)}
          />
          {COPY.deleteBranch}
        </label>
      </ConfirmDialog>
      <ConfirmDialog
        open={step === "dirty"}
        title={COPY.dirtyTitle}
        description={COPY.dirty}
        confirmLabel={COPY.dirtyConfirm}
        danger
        busy={busy}
        testId="chat-remove-dirty-dialog"
        onConfirm={() => void remove(true)}
        onCancel={() => setStep("closed")}
      />
    </>
  );
}
