import { useCallback, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { StatusDot } from "@/components/ui/status";
import {
  mergeCard,
  setMergeQueuePaused,
  useBoardCard,
  useBoardMergeAuto,
  useBoardMergePaused,
  useBoardMergeQueue,
  useBoardSelect,
} from "@/data/board";
import { cn } from "@/lib/utils";
import {
  MERGE_NOW,
  MERGE_PASSED_THROUGH,
  MERGE_QUEUE_PAUSED,
  mergeQueueText,
  nextMergeableId,
  PAUSE_MERGE_QUEUE,
  RESUME_MERGE_QUEUE,
} from "./merge-view";

/**
 * UI 7: the merge queue as one toolbar chip ("Merge queue · 2"), in place of the Merge column's
 * header tools. Its popover holds Pause/Resume (C3 §4) and "Merge now", which sends the first card
 * of the Merge column that waits for the owner. The chip itself says when the queue is paused or
 * passed through (auto merge off: cards go straight to Done), so neither hides behind the popover.
 */
const AUTO_MERGE_OFF = "Auto merge off";

export function MergeQueueChip({ projectId }: { projectId: string }) {
  const paused = useBoardMergePaused(projectId);
  const auto = useBoardMergeAuto(projectId);
  const count = useBoardMergeQueue(projectId);
  const queue = mergeQueueText(count);
  const [pausing, setPausing] = useState(false);
  const [merging, setMerging] = useState(false);
  const onPause = useCallback(() => {
    setPausing(true);
    void setMergeQueuePaused(projectId, !paused).finally(() => setPausing(false));
  }, [projectId, paused]);
  // Live: a Merge card's merge state changing (queued → conflict) re-reads it, not only the queue.
  const nextId = useBoardSelect(projectId, (shown, card) => nextMergeableId(shown.merge, card, auto));
  const next = useBoardCard(projectId, nextId ?? "");
  const onMergeNow = useCallback(() => {
    if (next === undefined) return;
    setMerging(true);
    void mergeCard(next.id).finally(() => setMerging(false));
  }, [next]);
  return (
    <Popover>
      <PopoverTrigger
        data-testid="board-merge-chip"
        data-paused={paused ? "true" : undefined}
        className={cn(
          "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-sidebar-line px-2.5 text-ui-sm text-text-muted outline-none hover:bg-s3-fill hover:text-text focus-visible:ring-3 focus-visible:ring-ring/50 data-[state=open]:bg-surface-2 data-[state=open]:text-text",
          paused && "border-status-warning-border text-status-warning",
        )}
      >
        <Icon name="merge" size="sm" aria-hidden="true" />
        {/* Paused and auto merge off are two facts: both are said when both hold. */}
        {paused ? <span data-testid="board-merge-paused">{MERGE_QUEUE_PAUSED}</span> : null}
        {auto === false ? (
          // Under an 80rem board header the chip keeps its icon; the words go to assistive tech.
          <span data-testid="board-merge-passed-through" title={MERGE_PASSED_THROUGH} className="@max-7xl:sr-only">
            {paused ? `· ${AUTO_MERGE_OFF}` : AUTO_MERGE_OFF}
          </span>
        ) : null}
        {!paused && auto !== false ? <span className="@max-7xl:sr-only">Merge queue</span> : null}
        {queue !== null ? (
          <span data-testid="board-merge-queue" className="tabular-nums">
            {`· ${count}`}
          </span>
        ) : null}
      </PopoverTrigger>
      <PopoverContent align="end" data-testid="board-merge-tools" aria-label="Merge queue" className="flex w-64 flex-col gap-2 p-3">
        <div className="flex items-center gap-2 text-ui-sm text-text">
          <StatusDot tone={paused ? "warning" : count > 0 ? "running" : "neutral"} />
          <span>{paused ? MERGE_QUEUE_PAUSED : count > 0 ? `${count} waiting to merge` : "Nothing waiting to merge"}</span>
        </div>
        {auto === false ? <p className="text-ui-xs text-text-muted">{MERGE_PASSED_THROUGH}</p> : null}
        <div className="flex gap-2">
          <Button
            type="button"
            variant="secondary"
            size="xs"
            data-testid="board-merge-pause"
            aria-pressed={paused}
            disabled={pausing}
            onClick={onPause}
          >
            <Icon name={paused ? "play" : "pause"} aria-hidden="true" />
            {paused ? RESUME_MERGE_QUEUE : PAUSE_MERGE_QUEUE}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="xs"
            data-testid="board-merge-now"
            disabled={next === undefined || merging}
            title={next === undefined ? "No card in Merge waits for you" : `Merge “${next.title}”`}
            onClick={onMergeNow}
          >
            <Icon name="merge" aria-hidden="true" />
            {MERGE_NOW}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
