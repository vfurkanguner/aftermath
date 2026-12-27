import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { swapIn } from "@/motion/small-motion";
import { Elapsed, LiveWords } from "./live-words";
import { LiveTime } from "./live-time";
import { announceReaderJump } from "./reveal";
import type { PartSegment } from "./segments";
import { DenseSteps, WorkGlyph } from "./step-row";
import { spentTime } from "./steps";
import type { TaskWork } from "./task-work";
import { StopTurn, useElapsed } from "./turn-chrome";
import { StepsCard } from "./turn-steps";

/*
 * The agent's own task list, live: how far it is and for how long, every task with its mark and
 * time, and the steps of the one it is on under it. A task done folds its steps, and opens to them.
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
    <span data-slot="step-glyph" data-state={state} className="flex size-4.5 shrink-0 items-center justify-center">
      <svg
        ref={ref}
        viewBox="0 0 18 18"
        fill="none"
        aria-hidden="true"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={cn("size-full", state === "done" ? "text-hue-green" : state === "running" ? "text-status-running" : state === "waiting" ? "text-status-waiting" : "text-text-muted opacity-70")}
      >
        {state === "done" ? (
          <>
            <circle cx="9" cy="9" r="8" fill="currentColor" opacity="0.18" />
            <path d="M5.6 9.3l2.3 2.3 4.6-5" stroke="currentColor" className={changed ? "am-task-check" : undefined} />
          </>
        ) : state === "running" ? (
          <>
            <circle cx="9" cy="9" r="7" stroke="currentColor" strokeWidth="2" opacity="0.24" />
            <path d="M9 2a7 7 0 0 1 7 7" stroke="currentColor" strokeWidth="2" className="am-task-ring" />
          </>
        ) : state === "waiting" ? (
          <>
            <circle cx="9" cy="9" r="8" fill="currentColor" opacity="0.22" />
            <circle cx="9" cy="9" r="3.5" fill="currentColor" />
          </>
        ) : state === "pending" ? (
          <circle cx="9" cy="9" r="7" stroke="currentColor" strokeDasharray="2.6 2.9" />
        ) : (
          <>
            <circle cx="9" cy="9" r="7" stroke="currentColor" />
            <path d="M6.4 9h5.2" stroke="currentColor" />
          </>
        )}
      </svg>
      <span className="sr-only">{STATE_NAME[state]}</span>
    </span>
  );
}

/** How far a list is: a piece per task, always as wide. */
export function TaskProgress({ tasks, now, className }: { tasks: readonly TaskWork[]; /** The colour of the one in progress; none once the turn ended. */ now?: "running" | "waiting"; className?: string }) {
  return (
    <span aria-hidden="true" className={cn("flex w-32 shrink-0 gap-1", className)}>
      {tasks.map((t) => (
        <span
          key={t.key}
          className={cn(
            "h-1 min-w-px flex-1 rounded-full transition-colors duration-(--motion-slow)",
            t.status === "completed" ? "bg-hue-green" : t.status === "in_progress" && now !== undefined ? (now === "running" ? "bg-status-running" : "bg-status-waiting") : "bg-text/12",
          )}
        />
      ))}
    </span>
  );
}

export const doneOf = (tasks: readonly TaskWork[]): string => `${tasks.filter((t) => t.status === "completed").length} of ${tasks.length}`;

const TASK_ROW = "-mx-2 flex h-10.5 w-[calc(100%+var(--spacing)*4)] min-w-0 items-center gap-3.5 rounded-lg px-2 text-left text-ui-md";
const TASK_BUTTON = "outline-none transition-colors duration-(--motion-fast) hover:bg-s3-fill focus-visible:ring-1 focus-visible:ring-ring";
/** The line from a task's mark down along its steps. */
const TASK_STEPS = "mb-2 ml-2 border-l border-sidebar-line py-0.5 pl-6";

/** Tasks the owner opened or closed (a virtualised turn remounts and keeps the choice). */
const taskChoice = new Map<string, boolean>();

const useChoice = (id: string): readonly [boolean | undefined, (next: boolean) => void] => {
  const [chosen, setChosen] = useState(() => taskChoice.get(id));
  return [
    chosen,
    (next) => {
      taskChoice.set(id, next);
      setChosen(next);
    },
  ];
};

function Chevron() {
  return <Icon name="chevronRight" size="auto" aria-hidden className="size-3 shrink-0 text-text-muted transition-[rotate] duration-(--motion-fast) group-data-[state=open]/task:rotate-90" />;
}

interface TaskRowProps {
  id: string;
  task: TaskWork;
  state: TaskState;
  steps: readonly PartSegment[];
  /** What the agent does between two calls ("Thinking"), on the task it is on. */
  doing?: string | undefined;
  children: (list: readonly PartSegment[]) => ReactNode;
}

function TaskRow({ id, task, state, steps, doing, children }: TaskRowProps) {
  const [chosen, setChosen] = useChoice(id);
  const live = state === "running" || state === "waiting";
  const words = (
    <>
      <TaskMark state={state} />
      <span className={cn("min-w-0 truncate", live ? "font-medium text-text" : "text-text-muted")} title={task.content}>
        {state === "running" ? task.activeForm : task.content}
      </span>
    </>
  );
  const time =
    state === "running" ? (
      <LiveTime key={task.since ?? 0} id={`${id}:${task.since ?? 0}`} from={task.since ?? undefined} spent={task.spentMs ?? 0} />
    ) : state === "waiting" ? (
      <span className="text-status-waiting">{STATE_NAME.waiting}</span>
    ) : state === "stopped" || state === "left" ? (
      STATE_NAME[state]
    ) : state === "done" && task.spentMs !== null ? (
      spentTime(task.spentMs)
    ) : null;
  const end = time === null ? null : <span className="ml-auto shrink-0 pl-2 text-ui-sm text-text-muted tabular-nums">{time}</span>;
  if (steps.length === 0 && doing === undefined) {
    return (
      <div data-testid="turn-task" data-state={state} className={TASK_ROW}>
        {words}
        {end}
      </div>
    );
  }
  return (
    <Collapsible open={chosen ?? state !== "done"} onOpenChange={setChosen} data-testid="turn-task" data-state={state} className="group/task min-w-0">
      <CollapsibleTrigger data-testid="turn-task-toggle" className={cn(TASK_ROW, TASK_BUTTON)} onClick={(e) => announceReaderJump(e.currentTarget)}>
        {words}
        {live ? null : <Chevron />}
        {end}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className={TASK_STEPS}>
          <DenseSteps.Provider value={true}>
            {steps.length === 0 ? null : (
              <StepsCard id={id} segments={steps} dense>
                {children}
              </StepsCard>
            )}
            {doing === undefined ? null : (
              <div className="flex h-8.5 items-center gap-3 text-ui-sm text-text-muted">
                <WorkGlyph icon="thought" />
                <LiveWords label={doing} />
              </div>
            )}
          </DenseSteps.Provider>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Longer than this, a list folds what is done and what is far off. */
const LONG_LIST = 7;
const NEXT_SHOWN = 2;

export interface TaskCardProps {
  id: string;
  tasks: readonly TaskWork[];
  stepsOf: ReadonlyMap<number, readonly PartSegment[]>;
  children: (list: readonly PartSegment[]) => ReactNode;
  /** The turn as it is: running, waiting for the owner, stopped before its end, or over. */
  turn: "running" | "waiting" | "stopped" | "over";
  /** The card stands for the turn's live line: its clock, what it does, and Stop. */
  live?: { readonly turnId: string; readonly startedAt: number | undefined; readonly activity: string; /** Words of its own, while no step says it. */ readonly doing: string | undefined; readonly onStop: () => void } | undefined;
}

function LiveHead({ live, waiting }: { live: NonNullable<TaskCardProps["live"]>; waiting: boolean }) {
  const elapsed = useElapsed(live.turnId, live.startedAt);
  return (
    <>
      <span data-testid="turn-elapsed" aria-hidden="true" className="tabular-nums">
        <Elapsed ms={elapsed} />
      </span>
      <span data-testid={waiting ? "turn-awaiting-approval" : "turn-activity"} className="sr-only">
        {live.activity}
      </span>
      <StopTurn onStop={live.onStop} />
    </>
  );
}

export function TaskCard({ id, tasks, stepsOf, children, turn, live }: TaskCardProps) {
  const [doneOpen, setDoneOpen] = useChoice(`${id}:done`);
  const [allNext, setAllNext] = useState(() => taskChoice.get(`${id}:next`) ?? false);
  const stateOf = (t: TaskWork): TaskState =>
    t.status === "completed" ? "done" : t.status === "pending" ? "pending" : turn === "running" ? "running" : turn === "waiting" ? "waiting" : turn === "stopped" ? "stopped" : "left";
  // Several can be in progress: the steps, and what it does between them, go under the last begun.
  const current = tasks.findLast((t) => t.status === "in_progress" && stepsOf.has(t.key)) ?? tasks.findLast((t) => t.status === "in_progress");
  const row = (t: TaskWork) => (
    <TaskRow key={t.key} id={`${id}:${t.key}`} task={t} state={stateOf(t)} steps={stepsOf.get(t.key) ?? []} doing={t === current && turn === "running" ? live?.doing : undefined}>
      {children}
    </TaskRow>
  );
  const long = tasks.length > LONG_LIST;
  const done = long ? tasks.filter((t) => t.status === "completed") : [];
  const foldDone = done.length > 1;
  const shown = foldDone ? tasks.filter((t) => t.status !== "completed") : tasks;
  const pending = shown.filter((t) => t.status === "pending");
  const cut = long && !allNext && pending.length > NEXT_SHOWN + 1 ? new Set(pending.slice(NEXT_SHOWN)) : new Set<TaskWork>();
  const doneMs = done.reduce((n, t) => n + (t.spentMs ?? 0), 0);
  return (
    <div data-testid="turn-tasks" className="not-prose w-full min-w-0 rounded-xl bg-text/3.5 px-5 pt-4 pb-3.5 shadow-hairline">
      <div data-testid={live === undefined ? undefined : "turn-running"} className="mb-2.5 flex h-6 min-w-0 items-center gap-3 text-ui-sm text-text-muted tabular-nums">
        <TaskProgress tasks={tasks} now={turn === "running" || turn === "waiting" ? turn : undefined} className="@max-sm/panel:w-20" />
        <span data-testid="turn-tasks-done" className="shrink-0">
          {doneOf(tasks)}
        </span>
        {live === undefined ? null : <LiveHead live={live} waiting={turn === "waiting"} />}
      </div>
      {foldDone ? (
        <Collapsible open={doneOpen ?? false} onOpenChange={setDoneOpen} className="group/task min-w-0">
          <CollapsibleTrigger data-testid="turn-tasks-done-toggle" className={cn(TASK_ROW, TASK_BUTTON)} onClick={(e) => announceReaderJump(e.currentTarget)}>
            <TaskMark state="done" />
            <span className="text-text-muted">{`${done.length} done`}</span>
            <Chevron />
            {doneMs === 0 ? null : <span className="ml-auto shrink-0 pl-2 text-ui-sm text-text-muted tabular-nums">{spentTime(doneMs)}</span>}
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className={TASK_STEPS}>{done.map(row)}</div>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
      {shown.map((t) => (cut.has(t) ? null : row(t)))}
      {cut.size === 0 ? null : (
        <button
          type="button"
          data-testid="turn-tasks-more"
          className="ml-8 flex h-8 items-center rounded-sm text-ui-base text-text-muted outline-none hover:text-text focus-visible:ring-1 focus-visible:ring-ring"
          onClick={(e) => {
            announceReaderJump(e.currentTarget);
            taskChoice.set(`${id}:next`, true);
            setAllNext(true);
          }}
        >
          {`${cut.size} more`}
        </button>
      )}
    </div>
  );
}
