import type { PartView, ThreadView } from "./thread-view";

/*
 * The agent's task list (side panels, Tasks), folded from the thread's tool calls in order. Two
 * shapes reach this app from Claude Code (the bundled SDK's `sdk-tools.d.ts` names both):
 * - `TodoWrite` re-sends the WHOLE list on every call (`{ todos: [{ content, status, activeForm }] }`):
 *   each well-formed call replaces the list.
 * - `TaskCreate` (`{ subject, activeForm? }`) adds one pending task and `TaskUpdate`
 *   (`{ taskId, subject?, activeForm?, status? }`, `status: "deleted"` removes it) changes one.
 *   The new task's id is only in the call's result text ("Task #3 created successfully: …"); a
 *   result not read yet (or not readable) falls back to Claude Code's own numbering, 1, 2, 3, …
 *   `TaskGet`/`TaskList` only read, so they change nothing here.
 * Nothing is stored: it is read from the folded view, so it follows the stream as each call
 * arrives, and a replay rebuilds it.
 */

/** The tool whose input is the agent's whole task list. */
export const TODO_WRITE_TOOL = "TodoWrite";
export const TASK_CREATE_TOOL = "TaskCreate";
export const TASK_UPDATE_TOOL = "TaskUpdate";

export type TaskStatus = "pending" | "in_progress" | "completed";

export interface AgentTask {
  readonly content: string;
  readonly status: TaskStatus;
  /** The present-tense line shown while the task runs ("Running the tests"); `content` without one. */
  readonly activeForm: string;
}

export interface TaskList {
  readonly tasks: readonly AgentTask[];
  readonly done: number;
  /** The list's content as one string: equal keys are an unchanged list (a re-render can skip it). */
  readonly key: string;
}

const STATUSES: ReadonlySet<string> = new Set<TaskStatus>(["pending", "in_progress", "completed"]);

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value : null;

const record = (input: unknown): Record<string, unknown> | null =>
  typeof input === "object" && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : null;

/**
 * The tasks of a `TodoWrite` input, `null` when it is not a list: no `todos` array, or a non-empty
 * one none of whose rows is a task (a malformed call never wipes the list shown). A row without
 * text or with an unknown status is left out, never shown as something it is not. `todos: []` is
 * a deliberate clear: an empty list.
 */
export const parseTodos = (input: unknown): AgentTask[] | null => {
  const todos = record(input)?.["todos"];
  if (!Array.isArray(todos)) return null;
  const tasks: AgentTask[] = [];
  for (const todo of todos as unknown[]) {
    const row = record(todo);
    if (row === null) continue;
    const content = text(row["content"]);
    const status = row["status"];
    if (content === null || typeof status !== "string" || !STATUSES.has(status)) continue;
    tasks.push({
      content,
      status: status as TaskStatus,
      activeForm: text(row["activeForm"]) ?? content,
    });
  }
  return todos.length > 0 && tasks.length === 0 ? null : tasks;
};

export const doneCount = (tasks: readonly AgentTask[]): number =>
  tasks.reduce((n, t) => (t.status === "completed" ? n + 1 : n), 0);

/** The task id a `TaskCreate` result names ("Task #3 created…", or a JSON `{ task: { id } }`). */
const createdTaskId = (output: string | null): string | null => {
  if (output === null) return null;
  try {
    const id = record(record(JSON.parse(output))?.["task"])?.["id"];
    if (typeof id === "string" || typeof id === "number") return String(id);
  } catch {
    // Not JSON: the CLI's own sentence.
  }
  return /Task #([\w-]+)/.exec(output)?.[1] ?? null;
};

/**
 * Whether a call writes a task list worth opening the Tasks tab for: a well-formed list with at
 * least one task (a deliberate `todos: []` clears, it opens nothing) or a new task.
 */
export const isTaskListWrite = (name: string, input: unknown): boolean =>
  name === TODO_WRITE_TOOL
    ? (parseTodos(input)?.length ?? 0) > 0
    : name === TASK_CREATE_TOOL && text(record(input)?.["subject"]) !== null;

/** A task as it is followed through the calls: `key` stays the same while its words or state change. */
interface Draft {
  readonly key: number;
  id: string | null;
  content: string;
  status: TaskStatus;
  activeForm: string | null;
}

/** Follows the agent's list call by call. `apply` says whether the call wrote or changed it; `tasks` is null while there is none. */
export const taskTracker = () => {
  let list: Draft[] | null = null;
  let created = 0;
  let keys = 0;
  /** A list sent whole: a task keeps its key by its words, or by its place when only its words changed. */
  const replace = (tasks: readonly AgentTask[]): void => {
    const left: Draft[] = [...(list ?? [])];
    const taken = tasks.map((t) => {
      const i = left.findIndex((d) => d.content === t.content);
      return i === -1 ? undefined : left.splice(i, 1)[0];
    });
    const before = list;
    list = tasks.map((t, i) => {
      const renamed = before !== null && before.length === tasks.length && left.includes(before[i]!) ? before[i] : undefined;
      return { id: null, ...t, key: (taken[i] ?? renamed)?.key ?? ++keys };
    });
  };
  const apply = (part: PartView): boolean => {
    // The main agent's list only: a subagent's own task list never replaces it.
    if (part.kind !== "tool" || part.parent !== undefined) return false;
    if (part.name === TODO_WRITE_TOOL) {
      const tasks = parseTodos(part.input);
      if (tasks === null) return false;
      replace(tasks);
      return true;
    }
    if (part.name === TASK_CREATE_TOOL) {
      const content = text(record(part.input)?.["subject"]);
      if (content === null || part.isError) return false;
      created += 1;
      const id = createdTaskId(part.output) ?? String(created);
      const activeForm = text(record(part.input)?.["activeForm"]);
      (list ??= []).push({ key: ++keys, id, content, status: "pending", activeForm });
      return true;
    }
    if (part.name !== TASK_UPDATE_TOOL || list === null || part.isError) return false;
    const input = record(part.input);
    const taskId = input?.["taskId"];
    const i = list.findIndex((t) => t.id !== null && t.id === String(taskId));
    if (input === null || i === -1) return false;
    const status = input["status"];
    if (status === "deleted") {
      list.splice(i, 1);
      return true;
    }
    const task = list[i]!;
    task.content = text(input["subject"]) ?? task.content;
    task.activeForm = text(input["activeForm"]) ?? task.activeForm;
    if (typeof status === "string" && STATUSES.has(status)) task.status = status as TaskStatus;
    return true;
  };
  return { apply, tasks: (): readonly Readonly<Draft>[] | null => list };
};

/** The thread's task list now, `null` while its agent has written none. */
export const latestTaskList = (view: ThreadView): TaskList | null => {
  const tracker = taskTracker();
  for (const turn of view.turns) for (const part of turn.parts) tracker.apply(part);
  const list = tracker.tasks();
  if (list === null) return null;
  const tasks = list.map((t): AgentTask => ({
    content: t.content,
    status: t.status,
    activeForm: t.activeForm ?? t.content,
  }));
  return {
    tasks,
    done: doneCount(tasks),
    key: tasks.map((t) => `${t.status}\u0000${t.content}\u0000${t.activeForm}`).join("\u0001"),
  };
};
