import { memo, useMemo, useRef } from "react";
import type { ActiveChat } from "@/dock/dock-store";
import { type AgentTask, latestTaskList, type TaskList, type TaskStatus } from "@/data/task-list";
import { useThread } from "@/data/use-thread";
import { cn } from "@/lib/utils";
import { useWindowShown } from "../device/device-view";
import { Icon } from "@/components/ui/icon";

/*
 * The Tasks side-panel kind: the agent's task list for the chat (`latestTaskList`: the latest
 * `TodoWrite`, with `TaskCreate`/`TaskUpdate` folded in) and each task's status. Read from the thread's
 * folded view, so it follows the stream live and needs no store of its own. Static glyphs, no
 * spinner; the bar's width transition is a Tailwind one, zeroed by the app's reduced-motion block.
 */

export const TASKS_KIND_TITLE = "Tasks";
export const TASKS_EMPTY_COPY = "The agent hasn't made a task list in this chat yet.";
export const tasksDoneCopy = (done: number, total: number): string => `${done} of ${total} done`;

const STATUS_LABEL: Record<TaskStatus, string> = {
  pending: "Pending",
  in_progress: "In progress",
  completed: "Completed",
};

function StatusGlyph({ status }: { status: TaskStatus }) {
  if (status === "completed") return <Icon name="check" size="sm" className="text-ok" aria-hidden />;
  if (status === "in_progress") return <Icon name="inProgress" size="sm" className="text-text" aria-hidden />;
  return <Icon name="dot" size="sm" className="text-text-muted" aria-hidden />;
}

function TaskRow({ task }: { task: AgentTask }) {
  // A running task reads as what the agent is doing now; the others as what they are.
  const label = task.status === "in_progress" ? task.activeForm : task.content;
  return (
    <li data-testid="side-task" data-status={task.status} className="flex items-start gap-2 py-1">
      <span className="flex h-4 shrink-0 items-center">
        <StatusGlyph status={task.status} />
      </span>
      <span className="sr-only">{STATUS_LABEL[task.status]}: </span>
      <span
        data-testid="side-task-text"
        className={cn(
          "min-w-0 text-xs/4 break-words",
          task.status === "completed" && "text-text-muted line-through",
          task.status === "in_progress" && "font-medium text-text",
          task.status === "pending" && "text-text",
        )}
      >
        {label}
      </span>
    </li>
  );
}

const TaskListView = memo(function TaskListView({ list }: { list: TaskList | null }) {
  if (list === null || list.tasks.length === 0) {
    return (
      <div
        data-testid="side-tasks-empty"
        className="flex h-full items-center justify-center p-4 text-center text-xs text-text-muted"
      >
        {TASKS_EMPTY_COPY}
      </div>
    );
  }
  const total = list.tasks.length;
  const pct = Math.round((list.done / total) * 100);
  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 flex-col gap-1.5 px-2 pt-3 pb-2">
        <span data-testid="side-tasks-count" className="text-xs text-text-muted tabular-nums">
          {tasksDoneCopy(list.done, total)}
        </span>
        <div
          data-testid="side-tasks-progress"
          role="progressbar"
          aria-label="Tasks done"
          aria-valuemin={0}
          aria-valuemax={total}
          aria-valuenow={list.done}
          aria-valuetext={tasksDoneCopy(list.done, total)}
          className="h-0.5 w-full overflow-hidden rounded-full bg-surface-2"
        >
          <div
            data-testid="side-tasks-progress-fill"
            className="h-full rounded-full bg-ok transition-[width] duration-(--motion-base) ease-(--motion-easing)"
            style={{ width: `${pct}%` }}
          />
        </div>
      </div>
      <ol aria-label="Tasks" className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {list.tasks.map((task, i) => (
          // A list is re-sent whole and may repeat a task's text: the position is its identity.
          <TaskRow key={i} task={task} />
        ))}
      </ol>
    </div>
  );
});

/** A thread's list, live: shares the thread's folded view (and stream) with its chat panel. */
function ThreadTasks({ threadId }: { threadId: string }) {
  // Only the active tab of an open column is mounted, so the window is what can still hide it: a
  // hidden window lets the stream go (after `STREAM_RELEASE_DELAY_MS`) and catches up when shown.
  const { view } = useThread(threadId, useWindowShown());
  const shown = useRef<TaskList | null>(null);
  const list = useMemo(() => {
    const next = latestTaskList(view);
    // A streamed text delta changes the view, not the list: an equal list keeps the same object.
    if (next?.key !== shown.current?.key) shown.current = next;
    return shown.current;
  }, [view]);
  return <TaskListView list={list} />;
}

export function TasksTab({ chat }: { chat: ActiveChat }) {
  return (
    <div data-testid="side-tasks" className="h-full">
      {/* A draft has no thread yet, so no agent has written anything. */}
      {chat.threadId === null ? (
        <TaskListView list={null} />
      ) : (
        <ThreadTasks threadId={chat.threadId} />
      )}
    </div>
  );
}
