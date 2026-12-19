/*
 * Card dependencies (C1 dispatcher, Task 1): a card may wait on up to `DEPENDS_ON_MAX` other
 * cards of its own project. The dispatcher starts a Todo card only once every card it depends on
 * is satisfied. These are the pure rules; `Cards.setDependsOn` stores the list and
 * `BoardService.setDependsOn` checks it under the project lock.
 */

import type { CardKind } from "@aftermath/contracts";
import { dependencyEdges, goalDependsRefusal } from "./goals.js";

/** `BoardService.setDependsOn` refused the list: `message` is the text to show (or return to an agent). */
export { DependencyInvalid } from "@aftermath/contracts";

/** At most this many dependencies per card. */
export const DEPENDS_ON_MAX = 10;

const TOO_MANY = `A card can depend on at most ${DEPENDS_ON_MAX} cards.`;

/**
 * A `dependsOn` tool argument: card ids separated by commas and/or spaces. Repeats are dropped,
 * order kept; `""` clears the list. More than `DEPENDS_ON_MAX` ids: the error text.
 */
export const parseDependsOn = (raw: string): ReadonlyArray<string> | string => {
  const ids = [...new Set(raw.split(/[\s,]+/).filter((s) => s !== ""))];
  return ids.length > DEPENDS_ON_MAX ? TOO_MANY : ids;
};

/**
 * The loop `cardId` would close if its dependencies became `next` (its current ones in `graph`
 * are ignored), as the path of ids from `cardId` back to itself; null when there is none. A card
 * depending on itself is `[cardId, cardId]`. Loops elsewhere in `graph` that do not pass through
 * `cardId` are not its concern and never hang the walk.
 */
export const findCycle = (
  graph: ReadonlyMap<string, ReadonlyArray<string>>,
  cardId: string,
  next: ReadonlyArray<string>,
): ReadonlyArray<string> | null => {
  const depsOf = (id: string) => (id === cardId ? next : (graph.get(id) ?? []));
  const visited = new Set<string>();
  const walk = (id: string, path: ReadonlyArray<string>): ReadonlyArray<string> | null => {
    for (const dep of depsOf(id)) {
      if (dep === cardId) return [...path, dep];
      if (visited.has(dep)) continue;
      visited.add(dep);
      const found = walk(dep, [...path, dep]);
      if (found !== null) return found;
    }
    return null;
  };
  return walk(cardId, [cardId]);
};

/** Whether two id lists hold the same ids, in any order: the same list again changes nothing. */
export const sameIds = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean => {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((id) => right.has(id));
};

/** The refusal for a loop, the cards named by title. */
export const cycleMessage = (titles: ReadonlyArray<string>): string =>
  `that would make a dependency loop: ${titles.join(" → ")}`;

/**
 * Whether `cardId` (null: a card not made yet, which nothing can depend on) may depend on `ids`,
 * given every card of its project: each id must be one of `cards`, and no loop. Null when it may;
 * else the refusal text. The count is `parseDependsOn`'s to check.
 */
export const checkDependsOn = (p: {
  readonly cardId: string | null;
  readonly ids: ReadonlyArray<string>;
  readonly cards: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly dependsOn: ReadonlyArray<string>;
    readonly kind?: CardKind | null;
    readonly parentId?: string | null;
  }>;
  /**
   * Goals: the card's own kind and goal when it is not one of `cards` yet (a create); else they
   * are read from `cards`. A goal's card depends only on its siblings or on cards with no goal.
   */
  readonly self?: { readonly kind: CardKind | null; readonly parentId: string | null };
}): string | null => {
  if (p.ids.length > DEPENDS_ON_MAX) return TOO_MANY;
  const byId = new Map(p.cards.map((c) => [c.id, c] as const));
  const missing = p.ids.filter((id) => !byId.has(id) && id !== p.cardId);
  if (missing.length > 0) return `No card with id ${missing.join(", ")} on this project's board.`;
  const own = p.cardId === null ? undefined : byId.get(p.cardId);
  const self = p.self ?? { kind: own?.kind ?? null, parentId: own?.parentId ?? null };
  const goalRefusal = goalDependsRefusal({ self, ids: p.ids, byId });
  if (goalRefusal !== null) return goalRefusal;
  if (p.cardId === null) return null;
  const cardId = p.cardId;
  // AFT-606: goals take part (a goal waits on its cards, a goal's card on its goal's list), with
  // this card's new list in place.
  const graph = dependencyEdges(p.cards.map((c) => (c.id === cardId ? { ...c, dependsOn: p.ids } : c)));
  const cycle = findCycle(graph, cardId, graph.get(cardId) ?? p.ids) ?? loopReachedFrom(graph, cardId);
  if (cycle === null) return null;
  return cycleMessage(cycle.map((id) => byId.get(id)?.title ?? id));
};

/**
 * A loop reachable from `start` that need not pass through it (a goal's new list closes a loop
 * through one of its cards), as a path ending where it began; null when there is none.
 */
export const loopReachedFrom = (graph: ReadonlyMap<string, ReadonlyArray<string>>, start: string): ReadonlyArray<string> | null => {
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const visit = (id: string): ReadonlyArray<string> | null => {
    const s = state.get(id);
    if (s === 2) return null;
    if (s === 1) return [...stack.slice(stack.indexOf(id)), id];
    state.set(id, 1);
    stack.push(id);
    for (const next of graph.get(id) ?? []) {
      const found = visit(next);
      if (found !== null) return found;
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };
  return visit(start);
};
