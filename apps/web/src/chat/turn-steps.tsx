import { type ReactNode, useMemo, useState } from "react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Icon } from "@/components/ui/icon";
import { type AgentTask, latestTaskList } from "@/data/task-list";
import type { TurnView } from "@/data/thread-view";
import { announceReaderJump } from "./reveal";
import type { PartSegment } from "./segments";
import { StepLine } from "./step-row";

/*
 * How a turn shows its work. While it runs: a card with the last steps, or with the agent's own
 * task list when it wrote one. Once it ended: one quiet line, "Worked for 1m 12s", that opens it.
 */

/** Folds the owner opened or closed, by id (a virtualised turn remounts and keeps the choice). */
const foldChoice = new Map<string, boolean>();

/** A quiet line that opens what is behind it. Closed content is not in the page. */
export function Fold({ id, label, byDefault = false, testId = "turn-steps-toggle", icon, children }: { id: string; label: string; icon?: ReactNode; byDefault?: boolean; testId?: string; children: ReactNode }) {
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
      <CollapsibleTrigger
        data-testid={testId}
        // Opening grows the page above the end: the bottom pin lets go, so the line stays put.
        onClick={(e) => announceReaderJump(e.currentTarget)}
        className="-mx-1 flex min-h-6 items-center gap-2 rounded-sm px-1 text-ui-base text-text-muted outline-none hover:text-text focus-visible:ring-1 focus-visible:ring-ring"
      >
        {icon}
        {label}
        <Icon name="chevronRight" size="sm" aria-hidden className="transition-transform duration-(--motion-fast) group-data-[state=open]/fold:rotate-90" />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div data-testid="turn-steps" className="flex flex-col gap-0.5 pt-3">
          {children}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

const CARD_CLASS = "not-prose flex w-full min-w-0 flex-col gap-0.5 rounded-card border border-sidebar-line bg-surface px-4 py-3";

/** The agent's own task list in this turn; null when it wrote none. */
export const useTurnTasks = (turn: TurnView): readonly AgentTask[] | null =>
  useMemo(() => {
    const list = latestTaskList({ lastSeq: 0, sessionId: null, turns: [turn] });
    return list === null || list.tasks.length === 0 ? null : list.tasks;
  }, [turn]);

const TASK_STATE = { completed: "done", in_progress: "running", pending: "pending" } as const;

export function TaskCard({ tasks }: { tasks: readonly AgentTask[] }) {
  return (
    <div data-testid="turn-tasks" className={CARD_CLASS}>
      {tasks.map((t, i) => (
        <StepLine key={i} state={TASK_STATE[t.status]} words={t.content} />
      ))}
    </div>
  );
}

/** What a turn that stopped early never got to, from its own list. */
export function TasksLeft({ tasks }: { tasks: readonly AgentTask[] }) {
  return tasks.map((t, i) => (t.status === "pending" ? <StepLine key={i} state="pending" words={t.content} /> : null));
}

/** The steps a running turn's card shows before "N earlier steps". */
const LIVE_STEPS = 5;

const isLive = (s: PartSegment): boolean => (s.kind === "batch" ? s.parts.some((p) => p.output === null) : s.part.kind === "tool" && s.part.output === null);

/** A running turn's steps: the last few, and every one still going. */
export function StepsCard({ id, segments, children }: { id: string; segments: readonly PartSegment[]; children: (list: readonly PartSegment[]) => ReactNode }) {
  const [all, setAll] = useState(() => foldChoice.get(id) ?? false);
  const cut = all ? 0 : Math.max(0, segments.length - LIVE_STEPS);
  const shown = segments.filter((s, i) => i >= cut || isLive(s));
  const hidden = segments.length - shown.length;
  return (
    <div data-testid="turn-steps-card" className={CARD_CLASS}>
      {hidden === 0 ? null : (
        <button
          type="button"
          data-testid="turn-steps-earlier"
          className="flex min-h-8 items-center gap-2 rounded-md text-left text-ui-base text-text-muted outline-none hover:text-text focus-visible:ring-1 focus-visible:ring-ring"
          onClick={(e) => {
            announceReaderJump(e.currentTarget);
            foldChoice.set(id, true);
            setAll(true);
          }}
        >
          {`${hidden} earlier ${hidden === 1 ? "step" : "steps"}`}
          <Icon name="chevronRight" size="sm" aria-hidden />
        </button>
      )}
      {children(shown)}
    </div>
  );
}
