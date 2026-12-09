import { useCallback, useState } from "react";
import { setMergeQueuePaused, useBoardMergeAuto, useBoardMergePaused, useBoardMergeQueue } from "@/data/board";
import { MERGE_PASSED_THROUGH, MERGE_QUEUE_PAUSED, mergeQueueText, PAUSE_MERGE_QUEUE, RESUME_MERGE_QUEUE } from "./merge-view";

const BUTTON_CLASS =
  "h-6 shrink-0 rounded border border-border px-2 text-[11px] text-text hover:bg-surface-2 disabled:opacity-50";

/**
 * 2026-12-07: the Merge column's header tools. The queue's Pause/Resume (C3 §4) lives here with the
 * queue, with "Merge queue paused" while it is; with auto merge off the column is passed through
 * (cards go straight to Done), and the header says so. Each card in the column shows its own place
 * in the queue, the check running and the last result (its merge badge), and Merge.
 */
export function MergeColumnTools({ projectId }: { projectId: string }) {
  const paused = useBoardMergePaused(projectId);
  const auto = useBoardMergeAuto(projectId);
  // UI 2: the queue's length moved here from the board header's git line (gone with Source Control).
  const queue = mergeQueueText(useBoardMergeQueue(projectId));
  const [pausing, setPausing] = useState(false);
  const onPause = useCallback(() => {
    setPausing(true);
    void setMergeQueuePaused(projectId, !paused).finally(() => setPausing(false));
  }, [projectId, paused]);
  return (
    <span data-testid="board-merge-tools" className="ml-auto flex items-center gap-2 text-[11px]">
      {queue !== null ? (
        <span data-testid="board-merge-queue" className="text-text-muted tabular-nums">
          {queue}
        </span>
      ) : null}
      {paused ? (
        <span data-testid="board-merge-paused" className="text-warn">
          {MERGE_QUEUE_PAUSED}
        </span>
      ) : null}
      {auto === false ? (
        <span data-testid="board-merge-passed-through" className="text-text-muted">
          {MERGE_PASSED_THROUGH}
        </span>
      ) : null}
      <button
        type="button"
        data-testid="board-merge-pause"
        aria-pressed={paused}
        disabled={pausing}
        onClick={onPause}
        className={BUTTON_CLASS}
      >
        {paused ? RESUME_MERGE_QUEUE : PAUSE_MERGE_QUEUE}
      </button>
    </span>
  );
}
