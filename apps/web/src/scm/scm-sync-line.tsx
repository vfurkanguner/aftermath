import type { BoardGit } from "@aftermath/contracts";
import { CloudOffIcon, HistoryIcon, TriangleAlertIcon, Undo2Icon } from "lucide-react";
import { useEffect, useState } from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import {
  FETCH_PAUSED,
  fetchedText,
  gitLineView,
  UNDO_LAST_SYNC,
  UNDO_SYNC_CONFIRM,
  UNDO_SYNC_TITLE,
  undoSyncText,
} from "@/board/git-line";
import { pushNoticeToast } from "@/board/toast-store";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { undoLastSync } from "@/data/board";
import { refreshProjectGit } from "@/data/project-git";

/*
 * UI 2 (2026-12-08): the project checkout's sync state under the Source Control toolbar, moved
 * from the board header (C2 §5): when it was last fetched, why the checkout was not fast-forwarded,
 * a fetch failure, a paused background fetch, and Undo last sync. The toolbar's Fetch is the old
 * "Fetch now". Nothing until the server has read the checkout once.
 */

/** "fetched 2 min ago" is re-read this often. */
const TICK_MS = 30_000;

export function ScmSyncLine({ projectId, git, onUndone }: { readonly projectId: string; readonly git: BoardGit | null; readonly onUndone: () => void }) {
  const [now, setNow] = useState(() => Date.now());
  const [confirming, setConfirming] = useState(false);
  const [undoing, setUndoing] = useState(false);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(id);
  }, []);
  // A new snapshot re-reads the clock too (the fetch that just happened says "just now").
  useEffect(() => setNow(Date.now()), [git]);

  if (git === null || git.status.state === "no-git") return null;
  const view = gitLineView(git, now);
  const fetched = fetchedText(git, now);
  if (fetched === null && view.note === null && view.error === null && !git.fetchPaused && !git.canUndo) return null;

  const onUndo = () => {
    setUndoing(true);
    void undoLastSync(projectId).then((refusal) => {
      setUndoing(false);
      setConfirming(false);
      if (refusal !== null) pushNoticeToast(refusal);
      onUndone();
      // The sidebar's git line follows at once (↓1 again).
      void refreshProjectGit(projectId);
    });
  };

  return (
    <div data-testid="scm-sync" data-state={git.status.state} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-3 pb-2 text-ui-sm text-text-muted">
      {fetched !== null ? (
        <span data-testid="scm-sync-line" className="flex items-center gap-1.5 tabular-nums">
          <Icon icon={HistoryIcon} size="sm" />
          {fetched}
        </span>
      ) : null}
      {view.note !== null ? (
        <span data-testid="scm-sync-note" role="status" className="text-status-warning">
          {view.note}
        </span>
      ) : null}
      {view.error !== null ? (
        <span data-testid="scm-sync-error" role="status" className="flex min-w-0 items-center gap-1.5 text-status-danger" title={view.error}>
          <Icon icon={TriangleAlertIcon} size="sm" />
          <span className="truncate">{view.error}</span>
        </span>
      ) : null}
      {git.fetchPaused ? (
        <span data-testid="scm-sync-paused" className="flex items-center gap-1.5 text-status-warning">
          <Icon icon={CloudOffIcon} size="sm" />
          {FETCH_PAUSED}
        </span>
      ) : null}
      {git.canUndo ? (
        <Button type="button" variant="ghost" size="xs" data-testid="scm-sync-undo" disabled={undoing} onClick={() => setConfirming(true)} className="ml-auto">
          <Icon icon={Undo2Icon} size="sm" />
          {UNDO_LAST_SYNC}
        </Button>
      ) : null}
      <ConfirmDialog
        open={confirming}
        title={UNDO_SYNC_TITLE}
        description={undoSyncText(view.branch ?? "the branch")}
        confirmLabel={UNDO_SYNC_CONFIRM}
        busy={undoing}
        testId="scm-sync-undo-confirm"
        onConfirm={onUndo}
        onCancel={() => setConfirming(false)}
      />
    </div>
  );
}
