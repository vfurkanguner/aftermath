import type { CardAttention } from "@aftermath/contracts";

/*
 * The dispatcher's picker: which Todo cards start now, and why every other Todo card waits.
 *
 * Pure — the engine gathers settings, the DB rows, git reachability (`Reachability`) and account
 * status outside the project lock, calls `pickNext`, then starts each pick under the lock after
 * re-checking it (`KanbanEngineShape.dispatch`). Spec: `docs/superpowers/specs/2026-12-05-c1-dispatcher-design.md`.
 */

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

/** Why a Todo card is not being started. Mirrors `BoardCard.todoWaiting` in contracts. */
export type TodoWaiting =
  | { readonly kind: "dependency"; readonly on: ReadonlyArray<{ readonly id: string; readonly title: string }> }
  | { readonly kind: "rate-limit"; readonly resetsAt: string }
  | { readonly kind: "login" }
  | { readonly kind: "attention" }
  | { readonly kind: "auto-pull-off" }
  | { readonly kind: "depth" };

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
  if (unmet.length > 0) return { kind: "dependency", on: unmet.map((id) => ({ id, title: input.titleOf(id) })) };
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
