import {
  type Glance,
  GLANCE_CHOICE_MAX,
  GLANCE_CHOICES_MAX,
  GLANCE_LINE_MAX,
  GLANCE_STATES,
  GLANCE_THREADS_MAX,
  GLANCE_TITLE_MAX,
  GLANCE_VERSION,
  type GlanceThread,
  PLAN_TOOL,
  QUESTION_TOOL,
} from "@aftermath/contracts";
import { waitingWords } from "../chat/waiting.js";

/*
 * What runs now, kept from the chat service's activity (in memory: a restart ends every turn, so an
 * empty list is the truth then). `rowsFor` is what one phone may see of it.
 */

/** A thread that ended stays this long, below what still runs. */
export const ENDED_SHOWN_MS = 4 * 60 * 60_000;
/** Ended threads remembered. */
const ENDED_MAX = 20;

interface Ask {
  readonly requestId: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly at: number;
}
export interface GlanceRow {
  readonly threadId: string;
  readonly turnId: string;
  readonly startedAt: number;
  readonly asks: ReadonlyArray<Ask>;
  readonly ended: { readonly at: number; readonly failed: boolean; readonly line: string; readonly files: number } | null;
  readonly step: GlanceThread["step"] | null;
}

/** Who a thread is for, and its name. */
export interface GlanceInfo {
  readonly title: string;
  readonly cardId: string | undefined;
}

const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

interface Question {
  readonly question: string;
  readonly labels: ReadonlyArray<string>;
}
/** A question with one answer to pick; null for several questions, or several answers. */
export const singleQuestion = (toolName: string, input: unknown): Question | null => {
  if (toolName !== QUESTION_TOOL || typeof input !== "object" || input === null) return null;
  const questions = (input as { questions?: unknown }).questions;
  if (!Array.isArray(questions) || questions.length !== 1) return null;
  const { question, options, multiSelect } = (questions[0] ?? {}) as { question?: unknown; options?: unknown; multiSelect?: unknown };
  if (typeof question !== "string" || multiSelect === true || !Array.isArray(options)) return null;
  const labels = options.map((o) => (o as { label?: unknown } | null)?.label).filter((l): l is string => typeof l === "string" && l !== "");
  return labels.length === options.length && labels.length > 0 ? { question, labels } : null;
};

/** The answers short and few enough for buttons. */
const choicesOf = (ask: Ask): ReadonlyArray<string> | null => {
  const labels = singleQuestion(ask.toolName, ask.input)?.labels ?? [];
  return labels.length >= 2 && labels.length <= GLANCE_CHOICES_MAX && labels.every((l) => l.length <= GLANCE_CHOICE_MAX) ? labels : null;
};

const threadOf = (row: GlanceRow, info: GlanceInfo): GlanceThread => {
  const base = { id: row.threadId, title: cut(info.title, GLANCE_TITLE_MAX) };
  if (row.ended !== null) {
    return { ...base, state: row.ended.failed ? "failed" : "done", since: row.ended.at, line: cut(row.ended.line, GLANCE_LINE_MAX), ...(row.ended.files > 0 ? { files: row.ended.files } : {}), ...(row.ended.failed ? { turnId: row.turnId } : {}) };
  }
  const step = row.step === null ? {} : { step: row.step };
  const ask = row.asks[0];
  if (ask === undefined) return { ...base, state: "working", since: row.startedAt, ...step };
  const choices = choicesOf(ask);
  // A plan is read first, and a question with more to it is answered in the app.
  const answerable = choices !== null || (ask.toolName !== QUESTION_TOOL && ask.toolName !== PLAN_TOOL);
  return {
    ...base,
    state: "needs",
    since: ask.at,
    line: cut(waitingWords(ask.toolName, ask.input).text, GLANCE_LINE_MAX),
    ...step,
    ...(answerable ? { ask: { requestId: ask.requestId, ...(choices === null ? {} : { choices }) } } : {}),
  };
};

export const glanceOf = (host: { readonly hostId: string; readonly hostName: string }, rows: ReadonlyArray<readonly [GlanceRow, GlanceInfo]>, now: number): Glance => {
  const threads = rows
    .filter(([row]) => row.ended === null || now - row.ended.at < ENDED_SHOWN_MS)
    .map(([row, info]) => threadOf(row, info))
    .sort((a, b) => {
      const by = (t: GlanceThread) => (t.state === "done" || t.state === "failed" ? GLANCE_STATES.length : GLANCE_STATES.indexOf(t.state));
      return by(a) - by(b) || b.since - a.since;
    });
  const count = (state: GlanceThread["state"]) => threads.filter((t) => t.state === state).length;
  return { v: GLANCE_VERSION, hostId: host.hostId, hostName: host.hostName, at: now, threads: threads.slice(0, GLANCE_THREADS_MAX), working: count("working"), needs: count("needs") };
};

const minutes = (ms: number): string => (ms < 60_000 ? "under a minute" : ms < 60 * 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / (60 * 60_000))} h`);
export const doneLine = (tookMs: number, files: number): string => `Done in ${minutes(tookMs)}${files === 0 ? "" : `, ${files} ${files === 1 ? "file" : "files"} changed`}`;
export const FAILED_LINE = "It stopped before it was done";

export const makeGlanceRows = () => {
  const rows = new Map<string, GlanceRow>();
  const set = (threadId: string, change: (row: GlanceRow) => GlanceRow): void => {
    const row = rows.get(threadId);
    if (row !== undefined) rows.set(threadId, change(row));
  };
  return {
    started: (threadId: string, turnId: string, at: number): void => {
      rows.set(threadId, { threadId, turnId, startedAt: at, asks: [], ended: null, step: null });
    },
    asked: (threadId: string, ask: Ask): void => set(threadId, (row) => ({ ...row, asks: [...row.asks, ask] })),
    answered: (threadId: string, requestId: string): void => set(threadId, (row) => ({ ...row, asks: row.asks.filter((a) => a.requestId !== requestId) })),
    /** `line` null: the owner stopped it, which is no news. */
    ended: (threadId: string, turnId: string, at: number, failed: boolean, line: string | null, files = 0): void => {
      if (rows.get(threadId)?.turnId !== turnId) return;
      if (line === null) rows.delete(threadId);
      else set(threadId, (row) => ({ ...row, asks: [], ended: { at, failed, line, files } }));
      const over = [...rows.values()].filter((r) => r.ended !== null).sort((a, b) => b.ended!.at - a.ended!.at);
      for (const old of over.slice(ENDED_MAX)) rows.delete(old.threadId);
    },
    stepped: (threadId: string, turnId: string, step: GlanceRow["step"]): void => {
      if (rows.get(threadId)?.turnId === turnId) set(threadId, (row) => ({ ...row, step }));
    },
    all: (): ReadonlyArray<GlanceRow> => [...rows.values()],
    get: (threadId: string): GlanceRow | undefined => rows.get(threadId),
  };
};
export type GlanceRows = ReturnType<typeof makeGlanceRows>;

/** A turn's tool calls, oldest first, `done`: it has its result. */
export interface CallSoFar {
  readonly name: string;
  readonly input: unknown;
  readonly done: boolean;
}
/** The tools `stepOf` reads. */
export const STEP_TOOLS: ReadonlyArray<string> = ["TodoWrite", "TaskCreate", "TaskUpdate", "Task", "Agent"];
/** How far a turn is, from its own task list, else from the threads it handed work to. */
export const stepOf = (calls: ReadonlyArray<CallSoFar>): NonNullable<GlanceRow["step"]> | null => {
  const field = (input: unknown, key: string): unknown => (typeof input === "object" && input !== null ? (input as Record<string, unknown>)[key] : undefined);
  const todos = field(calls.findLast((c) => c.name === "TodoWrite")?.input, "todos");
  if (Array.isArray(todos) && todos.length > 1) return { done: todos.filter((t) => field(t, "status") === "completed").length, of: todos.length, unit: "step" };
  const made = calls.filter((c) => c.name === "TaskCreate").length;
  if (made > 1) {
    const finished = new Set(calls.filter((c) => c.name === "TaskUpdate" && field(c.input, "status") === "completed").map((c) => String(field(c.input, "taskId"))));
    return { done: Math.min(finished.size, made), of: made, unit: "step" };
  }
  const threads = calls.filter((c) => c.name === "Task" || c.name === "Agent");
  return threads.length > 1 ? { done: threads.filter((c) => c.done).length, of: threads.length, unit: "thread" } : null;
};
