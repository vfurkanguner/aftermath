import type { BoardGit } from "@aftermath/contracts";
import { useCallback, useEffect, useState } from "react";
import { fetchProjectNow, setMergeQueuePaused, undoLastSync } from "@/data/board";
import { openScm } from "@/dock/dock-store";
import { MERGE_QUEUE_PAUSED, mergeQueueText, PAUSE_MERGE_QUEUE, RESUME_MERGE_QUEUE } from "./merge-view";
import { pushNoticeToast } from "./toast-store";
import { ConfirmDialog } from "./confirm-dialog";
import {
  FETCH_NOW,
  FETCH_PAUSED,
  FETCHING,
  gitLineView,
  UNDO_LAST_SYNC,
  UNDO_SYNC_CONFIRM,
  UNDO_SYNC_TITLE,
  undoSyncText,
} from "./git-line";

/** The "fetched 2 min ago" text is re-read this often. */
const TICK_MS = 30_000;
const BUTTON_CLASS =
  "h-6 shrink-0 rounded border border-border px-2 text-[12px] text-text hover:bg-surface-2 disabled:opacity-50";

/**
 * C2 §5: the board header's git line (`board-git`): branch, behind/ahead, changed files and the
 * last fetch, then why the checkout was not fast-forwarded, a fetch failure (never blocking the
 * board), Fetch now and Undo last sync. Nothing until the server has read the checkout once, and
 * nothing for a project that is not a git checkout.
 */
export function GitStatusLine({
  projectId,
  git,
  mergeQueue = 0,
  mergePaused = false,
}: {
  projectId: string;
  git: BoardGit | null;
  /** C3 §4: cards in the merge queue (`merge queue 2` on the line). */
  mergeQueue?: number;
  /** C3 §4: "Pause merge queue" is on (the button reads "Resume merge queue"). */
  mergePaused?: boolean;
}) {
  const [now, setNow] = useState(() => Date.now());
  const [pausing, setPausing] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [undoing, setUndoing] = useState(false);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(id);
  }, []);
  // A new snapshot re-reads the clock too (the fetch that just happened says "just now").
  useEffect(() => setNow(Date.now()), [git]);

  const onFetch = useCallback(() => {
    setFetching(true);
    void fetchProjectNow(projectId).finally(() => setFetching(false));
  }, [projectId]);
  const onUndo = useCallback(() => {
    setUndoing(true);
    void undoLastSync(projectId).then((refusal) => {
      setUndoing(false);
      setConfirming(false);
      if (refusal !== null) pushNoticeToast(refusal);
    });
  }, [projectId]);

  const onPause = useCallback(() => {
    setPausing(true);
    void setMergeQueuePaused(projectId, !mergePaused).finally(() => setPausing(false));
  }, [projectId, mergePaused]);

  if (git === null) return null;
  const view = gitLineView(git, now);
  if (view.parts.length === 0) return null;
  const queueText = mergeQueueText(mergeQueue);
  const parts = queueText === null ? view.parts : [...view.parts, queueText];
  return (
    <div
      data-testid="board-git"
      data-state={git.status.state}
      className="mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-text-muted"
    >
      <span data-testid="board-git-line" className="min-w-0 truncate font-mono tabular-nums">
        {parts.join(" · ")}
      </span>
      {mergePaused ? (
        <span data-testid="board-merge-paused" className="text-warn">
          {MERGE_QUEUE_PAUSED}
        </span>
      ) : null}
      {view.note !== null ? (
        <span data-testid="board-git-note" role="status" className="text-warn">
          {view.note}
        </span>
      ) : null}
      {view.error !== null ? (
        <span data-testid="board-git-error" role="status" className="min-w-0 truncate text-danger" title={view.error}>
          {view.error}
        </span>
      ) : null}
      {git.fetchPaused ? (
        <span data-testid="board-git-paused" className="text-warn">
          {FETCH_PAUSED}
        </span>
      ) : null}
      <span className="flex items-center gap-2">
        {git.status.state !== "no-git" && git.status.state !== "unsafe-repo" ? (
          <button type="button" data-testid="board-git-scm" onClick={() => openScm(projectId)} className={BUTTON_CLASS}>
            Source Control
          </button>
        ) : null}
        {view.canFetch ? (
          <button type="button" data-testid="board-git-fetch" disabled={fetching} onClick={onFetch} className={BUTTON_CLASS}>
            {fetching ? FETCHING : FETCH_NOW}
          </button>
        ) : null}
        {view.branch !== null ? (
          <button
            type="button"
            data-testid="board-merge-pause"
            aria-pressed={mergePaused}
            disabled={pausing}
            onClick={onPause}
            className={BUTTON_CLASS}
          >
            {mergePaused ? RESUME_MERGE_QUEUE : PAUSE_MERGE_QUEUE}
          </button>
        ) : null}
        {git.canUndo ? (
          <button
            type="button"
            data-testid="board-git-undo"
            disabled={undoing}
            onClick={() => setConfirming(true)}
            className={BUTTON_CLASS}
          >
            {UNDO_LAST_SYNC}
          </button>
        ) : null}
      </span>
      <ConfirmDialog
        open={confirming}
        title={UNDO_SYNC_TITLE}
        description={undoSyncText(view.branch ?? "the branch")}
        confirmLabel={UNDO_SYNC_CONFIRM}
        busy={undoing}
        testId="board-git-undo-confirm"
        onConfirm={onUndo}
        onCancel={() => setConfirming(false)}
      />
    </div>
  );
}
