import type { Thread } from "@aftermath/contracts";
import { doneCount, latestTaskList, parseTodos, TODO_WRITE_TOOL } from "@/data/task-list";
import type { PartView, ThreadView, TurnView } from "@/data/thread-view";
import { askWords } from "./approval-copy";
import type { PartSegment } from "./segments";
import { activityLabel } from "./step-line";
import { spentTime, stringField, type ToolPart } from "./steps";
import { plainText } from "./turn-rail/preview-text";

/*
 * The threads a turn handed work to, as rows: its subagents (steps of its own stream) and the
 * threads that hang under this one. Every word comes from what they did or said.
 */

export type SubThreadState = "running" | "needs-you" | "queued" | "done" | "failed" | "stopped";

export interface SubThreadRow {
  readonly state: SubThreadState;
  /** What it is doing, waits for, or ended on; null when it said nothing. */
  readonly note: string | null;
  /** How far along its own task list it is; null without one. */
  readonly progress: { readonly done: number; readonly total: number } | null;
  readonly startedAt: number | null;
}

export type SubagentSegment = Extract<PartSegment, { kind: "subagent" }>;

const SETTLED: ReadonlySet<SubThreadState> = new Set(["done", "failed", "stopped"]);
export const isSettled = (state: SubThreadState): boolean => SETTLED.has(state);

const NOTE_MAX = 160;
/** The first line of a reply or a report, without its Markdown. */
export const firstLine = (text: string): string | null => {
  for (const raw of text.split("\n")) {
    const line = plainText(raw);
    if (line !== "") return line.length > NOTE_MAX ? `${line.slice(0, NOTE_MAX - 1)}…` : line;
  }
  return null;
};

export const subagentTitle = (part: ToolPart): string => stringField(part, "description") ?? "Subagent";

export const subagentState = (part: ToolPart, turnOpen: boolean): SubThreadState =>
  part.output === null ? (turnOpen ? "running" : "stopped") : part.isError ? "failed" : "done";

export const subagentRow = (part: ToolPart, own: readonly PartView[], turnOpen: boolean): SubThreadRow => {
  const state = subagentState(part, turnOpen);
  const write = own.findLast((p) => p.kind === "tool" && p.name === TODO_WRITE_TOOL);
  const tasks = write?.kind === "tool" ? parseTodos(write.input) : null;
  const now = tasks?.find((t) => t.status === "in_progress")?.activeForm;
  return {
    state,
    note: state === "running" ? (own.length === 0 ? "Starting" : (now ?? activityLabel(own))) : part.output === null ? null : firstLine(part.output),
    progress: state !== "running" || tasks === null || tasks.length === 0 ? null : { done: doneCount(tasks), total: tasks.length },
    startedAt: part.at ?? null,
  };
};

/** Who waits for the owner, and for what: the oldest open request of the thread. */
export interface SubThreadAsk {
  readonly requestId: string;
  readonly toolName: string;
  readonly title: string;
  readonly line: string | null;
}

export const askOf = (view: ThreadView): SubThreadAsk | null => {
  const turn = view.turns.at(-1);
  const open = turn?.state === "running" ? turn.parts.find((p) => p.kind === "approval" && p.decision === null) : undefined;
  if (open?.kind !== "approval") return null;
  const words = askWords(open);
  return { requestId: open.requestId, toolName: open.toolName, title: words.title, line: words.line };
};

const lastWords = (turn: TurnView | undefined): string | null => {
  const text = turn?.parts.findLast((p) => p.kind === "text" && p.parent === undefined && p.text.trim() !== "");
  return text?.kind === "text" ? firstLine(text.text) : null;
};

export const childRow = (thread: Pick<Thread, "status" | "lastSeq" | "card">, view: ThreadView): SubThreadRow => {
  const turn = view.turns.at(-1);
  const startedAt = turn?.startedAt ?? null;
  if (thread.status === "awaiting-approval") return { state: "needs-you", note: null, progress: null, startedAt };
  if (thread.status !== "idle") {
    const list = latestTaskList({ ...view, turns: view.turns.slice(-1) });
    const tasks = list?.tasks ?? [];
    return {
      state: "running",
      note: tasks.find((t) => t.status === "in_progress")?.activeForm ?? (turn === undefined ? null : activityLabel(turn.parts)),
      progress: tasks.length === 0 ? null : { done: doneCount(tasks), total: tasks.length },
      startedAt,
    };
  }
  const place = thread.card?.queuePosition;
  if (thread.lastSeq === 0 || typeof place === "number") {
    return { state: "queued", note: typeof place === "number" ? `Number ${place} in the queue` : "Not started yet", progress: null, startedAt };
  }
  const state = turn?.state === "failed" ? "failed" : turn?.state === "interrupted" ? "stopped" : "done";
  return { state, note: state === "failed" ? (turn?.error == null ? null : firstLine(turn.error)) : lastWords(turn), progress: null, startedAt };
};

/** "3 threads, all done in 4m 02s": the fold over threads that all ended. */
export const settledText = (states: readonly SubThreadState[], ms: number | null): string => {
  const n = states.length;
  const threads = `${n} ${n === 1 ? "thread" : "threads"}`;
  const done = states.filter((s) => s === "done").length;
  if (done < n) return `${threads}, ${done} done`;
  return `${threads}, ${n === 1 ? "done" : "all done"}${ms === null ? "" : ` in ${spentTime(ms)}`}`;
};

/** From the first subagent's start to the last one's end; null when either is unknown. */
export const spanOf = (parts: readonly ToolPart[]): number | null => {
  const [from, to] = [parts.map((p) => p.at), parts.map((p) => p.endedAt)];
  if (parts.length === 0 || from.includes(undefined) || to.includes(undefined)) return null;
  return Math.max(...(to as number[])) - Math.min(...(from as number[]));
};
