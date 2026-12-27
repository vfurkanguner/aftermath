import { type AgentTask, taskTracker } from "@/data/task-list";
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
  /** Whether the part wrote this list: the card says it, so it has no row of its own. */
  readonly wrote: (index: number) => boolean;
}

const LIST_READS: ReadonlySet<string> = new Set(["TaskGet", "TaskList"]);

/** The calls that only read the list: the card shows it. */
const isListRead = (part: PartView): boolean => part.kind === "tool" && part.parent === undefined && LIST_READS.has(part.name);

/** The agent's own task list in this turn, null when it wrote none. */
export const turnTasks = (parts: readonly PartView[]): TurnTasks | null => {
  const tracker = taskTracker();
  const owners: (number | undefined)[] = [];
  const wrote = new Set<number>();
  const spent = new Map<number, number>();
  const since = new Map<number, number | null>();
  let owner: number | undefined;
  for (const [index, part] of parts.entries()) {
    owners.push(owner);
    if (!tracker.apply(part)) continue;
    wrote.add(index);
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
    wrote: (index) => wrote.has(index),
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
    if (s.kind === "part" && (plan.wrote(s.index) || isListRead(s.part))) continue;
    const key = roleOf(s) === "work" ? plan.ownerOf(s.index) : undefined;
    if (key === undefined) rest.push(s);
    else of.set(key, [...(of.get(key) ?? []), s]);
  }
  return { rest, of };
};
