import { type AgentTask, TASK_CREATE_TOOL, TASK_UPDATE_TOOL, taskTracker, TODO_WRITE_TOOL } from "@/data/task-list";
import type { PartView } from "@/data/thread-view";
import { type PartSegment, roleOf } from "./segments";

/*
 * A turn's own task list with the work under each task: what was done while a task was the one in
 * progress belongs to it, and how long that was is its time.
 */

export interface TaskWork extends AgentTask {
  readonly key: number;
  /** How long it was in progress, its present stretch left out; null when that is not known. */
  readonly spentMs: number | null;
  /** When its present stretch began (the host's clock), while it is in progress. */
  readonly since: number | null;
}

export interface TurnTasks {
  readonly tasks: readonly TaskWork[];
  /** The task each part of the turn was done for (by its place in the turn); undefined before the first one began. */
  readonly ownerOf: (index: number) => number | undefined;
}

const LIST_TOOLS: ReadonlySet<string> = new Set([TODO_WRITE_TOOL, TASK_CREATE_TOOL, TASK_UPDATE_TOOL, "TaskGet", "TaskList"]);

/** The calls that only keep the list: the card is what they say. */
export const isListCall = (part: PartView): boolean => part.kind === "tool" && part.parent === undefined && LIST_TOOLS.has(part.name);

/** The agent's own task list in this turn, null when it wrote none. */
export const turnTasks = (parts: readonly PartView[]): TurnTasks | null => {
  const tracker = taskTracker();
  const owners: (number | undefined)[] = [];
  const spent = new Map<number, number>();
  const since = new Map<number, number | null>();
  let owner: number | undefined;
  for (const part of parts) {
    owners.push(owner);
    if (!tracker.apply(part)) continue;
    const at = part.kind === "tool" ? part.at : undefined;
    const list = tracker.tasks() ?? [];
    const running = new Set(list.flatMap((t) => (t.status === "in_progress" ? [t.key] : [])));
    for (const [key, from] of since) {
      if (running.has(key)) continue;
      since.delete(key);
      if (from !== null && at !== undefined && at >= from) spent.set(key, (spent.get(key) ?? 0) + at - from);
    }
    for (const key of running) {
      if (since.has(key)) continue;
      since.set(key, at ?? null);
      owner = key;
    }
    // Work between two tasks stays with the one before; the one still going takes it back.
    if (owner !== undefined && !running.has(owner)) owner = [...running].at(-1) ?? owner;
  }
  const list = tracker.tasks();
  if (list === null || list.length === 0) return null;
  const known = new Set(list.map((t) => t.key));
  return {
    tasks: list.map((t) => ({ key: t.key, content: t.content, status: t.status, activeForm: t.activeForm ?? t.content, spentMs: spent.get(t.key) ?? null, since: since.get(t.key) ?? null })),
    ownerOf: (index) => {
      const key = owners[index];
      return key !== undefined && known.has(key) ? key : undefined;
    },
  };
};

export interface TaskSegments {
  /** What is drawn where it happened: words, cards, and the work before the first task. */
  readonly rest: readonly PartSegment[];
  readonly of: ReadonlyMap<number, readonly PartSegment[]>;
}

/** The turn's segments, each task's work taken out to go under it. */
export const segmentsByTask = (segments: readonly PartSegment[], plan: TurnTasks): TaskSegments => {
  const rest: PartSegment[] = [];
  const of = new Map<number, PartSegment[]>();
  for (const s of segments) {
    if (s.kind === "part" && isListCall(s.part)) continue;
    const key = roleOf(s) === "work" ? plan.ownerOf(s.index) : undefined;
    if (key === undefined) rest.push(s);
    else of.set(key, [...(of.get(key) ?? []), s]);
  }
  return { rest, of };
};
