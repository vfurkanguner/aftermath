import type { ThreadView } from "./thread-view";

/*
 * The agent's task list (side panels, Tasks): Claude Code's `TodoWrite` re-sends the WHOLE list on
 * every call (`{ todos: [{ content, status, activeForm }] }`), so a thread's list is the input of
 * its latest well-formed `TodoWrite` call. Nothing is stored: it is read from the folded view, so
 * it follows the stream as each call arrives, and a replay rebuilds it.
 */

/** The tool whose input is the agent's whole task list. */
export const TODO_WRITE_TOOL = "TodoWrite";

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
  /** The call that wrote it: a new call is a new list, even with the same tasks. */
  readonly toolCallId: string;
}

const STATUSES: ReadonlySet<string> = new Set<TaskStatus>(["pending", "in_progress", "completed"]);

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value : null;

/**
 * The tasks of a `TodoWrite` input, `null` when it is not one (no `todos` array). A row without
 * text or with an unknown status is left out, never shown as something it is not.
 */
export const parseTodos = (input: unknown): AgentTask[] | null => {
  if (typeof input !== "object" || input === null) return null;
  const todos = (input as Record<string, unknown>)["todos"];
  if (!Array.isArray(todos)) return null;
  const tasks: AgentTask[] = [];
  for (const todo of todos as unknown[]) {
    if (typeof todo !== "object" || todo === null) continue;
    const row = todo as Record<string, unknown>;
    const content = text(row["content"]);
    const status = row["status"];
    if (content === null || typeof status !== "string" || !STATUSES.has(status)) continue;
    tasks.push({
      content,
      status: status as TaskStatus,
      activeForm: text(row["activeForm"]) ?? content,
    });
  }
  return tasks;
};

export const doneCount = (tasks: readonly AgentTask[]): number =>
  tasks.reduce((n, t) => (t.status === "completed" ? n + 1 : n), 0);

/** The thread's latest task list, `null` while its agent has written none. Scans from the end. */
export const latestTaskList = (view: ThreadView): TaskList | null => {
  for (let i = view.turns.length - 1; i >= 0; i -= 1) {
    const parts = view.turns[i]!.parts;
    for (let j = parts.length - 1; j >= 0; j -= 1) {
      const part = parts[j]!;
      if (part.kind !== "tool" || part.name !== TODO_WRITE_TOOL) continue;
      const tasks = parseTodos(part.input);
      if (tasks !== null) return { tasks, done: doneCount(tasks), toolCallId: part.toolCallId };
    }
  }
  return null;
};

/**
 * The id of a `TodoWrite` call of a turn still running, `null` for none: the agent writing a list
 * NOW (a replayed old list opens nothing). Only the last turn can run.
 */
export const liveTaskWrite = (view: ThreadView): string | null => {
  const turn = view.turns.at(-1);
  if (turn === undefined || turn.state !== "running") return null;
  const part = turn.parts.findLast(
    (p) => p.kind === "tool" && p.name === TODO_WRITE_TOOL && parseTodos(p.input) !== null,
  );
  return part?.kind === "tool" ? part.toolCallId : null;
};
