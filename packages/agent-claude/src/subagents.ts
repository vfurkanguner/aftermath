import type { BackgroundShellSignal, SubagentSignal } from "@aftermath/contracts";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

/*
 * The sidebar's subagent lines from the SDK's task lifecycle frames (`task_started`,
 * `task_updated`, `task_notification`). Only top-level subagents (Claude's `Agent` / `Task`
 * launched by the main agent) count: a subagent's own subagents, shells, monitors and ambient
 * housekeeping tasks never get a line. A background subagent's launch tool-result comes back at
 * once ("Async agent launched"), so these frames, not the tool-result, say when it really ends.
 */

/** One subagent task this session has seen, by its task id. */
interface TrackedTask {
  readonly toolCallId: string;
  description: string;
  background: boolean;
  running: boolean;
}

/** The tasks a session has seen (a resumed task keeps its task id, so its line comes back). */
export type TaskTracker = Map<string, TrackedTask>;

export const makeTaskTracker = (): TaskTracker => new Map();

/** The task types that are subagents (the SDK sets `subagent_type` on those too). */
const SUBAGENT_TASK_TYPES: ReadonlySet<string> = new Set(["local_agent", "remote_agent"]);

const signalOf = (taskId: string, task: TrackedTask, state: SubagentSignal["state"]): SubagentSignal => ({
  type: "subagent",
  toolCallId: task.toolCallId,
  taskId,
  description: task.description,
  state,
  background: task.background,
});

const endedState = (status: string, reason: string | undefined): SubagentSignal["state"] | null => {
  if (status === "completed") return "done";
  if (status === "failed" || status === "killed") return "failed";
  // Stopped on purpose (TaskStop, the owner) is not a failure; orphaned by a restart is.
  if (status === "stopped") return reason === "worker_restart" ? "failed" : "done";
  return null;
};

/**
 * The signal one SDK frame carries for a top-level subagent, or null. Updates `tasks`.
 * A frame about a task this session never saw start (a nested one, a shell) is null.
 */
export const subagentSignalOf = (msg: SDKMessage, tasks: TaskTracker): SubagentSignal | null => {
  if (msg.type !== "system") return null;
  switch (msg.subtype) {
    case "task_started": {
      const isAgent =
        (msg.task_type !== undefined && SUBAGENT_TASK_TYPES.has(msg.task_type)) || msg.subagent_type !== undefined;
      if (!isAgent || msg.ambient === true || msg.skip_transcript === true) return null;
      const known = tasks.get(msg.task_id);
      // A nested spawn stays in its parent's group in the chat. A resumed task keeps its parent.
      if (known === undefined && (msg.parent_task_id !== undefined || (msg.spawn_depth ?? 1) > 1)) return null;
      const task: TrackedTask = {
        // A resumed task keeps its first line (its `tool_use_id` is the resuming call's).
        toolCallId: known?.toolCallId ?? msg.tool_use_id ?? msg.task_id,
        description: msg.description !== "" ? msg.description : (known?.description ?? ""),
        // A resumed subagent is always registered in the background.
        background: msg.is_backgrounded === true,
        running: true,
      };
      tasks.set(msg.task_id, task);
      return signalOf(msg.task_id, task, "running");
    }
    case "task_updated": {
      const task = tasks.get(msg.task_id);
      if (task === undefined || !task.running) return null;
      if (msg.patch.description !== undefined && msg.patch.description !== "") task.description = msg.patch.description;
      const ended = msg.patch.status === undefined ? null : endedState(msg.patch.status, undefined);
      if (ended !== null) {
        task.running = false;
        return signalOf(msg.task_id, task, ended);
      }
      if (msg.patch.is_backgrounded === true && !task.background) {
        task.background = true;
        return signalOf(msg.task_id, task, "running");
      }
      return null;
    }
    case "task_notification": {
      const task = tasks.get(msg.task_id);
      if (task === undefined || !task.running) return null;
      const ended = endedState(msg.status, msg.reason);
      if (ended === null) return null;
      task.running = false;
      return signalOf(msg.task_id, task, ended);
    }
    default:
      return null;
  }
};

/**
 * AFT-571: the session's background shells (`Bash` with `run_in_background`: task type
 * `local_bash`, backgrounded), by task id. They keep the session's child alive like a background
 * subagent, but never get a subagent line nor hold a turn.
 */
export type ShellTracker = Map<string, { readonly toolCallId: string; running: boolean }>;

export const makeShellTracker = (): ShellTracker => new Map();

/** The background shell signal one SDK frame carries, or null. Updates `shells`. */
export const shellSignalOf = (msg: SDKMessage, shells: ShellTracker): BackgroundShellSignal | null => {
  if (msg.type !== "system") return null;
  if (msg.subtype === "task_started") {
    if (msg.task_type !== "local_bash" || msg.is_backgrounded !== true || msg.ambient === true) return null;
    const shell = { toolCallId: msg.tool_use_id ?? msg.task_id, running: true };
    shells.set(msg.task_id, shell);
    return { toolCallId: shell.toolCallId, taskId: msg.task_id, state: "running" };
  }
  if (msg.subtype === "task_updated") {
    const shell = shells.get(msg.task_id);
    if (shell === undefined || !shell.running || msg.patch.status === undefined) return null;
    const ended = endedState(msg.patch.status, undefined);
    if (ended === null) return null;
    shell.running = false;
    return { toolCallId: shell.toolCallId, taskId: msg.task_id, state: ended };
  }
  if (msg.subtype === "task_notification") {
    const shell = shells.get(msg.task_id);
    if (shell === undefined || !shell.running) return null;
    const ended = endedState(msg.status, msg.reason);
    if (ended === null) return null;
    shell.running = false;
    return {
      toolCallId: shell.toolCallId,
      taskId: msg.task_id,
      state: ended,
      ...(msg.output_file === "" ? {} : { outputFile: msg.output_file }),
    };
  }
  return null;
};

/** Whether a background shell of the session is still running. */
export const anyShellRunning = (shells: ShellTracker): boolean => {
  for (const shell of shells.values()) if (shell.running) return true;
  return false;
};

/** Whether any subagent of the session is still running. */
export const anyRunning = (tasks: TaskTracker): boolean => {
  for (const task of tasks.values()) if (task.running) return true;
  return false;
};

/** Whether a background subagent of the session is still running. */
export const anyBackgroundRunning = (tasks: TaskTracker): boolean => {
  for (const task of tasks.values()) if (task.running && task.background) return true;
  return false;
};

/**
 * A turn ended: a foreground subagent cannot outlive it (its tool-result already ended its line),
 * so it no longer keeps the session's process alive, whether or not its end frame came.
 */
export const forgetForeground = (tasks: TaskTracker): void => {
  for (const task of tasks.values()) if (task.running && !task.background) task.running = false;
};

/**
 * The session's process ended: every subagent still running died with it. Their `failed`
 * signals, and the tasks marked ended.
 */
export const endAllRunning = (tasks: TaskTracker): ReadonlyArray<SubagentSignal> => {
  const ended: SubagentSignal[] = [];
  for (const [taskId, task] of tasks) {
    if (!task.running) continue;
    task.running = false;
    ended.push(signalOf(taskId, task, "failed"));
  }
  return ended;
};
