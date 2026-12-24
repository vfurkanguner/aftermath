import { type RefObject, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { ThreadView } from "@/data/thread-view";
import { sumUpThread, useThreadMeta } from "@/data/store";
import { useThreadSelector } from "@/data/use-thread";
import { openDraft } from "@/dock/dock-store";

/** Under this there is plenty of room, and nothing to decide. */
const SHOWN_FROM = 50;

/** How full the agent's context is, in whole percent; null when unknown or far from full. */
export const fullness = (view: Pick<ThreadView, "room">): number | null => {
  if (view.room === undefined) return null;
  const pct = Math.min(100, Math.round((view.room.used / view.room.window) * 100));
  return pct < SHOWN_FROM ? null : pct;
};

const R = 6;
const ROUND = 2 * Math.PI * R;

/** The composer's ring: how full the thread is, and what to do about it. */
export function ThreadRoom({ threadId, running }: { threadId: string; running: boolean }) {
  const full = useThreadSelector(threadId, fullness);
  const projectId = useThreadMeta(threadId)?.projectId ?? null;
  const [open, setOpen] = useState(false);
  // The panel stands on the composer, at its right edge, not on the small ring.
  const composer = useRef<HTMLElement | null>(null);
  if (full === null) return null;
  const label = `Room in this thread: ${full}% full`;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor virtualRef={composer as RefObject<HTMLElement>} />
      <PopoverTrigger asChild>
        <Button type="button" variant="ghost" size="icon-sm" data-testid="thread-room" ref={(el) => void (composer.current = el?.closest<HTMLElement>('[data-testid="composer"]') ?? null)} aria-label={label} title={label} className="shrink-0 data-[state=open]:bg-s3-fill">
          <svg viewBox="0 0 16 16" className="size-4 -rotate-90" fill="none" strokeWidth="2" aria-hidden="true">
            <circle cx="8" cy="8" r={R} className="stroke-control-ring" />
            <circle cx="8" cy="8" r={R} className="stroke-text" strokeLinecap="round" strokeDasharray={`${(ROUND * full) / 100} ${ROUND}`} />
          </svg>
        </Button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" sideOffset={8} aria-label="Room in this thread" data-testid="thread-room-panel" className="w-80 rounded-card border-control-ring bg-surface p-4">
        <div className="flex text-ui-base font-semibold text-text">
          Room in this thread
          <span className="ml-auto font-normal text-text-muted tabular-nums">{`${full}% full`}</span>
        </div>
        <div aria-hidden="true" className="mt-3 h-1.5 overflow-hidden rounded-full bg-s3-fill">
          <div className="h-full rounded-full bg-text" style={{ width: `${full}%` }} />
        </div>
        <p className="mt-3 mb-0 text-ui-base text-text-muted">When it fills up, older messages are summed up so you can keep going.</p>
        <div className="mt-3.5 flex gap-2">
          <Button
            type="button"
            variant="chip"
            size="sm"
            data-testid="thread-room-sum-up"
            disabled={running}
            title={running ? "Wait for the turn to end" : undefined}
            onClick={() => {
              setOpen(false);
              void sumUpThread(threadId);
            }}
          >
            Sum up now
          </Button>
          <Button
            type="button"
            variant="quiet"
            size="sm"
            data-testid="thread-room-new"
            onClick={() => {
              setOpen(false);
              openDraft(projectId, { focusComposer: true });
            }}
          >
            Start a new thread
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
