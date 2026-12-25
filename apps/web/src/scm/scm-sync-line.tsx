import type { BoardGit } from "@aftermath/contracts";
import { useState } from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { FETCH_PAUSED, gitLineView, UNDO_SYNC_CONFIRM, UNDO_SYNC_TITLE, undoSyncText } from "@/board/git-line";
import { pushNoticeToast } from "@/board/toast-store";
import { Icon } from "@/components/ui/icon";
import { undoLastSync } from "@/data/board";
import { refreshProjectGit } from "@/data/project-git";

/*
 * What the header's one button cannot say about the checkout's sync: why it was not
 * fast-forwarded, a fetch that failed, a background fetch that waits for the owner. Nothing when
 * there is nothing to say; being offline has its own banner (`quietError`).
 */
export function ScmSyncLine({ git, quietError }: { readonly git: BoardGit | null; readonly quietError: boolean }) {
  if (git === null || git.status.state === "no-git") return null;
  const view = gitLineView(git, Date.now());
  const error = quietError ? null : view.error;
  // Said by the header already ("Only on this Mac", "Pull origin, 3 new commits") or by the banner over
  // commits on both sides.
  const s = git.status;
  const note = s.state === "branch" && (s.remote === null || (s.behind > 0 && (s.ahead > 0 || view.note?.startsWith(`${s.behind} behind`) === true))) ? null : view.note;
  if (note === null && error === null && (!git.fetchPaused || quietError)) return null;
  return (
    <div data-testid="scm-sync" data-state={git.status.state} className="flex min-w-0 shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-sidebar-line px-4 py-2 text-ui-sm">
      {note !== null ? (
        <span data-testid="scm-sync-note" role="status" className="text-status-warning">
          {note}
        </span>
      ) : null}
      {error !== null ? (
        <span data-testid="scm-sync-error" role="status" className="flex min-w-0 items-center gap-1.5 text-status-danger" title={error}>
          <Icon name="warning" size="sm" />
          <span className="truncate">{error}</span>
        </span>
      ) : null}
      {git.fetchPaused && !quietError ? (
        <span data-testid="scm-sync-paused" className="flex items-center gap-1.5 text-status-warning">
          <Icon name="cloudOff" size="sm" />
          {FETCH_PAUSED}
        </span>
      ) : null}
    </div>
  );
}

/** "Undo last sync" (C2 §4), asked for in the Changes list's "…": what it does, then the undo. */
export function UndoSyncDialog({
  projectId,
  branch,
  open,
  onClose,
  onUndone,
}: {
  readonly projectId: string;
  readonly branch: string;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onUndone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const undo = () => {
    setBusy(true);
    void undoLastSync(projectId).then((refusal) => {
      setBusy(false);
      onClose();
      if (refusal !== null) pushNoticeToast(refusal);
      onUndone();
      // The sidebar's git line follows at once (↓1 again).
      void refreshProjectGit(projectId);
    });
  };
  return (
    <ConfirmDialog
      open={open}
      title={UNDO_SYNC_TITLE}
      description={undoSyncText(branch)}
      confirmLabel={UNDO_SYNC_CONFIRM}
      busy={busy}
      testId="scm-sync-undo-confirm"
      onConfirm={undo}
      onCancel={onClose}
    />
  );
}
