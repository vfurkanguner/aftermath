import { Cause, Context, Effect } from "effect";
import type { BoardColumn, CardKind, WorktreeError } from "@aftermath/contracts";
import { branchState as gitBranchState, branchStates as gitBranchStates, type BranchState } from "../git/worktree.js";
import { childrenOf, effectiveDependsOn, goalDependencyMet } from "./goals.js";

/*
 * C1 dispatcher: is a dependency's code reachable from where the dependent card starts?
 *
 * A new worktree branches from the root checkout's HEAD; a card that already has a worktree
 * re-attaches its own branch. So dependency D is met for card C when D is Done (or in Merge,
 * AFT-564: merged but not yet closed) and D's branch
 * (a tip beyond its `baseSha`) is an ancestor of C's start point. Git runs only in `refresh` —
 * outside the project lock and any transaction — and its answers land in an in-memory map that
 * the picker reads through `satisfied`.
 */

export interface DependencyFacts {
  readonly column: BoardColumn;
  /** D's worktree row (its branch and where it was made), or null if D never had one. */
  readonly worktree: { readonly branch: string; readonly baseSha: string } | null;
  /** `branchState` of D's branch into the dependent's start point; null when unknown. */
  readonly state: BranchState | null;
}

/**
 * Whether dependency `dep` is met for a card that has (or has not) a worktree of its own.
 *
 * - In Merge (AFT-564): met only when its branch is `reachable` — its code merged into the
 *   dependent's start point while the card itself is not yet closed. Nothing else counts there.
 * - Otherwise not Done: never.
 * - Never had a worktree (a non-git project): Done suffices.
 * - Branch gone: met only if the dependent has no worktree — Aftermath deletes a card branch
 *   only with `git branch -d`, i.e. once merged into the root's HEAD, the dependent's start point.
 * - Otherwise only `reachable`; `no-commits`, `unreachable` and unknown fail closed.
 */
export const dependencySatisfied = (dep: DependencyFacts, dependentHasWorktree: boolean): boolean => {
  if (dep.column === "merge") return dep.worktree !== null && dep.state === "reachable";
  if (dep.column !== "done") return false;
  if (dep.worktree === null) return true;
  switch (dep.state) {
    case "reachable":
      return true;
    case "gone":
      return !dependentHasWorktree;
    default:
      return false;
  }
};

/** A card as `refresh` needs it. */
export interface ReachabilityCard {
  readonly id: string;
  readonly column: BoardColumn;
  readonly dependsOn: ReadonlyArray<string>;
  /** AFT-606: goals (a dependency on a goal is met once its cards are; a goal's card waits on its goal's list). */
  readonly kind?: CardKind | null | undefined;
  readonly parentId?: string | null | undefined;
  readonly attention?: string | null | undefined;
}

/** A card worktree row as `refresh` needs it (`db/worktrees.ts` `WorktreeRow`). */
export interface ReachabilityWorktree {
  readonly cardId: string | null;
  readonly branch: string;
  readonly baseSha: string;
  readonly createdAt: string;
}

/** Where `refresh` reads from; the engine wires it to settings and the DB. */
export interface ReachabilitySource {
  readonly autoPull: (projectId: string) => Effect.Effect<boolean>;
  /** The project's root checkout, or null when it has none (not a git project). */
  readonly root: (projectId: string) => Effect.Effect<string | null>;
  readonly cards: (projectId: string) => Effect.Effect<ReadonlyArray<ReachabilityCard>>;
  readonly worktrees: (projectId: string) => Effect.Effect<ReadonlyArray<ReachabilityWorktree>>;
  /** Defaults to `git/worktree.ts` `branchState`; replaced in tests. */
  readonly branchState?: (
    root: string,
    branch: string,
    baseSha: string,
    into: string,
  ) => Effect.Effect<BranchState, WorktreeError>;
}

export interface ReachabilityShape {
  /**
   * Recomputes the project's answers (git runs here) and replaces its part of the map. A project
   * with auto-pull off gets no git call and an empty map, unless `whenOff` (AFT-564: the board's
   * "Ready, auto-pull is off" hint needs the answers without starting anything). Never call it
   * under the project lock. Succeeds with false when a git call failed (that dependency counts as
   * unmet), so the caller retries on its next pass instead of trusting the answer until something
   * changes.
   */
  readonly refresh: (projectId: string, opts?: { readonly whenOff?: boolean }) => Effect.Effect<boolean>;
  /** The last refresh's answer; false for anything it never saw. */
  readonly satisfied: (cardId: string, depId: string) => boolean;
}

export class Reachability extends Context.Service<Reachability, ReachabilityShape>()("aftermath/Reachability") {}

/** The newest worktree row of each card. */
const newestByCard = (rows: ReadonlyArray<ReachabilityWorktree>): Map<string, ReachabilityWorktree> => {
  const out = new Map<string, ReachabilityWorktree>();
  for (const row of rows) {
    if (row.cardId === null) continue;
    const seen = out.get(row.cardId);
    if (seen === undefined || row.createdAt > seen.createdAt) out.set(row.cardId, row);
  }
  return out;
};

export const makeReachability = (source: ReachabilitySource): ReachabilityShape => {
  const branchState = source.branchState ?? gitBranchState;
  /** projectId → dependent card id → its met dependency ids. */
  const byProject = new Map<string, Map<string, ReadonlySet<string>>>();
  /** card id → projectId, so `satisfied` needs no project. */
  const projectOf = new Map<string, string>();
  /**
   * Two `refresh` calls for one project may overlap (the engine's dispatch semaphore serialises
   * its own, but nothing here relies on that) and finish out of order. Each refresh takes a
   * generation when it starts; its answer lands only if no refresh that started later has landed
   * already, so an older read of the board never overwrites a newer one.
   */
  let nextGeneration = 0;
  /** projectId → generation of the refresh whose answer is in the map. */
  const landed = new Map<string, number>();

  const replace = (projectId: string, generation: number, met: Map<string, ReadonlySet<string>>) => {
    if ((landed.get(projectId) ?? -1) > generation) return;
    landed.set(projectId, generation);
    const old = byProject.get(projectId);
    if (old !== undefined) for (const cardId of old.keys()) projectOf.delete(cardId);
    if (met.size === 0) byProject.delete(projectId);
    else byProject.set(projectId, met);
    for (const cardId of met.keys()) projectOf.set(cardId, projectId);
  };

  const compute = (projectId: string, whenOff: boolean) =>
    Effect.gen(function* () {
      const met = new Map<string, ReadonlySet<string>>();
      /** False once a git call failed: the answer is incomplete. */
      let complete = true;
      if (!whenOff && !(yield* source.autoPull(projectId))) return { met, complete };
      const cards = yield* source.cards(projectId);
      const byId = new Map(cards.map((c) => [c.id, c]));
      // AFT-606: a goal's card waits on its goal's list too (a phase 2 goal on phase 1).
      const depsOf = new Map(cards.map((c) => [c.id, effectiveDependsOn(c, (id) => byId.get(id))]));
      // Only `todo` cards are ever checked by the dispatcher for dependency satisfaction;
      // skipping Done/Backlog/In-progress/Review/Merge cards avoids hundreds of wasted git spawns.
      const waiting = cards.filter((c) => c.column === "todo" && c.kind !== "goal" && (depsOf.get(c.id)?.length ?? 0) > 0);
      if (waiting.length === 0) return { met, complete };
      const root = yield* source.root(projectId);
      const withParent = cards.map((c) => ({ ...c, parentId: c.parentId ?? null, attention: c.attention ?? null }));
      const worktrees = newestByCard(yield* source.worktrees(projectId));
      /** One git answer per (dependency, start point), shared by every dependent. */
      const states = new Map<string, BranchState | null>();
      const neededQueries = new Map<
        string,
        { readonly key: string; readonly branch: string; readonly baseSha: string; readonly into: string }
      >();
      const queueDep = (dep: ReachabilityCard, into: string) => {
        const w = worktrees.get(dep.id) ?? null;
        if ((dep.column !== "done" && dep.column !== "merge") || w === null) return;
        const key = `${w.branch}\u0000${w.baseSha}\u0000${into}`;
        if (!neededQueries.has(key)) neededQueries.set(key, { key, branch: w.branch, baseSha: w.baseSha, into });
      };
      for (const card of waiting) {
        const own = worktrees.get(card.id);
        const into = own === undefined ? "HEAD" : own.branch;
        for (const depId of depsOf.get(card.id) ?? []) {
          const dep = byId.get(depId);
          if (dep === undefined) continue;
          if (dep.kind === "goal") {
            for (const child of childrenOf(withParent, depId)) queueDep(child, into);
          } else {
            queueDep(dep, into);
          }
        }
      }
      if (root !== null && neededQueries.size > 0) {
        if (source.branchState === undefined) {
          // Production fast path: resolve all unique `(branch, baseSha, into)` pairs in one batched git scan.
          const batch = yield* gitBranchStates(root, [...neededQueries.values()]).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause as Cause.Cause<never>)
                : Effect.logWarning("dependency reachability unknown").pipe(
                    Effect.annotateLogs({ projectId, cause: Cause.pretty(cause) }),
                    Effect.tap(() => Effect.sync(() => (complete = false))),
                    Effect.as(null as ReadonlyMap<string, BranchState> | null),
                  ),
            ),
          );
          if (batch !== null) {
            for (const [k, v] of batch) states.set(k, v);
          }
        } else {
          for (const q of neededQueries.values()) {
            const state = yield* branchState(root, q.branch, q.baseSha, q.into).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause as Cause.Cause<never>)
                  : Effect.logWarning("dependency reachability unknown").pipe(
                      Effect.annotateLogs({ projectId, cause: Cause.pretty(cause) }),
                      Effect.tap(() => Effect.sync(() => (complete = false))),
                      Effect.as(null),
                    ),
              ),
            );
            states.set(q.key, state);
          }
        }
      }

      for (const card of waiting) {
        const own = worktrees.get(card.id);
        const into = own === undefined ? "HEAD" : own.branch;
        const ok = new Set<string>();
        const cardMet = (dep: ReachabilityCard): boolean => {
          const w = worktrees.get(dep.id) ?? null;
          // Git only for a Done or Merge dependency with a branch: nothing else can be met by it.
          const state =
            (dep.column === "done" || dep.column === "merge") && w !== null
              ? (states.get(`${w.branch}\u0000${w.baseSha}\u0000${into}`) ?? null)
              : null;
          const facts: DependencyFacts = {
            column: dep.column,
            worktree: w === null ? null : { branch: w.branch, baseSha: w.baseSha },
            state,
          };
          return dependencySatisfied(facts, own !== undefined);
        };
        for (const depId of depsOf.get(card.id) ?? []) {
          const dep = byId.get(depId);
          // A dependency deleted meanwhile (its id not yet stripped) is never met here.
          if (dep === undefined) continue;
          if (dep.kind === "goal") {
            // AFT-606: a goal is met once each of its cards is (archived ones aside).
            const children = childrenOf(withParent, depId);
            const metChildren = new Set<string>();
            for (const child of children) if (cardMet(child)) metChildren.add(child.id);
            if (goalDependencyMet(children, (c) => metChildren.has(c.id))) ok.add(depId);
            continue;
          }
          if (cardMet(dep)) ok.add(depId);
        }
        met.set(card.id, ok);
      }
      return { met, complete };
    });

  return {
    refresh: (projectId, opts) =>
      Effect.suspend(() => {
        const generation = nextGeneration++;
        return compute(projectId, opts?.whenOff === true).pipe(
          Effect.tap(({ met }) => Effect.sync(() => replace(projectId, generation, met))),
          Effect.map(({ complete }) => complete),
        );
      }),
    satisfied: (cardId, depId) => {
      const projectId = projectOf.get(cardId);
      if (projectId === undefined) return false;
      return byProject.get(projectId)?.get(cardId)?.has(depId) ?? false;
    },
  };
};
