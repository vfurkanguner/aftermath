import { type CardAttention, type CardKind, type CardPriority, DEFAULT_CARD_PRIORITY, priorityIndex } from "@aftermath/contracts";
import { agedPriority } from "./card-fields.js";

/*
 * The dispatcher's picker: which Todo cards start now, and why every other Todo card waits.
 *
 * Pure — the engine gathers settings, the DB rows, git reachability (`Reachability`) and account
 * status outside the project lock, calls `pickNext`, then starts each pick under the lock after
 * re-checking it (`KanbanEngineShape.dispatch`).
 */

/**
 * 2026-12-08: whether the dispatcher may pull this card from To do. A follow-up card
 * (`kind: "follow-up"`) never is, even when moved into To do: the weekly batch collects it. The
 * weekly card itself (`follow-up-batch`) is. Goals (2026-12-11): a goal never is either (it holds
 * no code; it is kept in Backlog, so this only guards against a stray row). Goals 4: a goal's
 * follow-up child (a follow-up card with a goal) is an ordinary child: pulled once its
 * dependencies (the goal's other open cards) are done.
 *
 * AFT-606: a loose follow-up in To do that an open card waits on (`wanted`, see `waitedOnIds`) is
 * pulled like an ordinary card: otherwise the chain behind it stopped with nothing running and no
 * badge (broworks, 2026-12-19).
 */
export const autoPullable = (
  card: {
    readonly column: string;
    readonly kind?: CardKind | null | undefined;
    readonly parentId?: string | null | undefined;
  },
  wanted = false,
): boolean => card.column === "todo" && (wanted || !looseFollowUp(card)) && card.kind !== "goal";

/** A follow-up card the weekly batch collects: one with no goal. */
const looseFollowUp = (card: { readonly kind?: CardKind | null | undefined; readonly parentId?: string | null | undefined }): boolean =>
  card.kind === "follow-up" && (card.parentId ?? null) === null;

/**
 * AFT-606: the ids some open card waits on: named in the `dependsOn` of a card that is neither
 * Done nor archived. A loose follow-up among them is pulled (`autoPullable`).
 */
export const waitedOnIds = (
  cards: ReadonlyArray<{ readonly column: string; readonly attention: string | null; readonly dependsOn: ReadonlyArray<string> }>,
): ReadonlySet<string> => {
  const out = new Set<string>();
  for (const c of cards) {
    if (c.column === "done" || (c.column === "backlog" && c.attention === "cancelled")) continue;
    for (const dep of c.dependsOn) out.add(dep);
  }
  return out;
};

/** `CardRow.nonOwnerAuthor` for a non-owner whose account is not known (never expected): still a non-owner. */
export const UNKNOWN_NON_OWNER = "remote";

/** The `nonOwnerAuthor` a remote non-owner's write records: their account. */
export const nonOwnerAuthorOf = (actor: { readonly accountId: string } | undefined): string =>
  actor?.accountId ?? UNKNOWN_NON_OWNER;

/**
 * Who a dispatched run is started as (owner ruling "only me"): this Mac for a card only the owner
 * wrote; the non-owner who last wrote its prompt otherwise (`remote-non-owner`: forced sandbox,
 * asking, only they or the owner answer its asks), exactly as if they had moved it themselves.
 */
export const dispatchCaller = (
  nonOwnerAuthor: string | null,
): { readonly caller: "local" | "remote-non-owner"; readonly starterAccountId: string | undefined } =>
  nonOwnerAuthor === null
    ? { caller: "local", starterAccountId: undefined }
    : { caller: "remote-non-owner", starterAccountId: nonOwnerAuthor === UNKNOWN_NON_OWNER ? undefined : nonOwnerAuthor };

/** `Reachability.refresh` runs git at most this often per project while nothing it depends on changed. */
export const REFRESH_MIN_INTERVAL_MS = 10_000;

/** When a project's reachability was last refreshed, and for which dependency picture. */
export interface RefreshStamp {
  readonly atMs: number;
  readonly key: string;
}

/**
 * The dependency picture a refresh answers for: every Todo card's dependency list, and the column of
 * every card they name. A dependency changing column (Done, or out of it), a new dependent, or an
 * edited list changes it; a run ending elsewhere does not.
 */
export const reachabilityKey = (
  todo: ReadonlyArray<{ readonly id: string; readonly dependsOn: ReadonlyArray<string> }>,
  cards: ReadonlyArray<{ readonly id: string; readonly column: string }>,
): string => {
  const columnOf = new Map(cards.map((c) => [c.id, c.column]));
  const parts: string[] = [];
  for (const t of todo) {
    if (t.dependsOn.length === 0) continue;
    parts.push(`${t.id}<${t.dependsOn.map((d) => `${d}=${columnOf.get(d) ?? "gone"}`).join(",")}`);
  }
  return parts.sort().join(";");
};

/** Refresh when never done, when the picture changed, or once `REFRESH_MIN_INTERVAL_MS` passed (merges outside Aftermath). */
export const refreshDue = (last: RefreshStamp | undefined, key: string, nowMs: number): boolean =>
  last === undefined || last.key !== key || nowMs - last.atMs >= REFRESH_MIN_INTERVAL_MS;

/** What `startStillAllowed` re-reads under the project lock (all in memory or one row). */
export interface StartCheck {
  /** The card as read under the lock; null when it is gone. */
  readonly card: {
    readonly id: string;
    readonly projectId: string;
    readonly column: string;
    readonly attention: CardAttention | null;
    readonly dependsOn: ReadonlyArray<string>;
    readonly kind?: CardKind | null | undefined;
  } | null;
  readonly projectId: string;
  /** The card's `dependsOn` as the picker saw it. */
  readonly pickedDependsOn: ReadonlyArray<string>;
  readonly held: boolean;
  readonly hasLiveRun: boolean;
  readonly slotFree: boolean;
  readonly autoPull: boolean;
  /** P7b: the project's first Started column has room (its WIP limit); absent: no limit. */
  readonly wipFree?: boolean;
  /** `Reachability.satisfied`: the last refresh's answer. */
  readonly satisfied: (cardId: string, depId: string) => boolean;
  /** Board Workflow v2.1: true when a single-parent Todo card may start stacked on its parent in Verify/Review. */
  readonly canStack?: (cardId: string, depId: string) => boolean;
  /** AFT-606: an open card waits on this card (`waitedOnIds`): a loose follow-up is pulled. */
  readonly wanted?: boolean;
}

const sameList = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((id, i) => id === b[i]);

/**
 * Whether a pick may still start, re-checked under the project lock just before the start: the
 * card is still in this project's Todo, needs no attention, is not held, has no live run, a slot is
 * free, auto-pull is still on, its dependencies are the ones the picker saw (an edit since then
 * waits for the next pass) and every one of them is still satisfied.
 */
export const startStillAllowed = (c: StartCheck): boolean => {
  const card = c.card;
  if (card === null || card.projectId !== c.projectId || !autoPullable(card, c.wanted === true) || card.attention !== null) return false;
  if (c.held || c.hasLiveRun || !c.slotFree || !c.autoPull || c.wipFree === false) return false;
  if (!sameList(card.dependsOn, c.pickedDependsOn)) return false;
  const singleDep = card.dependsOn.length === 1;
  return card.dependsOn.every((dep) => c.satisfied(card.id, dep) || (singleDep && c.canStack?.(card.id, dep) === true));
};

/** Why a Todo card is not being started. Mirrors `BoardCard.todoWaiting` in contracts. */
export type TodoWaiting =
  | {
      readonly kind: "dependency";
      /** `done`: the dependency is Done but its code is not found where this card starts. */
      readonly on: ReadonlyArray<{ readonly id: string; readonly title: string; readonly done: boolean }>;
    }
  | { readonly kind: "rate-limit"; readonly resetsAt: string }
  | { readonly kind: "login" }
  | { readonly kind: "attention" }
  /**
   * AFT-564: `ready`: the card has dependencies and every one is met (and it needs nothing of the
   * owner): it would start now with auto-pull on, so the board offers its start.
   */
  | { readonly kind: "auto-pull-off"; readonly ready?: true }
  | { readonly kind: "depth" }
  | { readonly kind: "follow-up" };

/**
 * A card's `BoardCard.todoWaiting`: null outside To do; a follow-up card (never auto-pulled, the
 * weekly batch collects it) says so, so it never sits in To do with no reason, unless an open card
 * waits on it (`wanted`, AFT-606: it is pulled like any card); auto-pull off; else the picker's
 * last answer (`live`).
 */
export const todoWaitingFor = (
  card: { readonly column: string; readonly kind?: CardKind | null | undefined; readonly parentId?: string | null | undefined },
  autoPull: boolean,
  live: () => TodoWaiting | null,
  wanted = false,
): TodoWaiting | null => {
  if (card.column !== "todo") return null;
  if (looseFollowUp(card) && !wanted) return { kind: "follow-up" };
  if (autoPull) return live();
  // AFT-564: the last pass may have found the card ready (its dependencies met) while auto-pull is off.
  const last = live();
  return last?.kind === "auto-pull-off" ? last : { kind: "auto-pull-off" };
};

/**
 * AFT-564: whether a Todo card of an auto-pull-off project would start now: it has dependencies,
 * every one is met, and it needs nothing of the owner (no attention, not over the depth limit).
 * A card with no dependencies gets no hint (it would sit on every Todo card).
 */
export const readyWhileOff = (todo: DispatchTodo, satisfied: (cardId: string, depId: string) => boolean): boolean =>
  todo.attention === null && !todo.overDepth && todo.dependsOn.length > 0 && todo.dependsOn.every((dep) => satisfied(todo.id, dep));

export type AccountBlock = { readonly kind: "login" } | { readonly kind: "rate-limit"; readonly resetsAt: string };

export interface DispatchTodo {
  readonly id: string;
  readonly title: string;
  readonly attention: CardAttention | null;
  readonly accountId: string;
  readonly dependsOn: ReadonlyArray<string>;
  /** Created by an agent run already at the `agentRunDepth` limit. */
  readonly overDepth: boolean;
  /** Card fields: the card's priority (absent: Medium) and when it last entered To do (aging). */
  readonly priority?: CardPriority | undefined;
  readonly waitingSinceMs?: number | null | undefined;
}

/** The priority a To do card is picked by: its own, raised one level after `PRIORITY_AGING_MS`. */
export const pickPriority = (todo: Pick<DispatchTodo, "priority" | "waitingSinceMs">, nowMs: number): CardPriority =>
  agedPriority(todo.priority ?? DEFAULT_CARD_PRIORITY, todo.waitingSinceMs ?? null, nowMs);

export interface DispatchProject {
  readonly id: string;
  readonly autoPull: boolean;
  /**
   * P7b: at most this many starts for the project this pass (its first Started column's WIP limit
   * less the cards there, `dispatchCapacity`); absent: no limit.
   */
  readonly capacity?: number | undefined;
  /** Epoch ms of this project's last dispatched start; null = never (counts as longest idle). */
  readonly lastDispatchedAt: number | null;
  /** The project's Todo cards, in rank order. */
  readonly todo: ReadonlyArray<DispatchTodo>;
}

export interface DispatchInput {
  readonly freeSlots: number;
  readonly nowMs: number;
  readonly projects: ReadonlyArray<DispatchProject>;
  readonly satisfied: (cardId: string, depId: string) => boolean;
  /** Board Workflow v2.1: true when a single-parent Todo card may start stacked on its parent in Verify/Review. */
  readonly canStack?: (cardId: string, depId: string) => boolean;
  readonly titleOf: (cardId: string) => string;
  /** Whether the card is in Done (a dependency there is unmet only because its code is not found). */
  readonly isDone: (cardId: string) => boolean;
  readonly accountBlock: (accountId: string) => AccountBlock | null;
}

export interface DispatchPick {
  /** Card ids to start, in order. Never longer than `freeSlots`. */
  readonly start: ReadonlyArray<string>;
  /** Todo cards that cannot start, with the reason. Cards that could start but got no slot are absent. */
  readonly waiting: ReadonlyMap<string, TodoWaiting>;
}

/** A rate limit blocks while `resetsAt` is in the future; an unreadable `resetsAt` blocks too. */
const accountWaiting = (block: AccountBlock | null, nowMs: number): TodoWaiting | null => {
  if (block === null) return null;
  if (block.kind === "login") return { kind: "login" };
  const resetsMs = Date.parse(block.resetsAt);
  if (Number.isNaN(resetsMs) || resetsMs > nowMs) return { kind: "rate-limit", resetsAt: block.resetsAt };
  return null;
};

/**
 * Why `todo` cannot start, or null if it can. One reason wins, in order: attention (needs the
 * owner), depth, dependency, then the account (login / rate limit).
 */
const waitingFor = (todo: DispatchTodo, input: DispatchInput): TodoWaiting | null => {
  if (todo.attention !== null) return { kind: "attention" };
  if (todo.overDepth) return { kind: "depth" };
  const singleDep = todo.dependsOn.length === 1;
  const unmet = todo.dependsOn.filter(
    (dep) => !input.satisfied(todo.id, dep) && !(singleDep && input.canStack?.(todo.id, dep) === true),
  );
  if (unmet.length > 0) return { kind: "dependency", on: unmet.map((id) => ({ id, title: input.titleOf(id), done: input.isDone(id) })) };
  return accountWaiting(input.accountBlock(todo.accountId), input.nowMs);
};

/**
 * Picks the Todo cards to start. Card fields: by priority first (`pickPriority`, aging included),
 * then within a project rank order. Among the projects whose next ready card has the best priority
 * left, turns — the project that took the fewest picks this pass, then the one dispatched longest
 * ago (never = longest), ties in input order — one card per turn until the slots run out or
 * nothing is left to start. With equal priorities this is the plain round-robin across projects.
 */
export const pickNext = (input: DispatchInput): DispatchPick => {
  const waiting = new Map<string, TodoWaiting>();
  const queues: Array<{
    readonly order: number;
    readonly lastDispatchedAt: number | null;
    readonly ready: Array<{ readonly id: string; readonly priority: number }>;
    taken: number;
    readonly capacity: number;
  }> = [];

  input.projects.forEach((project, order) => {
    if (!project.autoPull) {
      for (const todo of project.todo) {
        waiting.set(todo.id, readyWhileOff(todo, input.satisfied) ? { kind: "auto-pull-off", ready: true } : { kind: "auto-pull-off" });
      }
      return;
    }
    const ready: Array<{ readonly id: string; readonly priority: number; readonly rank: number }> = [];
    project.todo.forEach((todo, rank) => {
      const reason = waitingFor(todo, input);
      if (reason === null) ready.push({ id: todo.id, priority: priorityIndex(pickPriority(todo, input.nowMs)), rank });
      else waiting.set(todo.id, reason);
    });
    // Priority, then rank (the input order). `sort` is stable, but the rank says it outright.
    ready.sort((a, b) => a.priority - b.priority || a.rank - b.rank);
    if (ready.length > 0) {
      queues.push({ order, lastDispatchedAt: project.lastDispatchedAt, ready, taken: 0, capacity: project.capacity ?? Infinity });
    }
  });

  queues.sort((a, b) => {
    const la = a.lastDispatchedAt ?? Number.NEGATIVE_INFINITY;
    const lb = b.lastDispatchedAt ?? Number.NEGATIVE_INFINITY;
    return la === lb ? a.order - b.order : la - lb;
  });

  const start: string[] = [];
  const slots = Math.max(0, Math.floor(input.freeSlots));
  while (start.length < slots) {
    let best: (typeof queues)[number] | null = null;
    for (const queue of queues) {
      const head = queue.ready[queue.taken];
      if (head === undefined || queue.taken >= queue.capacity) continue;
      if (best === null) {
        best = queue;
        continue;
      }
      const bestHead = best.ready[best.taken]!;
      // Queues are in idle order: a later one wins only with a better head, or fewer picks.
      if (head.priority < bestHead.priority || (head.priority === bestHead.priority && queue.taken < best.taken)) best = queue;
    }
    if (best === null) break;
    start.push(best.ready[best.taken]!.id);
    best.taken += 1;
  }

  return { start, waiting };
};
