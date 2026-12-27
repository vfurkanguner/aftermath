import { type ReactNode, useState } from "react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Icon } from "@/components/ui/icon";
import { announceReaderJump } from "./reveal";
import { cn } from "@/lib/utils";
import type { PartSegment } from "./segments";
import { useRowSize, WORK_ROW_BUTTON } from "./step-row";
import { WorkCounts } from "./work-counts";

/*
 * How a turn shows its work. While it runs: its last steps as a plain list the live
 * line ends, or the agent's own task list (`task-card.tsx`) when it wrote one. Once it ended: one quiet line, "Worked for 1m 12s", that opens it.
 */

/** Folds the owner opened or closed, by id (a virtualised turn remounts and keeps the choice). */
const foldChoice = new Map<string, boolean>();

/** A quiet line that opens what is behind it. Closed content is not in the page. */
export function Fold({ id, label, byDefault = false, testId = "turn-steps-toggle", icon, end, children }: { id: string; label: string; icon?: ReactNode; /** At the far end of the line while it is closed. */ end?: ReactNode; byDefault?: boolean; testId?: string; children: ReactNode }) {
  const [chosen, setChosen] = useState<boolean | undefined>(() => foldChoice.get(id));
  const open = chosen ?? byDefault;
  return (
    <Collapsible
      open={open}
      onOpenChange={(next) => {
        foldChoice.set(id, next);
        setChosen(next);
      }}
      className="group/fold not-prose w-full min-w-0"
    >
      <div className="flex min-w-0 items-center">
      <CollapsibleTrigger
        data-testid={testId}
        // Opening grows the page above the end: the bottom pin lets go, so the line stays put.
        onClick={(e) => announceReaderJump(e.currentTarget)}
        className="-mx-1 flex min-h-6 min-w-0 items-center gap-2 rounded-sm px-1 text-ui-base text-text-muted outline-none hover:text-text focus-visible:ring-1 focus-visible:ring-ring"
      >
        {icon}
        {label}
        <Icon name="chevronRight" size="sm" aria-hidden className="transition-transform duration-(--motion-fast) group-data-[state=open]/fold:rotate-90" />
      </CollapsibleTrigger>
      {open ? null : end}
      </div>
      <CollapsibleContent>
        <div data-testid="turn-steps" className="am-rail flex flex-col pt-3">
          {children}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** The steps a running turn shows before "N earlier steps". */
const LIVE_STEPS = 5;
const TASK_STEPS = 3;

const isLive = (s: PartSegment): boolean => (s.kind === "batch" ? s.parts.some((p) => p.output === null) : s.part.kind === "tool" && s.part.output === null);

/** A running turn's steps: the last few, and every one still going. */
export function StepsCard({ id, segments, dense = false, children }: { id: string; segments: readonly PartSegment[]; /** Under a task. */ dense?: boolean; children: (list: readonly PartSegment[]) => ReactNode }) {
  const [all, setAll] = useState(() => foldChoice.get(id) ?? false);
  const size = useRowSize();
  const cut = all ? 0 : Math.max(0, segments.length - (dense ? TASK_STEPS : LIVE_STEPS));
  const shown = segments.filter((s, i) => i >= cut || isLive(s));
  const earlier = segments.filter((s) => !shown.includes(s));
  const hidden = earlier.length;
  return (
    <div data-testid="turn-steps-card" data-slot="work-list" data-dense={dense ? "" : undefined} className="am-rail not-prose flex w-full min-w-0 flex-col">
      {hidden === 0 ? null : (
        <button
          type="button"
          data-testid="turn-steps-earlier"
          data-rail="step"
          className={cn(WORK_ROW_BUTTON, size, "text-text-muted")}
          onClick={(e) => {
            announceReaderJump(e.currentTarget);
            foldChoice.set(id, true);
            setAll(true);
          }}
        >
          <span className={cn("flex shrink-0 items-center justify-center", dense ? "size-6" : "size-7")}>
            <Icon name="chevronRight" size="sm" aria-hidden />
          </span>
          {`${hidden} earlier ${hidden === 1 ? "step" : "steps"}`}
          <WorkCounts segments={earlier} />
        </button>
      )}
      {children(shown)}
    </div>
  );
}
