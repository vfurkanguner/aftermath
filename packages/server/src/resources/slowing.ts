import type { ResourceGroup, SlowingWork } from "@aftermath/contracts";
import type { MachinePressureKind } from "../kanban/machine-load.js";

/*
 * Whose work slows this machine (the composer's "This Mac is busy"). A machine under pressure is
 * only put down to agents when they and their test runs make up a fair part of it: a Mac that is
 * slow because of something else is never blamed on them, since moving them would not help.
 */

/** The part of all CPUs the agents' work takes before a high load is theirs. */
export const SLOWING_CPU_SHARE = 0.5;
/** The part of the memory it holds before memory pressure is theirs. RSS leaves out what macOS compressed, so this is on the low side. */
export const SLOWING_MEMORY_SHARE = 0.25;
/** Work that is less than this part of the agents' own sum is not named. */
const NAMED_SHARE = 0.05;

export const slowingWork = (of: {
  readonly pressure: MachinePressureKind | null;
  readonly groups: ReadonlyArray<ResourceGroup>;
  readonly totalMemBytes: number;
  readonly cpus: number;
  /** The thread a thread's work counts for: a subagent chat's is its parent's. */
  readonly rootOf: (threadId: string) => string;
}): ReadonlyArray<SlowingWork> => {
  if (of.pressure === null) return [];
  const cpu = of.pressure === "load";
  const size = (g: ResourceGroup): number => (cpu ? g.cpu : g.rssBytes);
  const whole = cpu ? of.cpus * 100 : of.totalMemBytes;
  const work = of.groups.filter((g) => (g.kind === "agent" || g.kind === "test") && (g.threadId !== null || g.cardId !== null));
  const sum = work.reduce((n, g) => n + size(g), 0);
  if (whole <= 0 || sum < whole * (cpu ? SLOWING_CPU_SHARE : SLOWING_MEMORY_SHARE)) return [];
  // A card's run, its helpers and its test runs are one piece of work, and so are a thread and its helpers.
  const pieces = new Map<string, { readonly work: SlowingWork; size: number }>();
  for (const g of work) {
    const threadId = g.threadId === null ? null : of.rootOf(g.threadId);
    const key = g.cardId ?? threadId ?? "";
    const known = pieces.get(key);
    if (known === undefined) pieces.set(key, { work: { threadId: g.cardId === null ? threadId : null, cardId: g.cardId }, size: size(g) });
    else known.size += size(g);
  }
  return [...pieces.values()].filter((p) => p.size >= sum * NAMED_SHARE).map((p) => p.work);
};
