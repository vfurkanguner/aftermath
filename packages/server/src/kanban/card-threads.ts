import { Cause, type Context, Effect, type Scope } from "effect";
import type { SqlClient } from "effect/sql";
import type { ChatServiceShape } from "../chat/chat-service.js";
import type { ThreadHub } from "../chat/hub.js";
import type { CardRow } from "../db/cards.js";
import * as Projects from "../db/projects.js";
import { desiredHidden, parentFor, visibilityChanges } from "../db/thread-tree.js";
import * as Threads from "../db/threads.js";

/*
 * Card sub-chats: keeps card threads and review threads in the thread tree. A card thread hangs
 * under the chat that made its card and leaves the sidebar in Done; review threads never show.
 * Only a hide caused by Done or by a card delete stops the thread's turn and sweeps its processes;
 * a hide for a missing parent (an owner's card, a deleted parent chat) never stops a run.
 */

/** `engine.ts`'s `ALL_PROJECTS` (a signal for every board); not imported, to keep the modules acyclic. */
const ALL_PROJECTS = "*";

const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));

export interface CardThreadSync {
  /** Where a new card thread goes: under the root of its card's creating chat, hidden by the rules. */
  readonly parentForCard: (
    card: Pick<CardRow, "createdByThreadId" | "column">,
  ) => Effect.Effect<{ readonly parentThreadId: string | null; readonly hidden: boolean }>;
  /** Applies the visibility rules to the project's card threads (`ALL_PROJECTS`: every project). */
  readonly sync: (projectId: string) => Effect.Effect<void>;
  /** A deleted card: hides its thread and review threads, and cleans each of them up. */
  readonly hideCard: (cardId: string) => Effect.Effect<void>;
  /** Forked in the engine's scope: interrupts a live turn on the thread, then sweeps its processes. */
  readonly cleanup: (threadId: string) => Effect.Effect<void>;
}

export const makeCardThreadSync = (deps: {
  readonly chat: ChatServiceShape;
  readonly hub: ThreadHub["Service"];
  readonly db: Context.Context<SqlClient.SqlClient>;
  readonly sweep: (threadId: string) => Promise<number>;
  readonly scope: Scope.Scope;
}): CardThreadSync => {
  const { chat, hub, db, sweep, scope } = deps;
  const withDb = Effect.provideContext(db);

  const parentForCard: CardThreadSync["parentForCard"] = (card) =>
    Effect.gen(function* () {
      const creator = card.createdByThreadId === null ? null : yield* Threads.creatorFacts(card.createdByThreadId);
      const parentThreadId = parentFor(creator);
      return { parentThreadId, hidden: desiredHidden({ kind: "card", column: card.column, parentThreadId }) };
    }).pipe(withDb);

  const cleanup: CardThreadSync["cleanup"] = (threadId) =>
    Effect.gen(function* () {
      if (hub.status(threadId) !== "idle") {
        const interrupted = yield* chat.interruptTurn(threadId);
        yield* log(`card thread ${threadId} hidden: turn interrupt ${interrupted ? "sent" : "not needed"}`);
      }
      yield* Effect.promise(() => sweep(threadId));
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log(`card thread ${threadId} cleanup failed`),
      ),
      Effect.forkIn(scope),
      Effect.asVoid,
    );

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
      return { changed: changed.length > 0, toClean };
    });

  const sync: CardThreadSync["sync"] = (projectId) =>
    Effect.gen(function* () {
      const projectIds = projectId === ALL_PROJECTS ? (yield* Projects.list()).map((p) => p.id) : [projectId];
      let changed = false;
      const toClean: string[] = [];
      for (const id of projectIds) {
        const result = yield* syncProject(id);
        changed = changed || result.changed;
        toClean.push(...result.toClean);
      }
      if (changed) yield* hub.workspaceChanged;
      yield* Effect.forEach(toClean, cleanup, { discard: true });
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
      yield* Effect.forEach(ids, cleanup, { discard: true });
    }).pipe(withDb);

  return { parentForCard, sync, hideCard, cleanup };
};
