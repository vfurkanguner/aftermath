import { Cause, type Context, Effect, Option, type Scope } from "effect";
import type { SqlClient } from "effect/sql";
import type { ChatServiceShape } from "../chat/chat-service.js";
import type { ThreadHub } from "../chat/hub.js";
import * as Cards from "../db/cards.js";
import type { CardRow } from "../db/cards.js";
import * as Projects from "../db/projects.js";
import { desiredHidden, parentFor, visibilityChanges } from "../db/thread-tree.js";
import * as Threads from "../db/threads.js";

/*
 * Card sub-chats: keeps card threads and review threads in the thread tree. A card thread hangs
 * under the chat that made its card and leaves the sidebar in Merge or Done; review threads never show.
 * Only a card reaching Merge or Done or being deleted stops its threads' turns and sweeps their processes,
 * whatever their visibility (an owner's card's thread is hidden from its creation, yet its agent
 * still stops at Done). A hide for a missing parent (an owner's card, a deleted parent chat)
 * never stops a run.
 */

/** `engine.ts`'s `ALL_PROJECTS` (a signal for every board); not imported, to keep the modules acyclic. */
const ALL_PROJECTS = "*";

const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));

export interface CardThreadSync {
  /**
   * Where a new card thread goes: under the root of its card's creating chat (on the same board),
   * hidden by the rules.
   */
  readonly parentForCard: (
    card: Pick<CardRow, "createdByThreadId" | "column" | "projectId">,
  ) => Effect.Effect<{ readonly parentThreadId: string | null; readonly hidden: boolean }>;
  /** Applies the visibility rules to the project's card threads (`ALL_PROJECTS`: every project). */
  readonly sync: (projectId: string) => Effect.Effect<void>;
  /** A deleted card: hides its thread and review threads, and cleans each of them up. */
  readonly hideCard: (cardId: string) => Effect.Effect<void>;
  /** A card that just reached Done: cleans up its thread and review threads, whatever their visibility. */
  /**
   * `afterTurnOf`: the thread of the turn that moved the card itself (an agent putting its own card
   * in Done from inside its run): that thread's cleanup waits for its turn to end instead of
   * interrupting it, so the agent finishes its reply.
   */
  readonly doneCard: (cardId: string, afterTurnOf?: string) => Effect.Effect<void>;
  /**
   * Forked in the engine's scope, never awaited: under the card's project lock, re-checks that the
   * card is still in Done or gone (else nothing: it left Done meanwhile, maybe for a new run), then
   * interrupts a live turn on the thread; then sweeps the thread's processes.
   */
  readonly cleanup: (cardId: string, threadId: string, afterTurn?: boolean) => Effect.Effect<void>;
}

export const makeCardThreadSync = (deps: {
  readonly chat: ChatServiceShape;
  readonly hub: ThreadHub["Service"];
  readonly db: Context.Context<SqlClient.SqlClient>;
  readonly sweep: (threadId: string) => Promise<number>;
  readonly scope: Scope.Scope;
  /** The engine's project lock (every card mutation of that project). */
  readonly withProject: <A, E, R>(projectId: string, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}): CardThreadSync => {
  const { chat, hub, db, sweep, scope, withProject } = deps;
  const withDb = Effect.provideContext(db);
  /** Threads with a cleanup under way: a second request for one is dropped. */
  const cleaning = new Set<string>();

  const parentForCard: CardThreadSync["parentForCard"] = (card) =>
    Effect.gen(function* () {
      const found = card.createdByThreadId === null ? null : yield* Threads.creatorFacts(card.createdByThreadId);
      // AFT-614: a chat on another board made it (AFT-607): the sidebar tree never links threads
      // across projects, so it is placed as an owner's card is (no parent, hidden).
      const creator = found !== null && found.projectId === card.projectId ? found : null;
      const parentThreadId = parentFor(creator);
      return { parentThreadId, hidden: desiredHidden({ kind: "card", column: card.column, parentThreadId }) };
    }).pipe(withDb);

  /**
   * True when the card is still in Merge or Done, or gone; then, under the same lock, a live turn is
   * interrupted (a run can only start on the thread under that lock, so none slips in between).
   */
  const interruptIfDone = (cardId: string, threadId: string) =>
    Effect.gen(function* () {
      const first = yield* Cards.get(cardId);
      const check = Effect.gen(function* () {
        const card = yield* Cards.get(cardId);
        // Merge too (2026-12-07): the agent's work is handed in; the queue (or Done) follows.
        if (Option.isSome(card) && card.value.column !== "done" && card.value.column !== "merge") return false;
        if (hub.status(threadId) !== "idle") {
          const interrupted = yield* chat.interruptTurn(threadId);
          yield* log(`card ${cardId} thread ${threadId} cleanup: turn interrupt ${interrupted ? "sent" : "not needed"}`);
        }
        return true;
      });
      // A card being deleted holds its lock until its row is gone: the check waits for that.
      return Option.isNone(first) ? yield* check : yield* withProject(first.value.projectId, check);
    }).pipe(withDb);

  /** How often a waiting cleanup looks at its thread, and how long it waits at most. */
  const TURN_END_POLL = "500 millis";
  const TURN_END_WAIT_MAX = 3600;

  const cleanup: CardThreadSync["cleanup"] = (cardId, threadId, afterTurn = false) =>
    Effect.suspend(() => {
      if (cleaning.has(threadId)) return Effect.void;
      cleaning.add(threadId);
      return Effect.gen(function* () {
        // The mover's own turn: let it end on its own first (bounded; then it is interrupted).
        for (let i = 0; afterTurn && i < TURN_END_WAIT_MAX && hub.status(threadId) !== "idle"; i += 1) {
          yield* Effect.sleep(TURN_END_POLL);
        }
        if (!(yield* interruptIfDone(cardId, threadId))) {
          yield* log(`card ${cardId} thread ${threadId} cleanup skipped: the card left Done`);
          return;
        }
        // AFT-571: what the card's chat still runs in the background is cut by its run's end.
        chat.backgroundJobs.expectEnd(threadId, "card-ended");
        // Its board jobs go too: the card is done, and nothing would show or stop them any more.
        yield* chat.stopThreadJobs(threadId);
        yield* Effect.promise(() => sweep(threadId));
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log(`card thread ${threadId} cleanup failed`),
        ),
        Effect.ensuring(Effect.sync(() => cleaning.delete(threadId))),
        Effect.forkIn(scope),
        Effect.asVoid,
      );
    });

  /** Bumps each changed row's parent (a sub-chat leaving or joining is activity under it). */
  const touchParents = (rows: ReadonlyArray<{ readonly id: string }>) =>
    Effect.forEach(rows, (row) => Threads.touchParentOf(row.id), { discard: true });

  const syncProject = (projectId: string) =>
    Effect.gen(function* () {
      const states = yield* Threads.cardThreadStates(projectId);
      const { hide, show, sweep: toClean } = visibilityChanges(states);
      const hidden = yield* Threads.setHidden(hide, true);
      const shown = yield* Threads.setHidden(show, false);
      const changed = [...hidden, ...shown];
      yield* touchParents(changed);
      if (changed.length > 0) {
        yield* log(`card threads of project ${projectId}: ${hidden.length} hidden, ${shown.length} shown`);
      }
      const cardOf = new Map(states.map((s) => [s.threadId, s.cardId] as const));
      return {
        changed: changed.length > 0,
        toClean: toClean.flatMap((threadId) => {
          const cardId = cardOf.get(threadId);
          return cardId === undefined ? [] : [{ cardId, threadId }];
        }),
      };
    });

  const sync: CardThreadSync["sync"] = (projectId) =>
    Effect.gen(function* () {
      const projectIds = projectId === ALL_PROJECTS ? (yield* Projects.list()).map((p) => p.id) : [projectId];
      let changed = false;
      const toClean: { readonly cardId: string; readonly threadId: string }[] = [];
      for (const id of projectIds) {
        const result = yield* syncProject(id);
        changed = changed || result.changed;
        toClean.push(...result.toClean);
      }
      if (changed) yield* hub.workspaceChanged;
      yield* Effect.forEach(toClean, (t) => cleanup(t.cardId, t.threadId), { discard: true });
    }).pipe(withDb);

  const hideCard: CardThreadSync["hideCard"] = (cardId) =>
    Effect.gen(function* () {
      const ids = yield* Threads.cardThreadIds(cardId);
      const hidden = yield* Threads.setHidden(ids, true);
      yield* touchParents(hidden);
      if (hidden.length > 0) {
        yield* log(`card ${cardId} deleted: ${hidden.length} thread(s) hidden`);
        yield* hub.workspaceChanged;
      }
      yield* Effect.forEach(ids, (threadId) => cleanup(cardId, threadId), { discard: true });
    }).pipe(withDb);

  const doneCard: CardThreadSync["doneCard"] = (cardId, afterTurnOf) =>
    Effect.gen(function* () {
      const ids = yield* Threads.cardThreadIds(cardId);
      yield* Effect.forEach(ids, (threadId) => cleanup(cardId, threadId, threadId === afterTurnOf), { discard: true });
    }).pipe(withDb);

  return { parentForCard, sync, hideCard, doneCard, cleanup };
};
