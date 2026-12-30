import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { swapIn } from "@/motion/small-motion";
import { announceReaderJump } from "./reveal";
import type { PartSegment } from "./segments";
import { spentTime } from "./steps";
import type { TaskWork } from "./task-work";
import { RowEnd, RowTrigger, useChoice, WORK_BOX, WORK_ROW, WorkRows } from "./work-box";

/*
 * The agent's own task list, as rows of its turn's box: every task with its mark. A task with work
 * under it opens to that.
 */

type TaskState = "done" | "running" | "waiting" | "pending" | "stopped" | "left";

const STATE_NAME: Readonly<Record<TaskState, string>> = { done: "Done", running: "Running", waiting: "Needs you", pending: "Not started", stopped: "Stopped", left: "Not finished" };

/** A task's mark; a check that comes while it is on show is drawn. */
function TaskMark({ state }: { state: TaskState }) {
  const ref = useRef<SVGSVGElement>(null);
  const first = useRef(state);
  const [changed, setChanged] = useState(false);
  if (!changed && first.current !== state) setChanged(true);
  useLayoutEffect(() => {
    if (changed) swapIn(ref.current);
  }, [changed, state]);
  return (
    <span data-slot="step-glyph" data-state={state} className="flex size-3.5 shrink-0 items-center justify-center">
      <svg
        ref={ref}
        viewBox="0 0 18 18"
        fill="none"
        stroke="currentColor"
        aria-hidden="true"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={cn("size-full", state === "done" ? "text-hue-green" : state === "running" ? "text-text" : state === "waiting" ? "text-status-waiting" : "text-text-muted opacity-70")}
      >
        {state === "done" ? (
          <path d="M3.5 9.6l3.8 3.8 7.4-8.4" className={changed ? "am-task-check" : undefined} />
        ) : state === "running" ? (
          <>
            <circle cx="9" cy="9" r="7" opacity="0.24" />
            <path d="M9 2a7 7 0 0 1 7 7" className="am-task-ring" />
          </>
        ) : state === "waiting" ? (
          <>
            <circle cx="9" cy="9" r="7" />
            <circle cx="9" cy="9" r="2.5" fill="currentColor" />
          </>
        ) : state === "pending" ? (
          <circle cx="9" cy="9" r="7" strokeDasharray="2.6 2.9" />
        ) : (
          <>
            <circle cx="9" cy="9" r="7" />
            <path d="M6.4 9h5.2" />
          </>
        )}
      </svg>
      <span className="sr-only">{STATE_NAME[state]}</span>
    </span>
  );
}

/** Where a list is: the task it is on, else how many are done, of how many. */
export const placeOf = (tasks: readonly TaskWork[]): string => {
  const done = tasks.filter((t) => t.status === "completed").length;
  return `${done + (tasks.some((t) => t.status === "in_progress") ? 1 : 0)} of ${tasks.length}`;
};

interface Drawn {
  id: string;
  /** The turn as it is: running, waiting for the owner, stopped before its end, or over. */
  turn: "running" | "waiting" | "stopped" | "over";
  children: (list: readonly PartSegment[]) => ReactNode;
}

function TaskRow({ id, task, state, steps, turn, children }: Drawn & { task: TaskWork; state: TaskState; steps: readonly PartSegment[] }) {
  const [open, setOpen] = useChoice(id);
  const words = (
    <>
      <TaskMark state={state} />
      <span className={cn("min-w-0 truncate", state === "running" && "am-shimmer", state === "waiting" && "text-text")} title={task.content}>
        {state === "running" ? task.activeForm : task.content}
      </span>
    </>
  );
  const said = state === "stopped" || state === "left" || state === "waiting" ? STATE_NAME[state] : state === "done" && turn === "over" && task.spentMs !== null ? spentTime(task.spentMs) : null;
  const end = said === null ? null : <RowEnd>{said}</RowEnd>;
  if (steps.length === 0) {
    return (
      <div data-testid="turn-task" data-state={state} className={WORK_ROW}>
        {words}
        {end}
      </div>
    );
  }
  return (
    <Collapsible open={open ?? false} onOpenChange={setOpen} data-testid="turn-task" data-state={state} className="min-w-0">
      <RowTrigger data-testid="turn-task-toggle" end={end}>
        {words}
      </RowTrigger>
      <CollapsibleContent className="px-3.5 pb-3">
        <div className={WORK_BOX}>
          <WorkRows id={id} segments={steps} running={turn === "running" || turn === "waiting"}>
            {children}
          </WorkRows>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Longer than this, a list folds what is done and what is far off. */
const LONG_LIST = 7;
const NEXT_SHOWN = 2;

export function TaskRows({ id, tasks, stepsOf, turn, children }: Drawn & { tasks: readonly TaskWork[]; stepsOf: ReadonlyMap<number, readonly PartSegment[]> }) {
  const [doneOpen, setDoneOpen] = useChoice(`${id}:done`);
  const [allNext, setAllNext] = useChoice(`${id}:next`);
  const stateOf = (t: TaskWork): TaskState =>
    t.status === "completed" ? "done" : t.status === "pending" ? "pending" : turn === "running" ? "running" : turn === "waiting" ? "waiting" : turn === "stopped" ? "stopped" : "left";
  const row = (t: TaskWork) => (
    <TaskRow key={t.key} id={`${id}:${t.key}`} task={t} state={stateOf(t)} steps={stepsOf.get(t.key) ?? []} turn={turn}>
      {children}
    </TaskRow>
  );
  const long = tasks.length > LONG_LIST;
  const done = long ? tasks.filter((t) => t.status === "completed") : [];
  const foldDone = done.length > 1;
  const shown = foldDone ? tasks.filter((t) => t.status !== "completed") : tasks;
  const pending = shown.filter((t) => t.status === "pending");
  const cut = long && allNext !== true && pending.length > NEXT_SHOWN + 1 ? new Set(pending.slice(NEXT_SHOWN)) : new Set<TaskWork>();
  return (
    <>
      {foldDone ? (
        <Collapsible open={doneOpen ?? false} onOpenChange={setDoneOpen} className="min-w-0">
          <RowTrigger data-testid="turn-tasks-done-toggle">
            <TaskMark state="done" />
            {`${done.length} done`}
          </RowTrigger>
          <CollapsibleContent className="px-3.5 pb-3">
            <div className={WORK_BOX}>{done.map(row)}</div>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
      {shown.map((t) => (cut.has(t) ? null : row(t)))}
      {cut.size === 0 ? null : (
        <button
          type="button"
          data-testid="turn-tasks-more"
          className={cn(WORK_ROW, "pl-9.5 outline-none hover:text-text focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset")}
          onClick={(e) => {
            announceReaderJump(e.currentTarget);
            setAllNext(true);
          }}
        >
          {`${cut.size} more`}
        </button>
      )}
    </>
  );
}
