import type { CardAttention, CardKind } from "@aftermath/contracts";

/*
 * The dispatcher's picker: which Todo cards start now, and why every other Todo card waits.
 *
 * Pure — the engine gathers settings, the DB rows, git reachability (`Reachability`) and account
 * status outside the project lock, calls `pickNext`, then starts each pick under the lock after
 * re-checking it (`KanbanEngineShape.dispatch`). Spec: `docs/superpowers/specs/2026-12-05-c1-dispatcher-design.md`.
 */

/**
 * 2026-12-08: whether the dispatcher may pull this card from To do. A follow-up card
 * (`kind: "follow-up"`) never is, even when moved into To do: the weekly batch collects it. The
 * weekly card itself (`follow-up-batch`) is. Goals (2026-12-11): a goal never is either (it holds
 * no code; it is kept in Backlog, so this only guards against a stray row). Goals 4: a goal's
 * follow-up child (a follow-up card with a goal) is an ordinary child: pulled once its
 * dependencies (the goal's other open cards) are done.
 */
export const autoPullable = (card: {
  readonly column: string;
  readonly kind?: CardKind | null | undefined;
  readonly parentId?: string | null | undefined;
}): boolean => card.column === "todo" && !looseFollowUp(card) && card.kind !== "goal";

/** A follow-up card the weekly batch collects: one with no goal. */
const looseFollowUp = (card: { readonly kind?: CardKind | null | undefined; readonly parentId?: string | null | undefined }): boolean =>
  card.kind === "follow-up" && (card.parentId ?? null) === null;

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
  /** `Reachability.satisfied`: the last refresh's answer. */
  readonly satisfied: (cardId: string, depId: string) => boolean;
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
  if (card === null || card.projectId !== c.projectId || !autoPullable(card) || card.attention !== null) return false;
  if (c.held || c.hasLiveRun || !c.slotFree || !c.autoPull) return false;
  if (!sameList(card.dependsOn, c.pickedDependsOn)) return false;
  return card.dependsOn.every((dep) => c.satisfied(card.id, dep));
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
  | { readonly kind: "auto-pull-off" }
  | { readonly kind: "depth" }
  | { readonly kind: "follow-up" };

/**
 * A card's `BoardCard.todoWaiting`: null outside To do; a follow-up card (never auto-pulled, the
 * weekly batch collects it) says so, so it never sits in To do with no reason; auto-pull off;
 * else the picker's last answer (`live`).
 */
export const todoWaitingFor = (
  card: { readonly column: string; readonly kind?: CardKind | null | undefined; readonly parentId?: string | null | undefined },
  autoPull: boolean,
  live: () => TodoWaiting | null,
): TodoWaiting | null => {
  if (card.column !== "todo") return null;
  if (looseFollowUp(card)) return { kind: "follow-up" };
  return autoPull ? live() : { kind: "auto-pull-off" };
};

export type AccountBlock = { readonly kind: "login" } | { readonly kind: "rate-limit"; readonly resetsAt: string };

export interface DispatchTodo {
  readonly id: string;
  readonly title: string;
  readonly attention: CardAttention | null;
  readonly accountId: string;
  readonly dependsOn: ReadonlyArray<string>;
  /** Created by an agent run already at the `agentRunDepth` limit. */
  readonly overDepth: boolean;
}

export interface DispatchProject {
  readonly id: string;
  readonly autoPull: boolean;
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
  const unmet = todo.dependsOn.filter((dep) => !input.satisfied(todo.id, dep));
  if (unmet.length > 0) return { kind: "dependency", on: unmet.map((id) => ({ id, title: input.titleOf(id), done: input.isDone(id) })) };
  return accountWaiting(input.accountBlock(todo.accountId), input.nowMs);
};

/**
 * Picks the Todo cards to start. Within a project, rank order; across projects, turns — the
 * project dispatched longest ago (never = longest) first, ties in input order — one card per turn
 * until the slots run out or nothing is left to start.
 */
export const pickNext = (input: DispatchInput): DispatchPick => {
  const waiting = new Map<string, TodoWaiting>();
  const queues: Array<{ readonly order: number; readonly lastDispatchedAt: number | null; readonly ready: string[] }> =
    [];

  input.projects.forEach((project, order) => {
    if (!project.autoPull) {
      for (const todo of project.todo) waiting.set(todo.id, { kind: "auto-pull-off" });
      return;
    }
    const ready: string[] = [];
    for (const todo of project.todo) {
      const reason = waitingFor(todo, input);
      if (reason === null) ready.push(todo.id);
      else waiting.set(todo.id, reason);
    }
    if (ready.length > 0) queues.push({ order, lastDispatchedAt: project.lastDispatchedAt, ready });
  });

  queues.sort((a, b) => {
    const la = a.lastDispatchedAt ?? Number.NEGATIVE_INFINITY;
    const lb = b.lastDispatchedAt ?? Number.NEGATIVE_INFINITY;
    return la === lb ? a.order - b.order : la - lb;
  });

  const start: string[] = [];
  const slots = Math.max(0, Math.floor(input.freeSlots));
  for (let round = 0; start.length < slots; round++) {
    let took = false;
    for (const queue of queues) {
      if (start.length >= slots) break;
      const id = queue.ready[round];
      if (id === undefined) continue;
      start.push(id);
      took = true;
    }
    if (!took) break;
  }

  return { start, waiting };
};
