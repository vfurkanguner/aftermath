import { randomUUID } from "node:crypto";
import {
  type Actor,
  AttachmentRejected,
  NotFound,
  type QueuedMessage,
  type QueuePauseReason,
  type ThreadBusy,
} from "@aftermath/contracts";
import { Cause, Effect } from "effect";
import { SqlClient } from "effect/sql";
import * as Queued from "../db/queued-messages.js";
import type { AttachmentStoreShape } from "../media/attachment-store.js";

/** How a turn ended, as the queue sees it: only a completed one lets the next message go. */
export type QueueTurnOutcome = "completed" | "failed" | "interrupted";

export interface MessageQueueDeps {
  readonly sql: SqlClient.SqlClient;
  readonly attachments: AttachmentStoreShape;
  /** The thread exists (`NotFound` otherwise). */
  readonly ensureThread: (threadId: string) => Effect.Effect<unknown, NotFound>;
  /** A turn holds the thread right now. */
  readonly busy: (threadId: string) => boolean;
  /** The owner's own send (`ChatService.sendMessage`), as the message's sender. */
  readonly send: (
    threadId: string,
    text: string,
    attachmentIds: ReadonlyArray<string>,
    actor: Actor | undefined,
    actorIsOwner: boolean,
  ) => Effect.Effect<{ readonly turnId: string }, NotFound | ThreadBusy | AttachmentRejected>;
  readonly workspaceChanged: Effect.Effect<void>;
}

/**
 * The chat queue: messages sent while a turn runs wait here (persisted, `queued-messages.ts`) and
 * are sent by the server, one per completed turn, oldest first. Kept on the server rather than in
 * a window so it survives a reload, holds for a remote Mac's sends too, and goes on with no window
 * open; the turn's end is seen here, in the one place every turn ends.
 *
 * A failed or interrupted turn pauses the queue (`queue_pauses`): what was queued was written for
 * the turn that should have completed first, so the owner decides (Send now, Edit or Remove).
 */
export const makeMessageQueue = (deps: MessageQueueDeps) => {
  const withDb = Effect.provideService(SqlClient.SqlClient, deps.sql);
  const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));
  /**
   * The message each thread is sending right now (thread id → queued id). One send per thread at
   * a time; Edit and Remove of that message find it gone (it is being sent, so it is not theirs).
   */
  const sending = new Map<string, string>();
  const gone = (id: string) => new NotFound({ what: "queued message", id });

  /**
   * Sends the thread's first queued message when nothing holds the thread and the queue is not
   * paused. Its row goes only once its turn started: a send that fails leaves it first in line.
   * Never fails: a failure is logged and, unless the thread was just busy, pauses the queue.
   */
  const sendNext = (threadId: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (sending.has(threadId) || deps.busy(threadId)) return;
      if ((yield* Queued.pausedReason(threadId).pipe(withDb)) !== undefined) return;
      const head = (yield* Queued.list(threadId).pipe(withDb))[0];
      if (head === undefined) return;
      sending.set(threadId, head.id);
      const sent = yield* deps
        .send(threadId, head.text, head.attachments.map((a) => a.id), head.actor, head.actorIsOwner)
        .pipe(
          Effect.result,
          Effect.ensuring(Effect.sync(() => sending.delete(threadId))),
        );
      if (sent._tag === "Success") {
        yield* Queued.remove(threadId, head.id).pipe(withDb);
        yield* log(`thread ${threadId} queued message sent (turn ${sent.success.turnId})`);
      } else if (sent.failure._tag === "ThreadBusy") {
        // Another turn took the thread first (a card run, a direct send): this one waits for it.
        return;
      } else {
        // The message itself cannot go (an attachment gone or already sent, the project removed):
        // sending it again would fail the same way, so the owner is asked.
        yield* Queued.pause(threadId, "unsent").pipe(withDb);
        yield* log(`thread ${threadId} queued message not sent (${sent.failure._tag}); queue paused`);
      }
      yield* deps.workspaceChanged;
      // A turn that started and already ended while the row was still here found this send in
      // flight and did nothing: look again, so the next message is never stranded.
      if (sent._tag === "Success") yield* sendNext(threadId);
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log(`thread ${threadId} queue send failed (database)`),
      ),
    );

  const enqueue = (
    threadId: string,
    text: string,
    attachmentIds: ReadonlyArray<string>,
    actor: Actor | undefined,
    actorIsOwner: boolean,
  ): Effect.Effect<{ readonly id: string }, NotFound | AttachmentRejected> =>
    Effect.gen(function* () {
      yield* deps.ensureThread(threadId);
      const refs = yield* deps.attachments.checkPending(attachmentIds);
      // An attachment is sent once: one another queued message holds is spoken for already.
      const held = yield* Queued.queuedAttachmentIds(refs.map((r) => r.id)).pipe(withDb);
      const taken = refs.find((r) => held.has(r.id));
      if (taken !== undefined) {
        return yield* Effect.fail(new AttachmentRejected({ reason: "already-sent", kind: taken.kind, attachmentId: taken.id }));
      }
      const id = randomUUID();
      yield* Queued.append({ id, threadId, text, attachments: refs, actor, actorIsOwner }).pipe(withDb);
      yield* log(`thread ${threadId} message queued`);
      yield* deps.workspaceChanged;
      // The turn may have ended between the client's look and this call: an idle, unpaused
      // thread sends it now rather than leaving it to wait for a turn that is not coming.
      yield* sendNext(threadId);
      return { id };
    });

  /** Takes a message out of the queue; `NotFound` when it is gone or being sent. */
  const takeOut = (threadId: string, id: string) =>
    Effect.gen(function* () {
      if (sending.get(threadId) === id) return yield* Effect.fail(gone(id));
      const row = yield* Queued.get(threadId, id).pipe(withDb);
      if (row._tag === "None" || !(yield* Queued.remove(threadId, id).pipe(withDb))) return yield* Effect.fail(gone(id));
      // An empty queue has nothing left to hold back.
      if ((yield* Queued.list(threadId).pipe(withDb)).length === 0) yield* Queued.unpause(threadId).pipe(withDb);
      yield* deps.workspaceChanged;
      return row.value;
    });

  const remove = (threadId: string, id: string): Effect.Effect<void, NotFound> =>
    takeOut(threadId, id).pipe(
      // Removed for good: its uploads are discarded like a tray item's.
      Effect.tap((row) =>
        Effect.forEach(row.attachments, (a) => deps.attachments.discard(a.id).pipe(Effect.ignore), { discard: true }),
      ),
      Effect.asVoid,
    );

  /** Edit: the message leaves the queue; its attachments stay pending for the composer. */
  const take = (threadId: string, id: string): Effect.Effect<QueuedMessage, NotFound> =>
    Effect.map(takeOut(threadId, id), Queued.toQueued);

  const sendNow = (threadId: string): Effect.Effect<void, NotFound> =>
    Effect.gen(function* () {
      yield* deps.ensureThread(threadId);
      if (yield* Queued.unpause(threadId).pipe(withDb)) yield* deps.workspaceChanged;
      yield* sendNext(threadId);
    });

  /**
   * After a turn released its thread (never at shutdown: boot pauses what is left). Completed: the
   * next message goes. Failed or interrupted: a non-empty queue pauses, and the owner is told by
   * the queue's own banner.
   */
  const afterTurn = (threadId: string, outcome: QueueTurnOutcome): Effect.Effect<void> =>
    outcome === "completed"
      ? sendNext(threadId)
      : Effect.gen(function* () {
          if ((yield* Queued.list(threadId).pipe(withDb)).length === 0) return;
          const reason: QueuePauseReason = outcome;
          yield* Queued.pause(threadId, reason).pipe(withDb);
          yield* log(`thread ${threadId} queue paused (${reason})`);
          yield* deps.workspaceChanged;
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log(`thread ${threadId} queue pause failed (database)`),
          ),
        );

  /** Boot, before any turn: every queue left holding messages pauses (see `pauseLeftoverQueues`). */
  const boot = Queued.pauseLeftoverQueues().pipe(
    withDb,
    Effect.flatMap((paused) => (paused > 0 ? log(`${paused} queue(s) paused after restart`) : Effect.void)),
  );

  /** Every queue and pause, for the workspace (thread id → client view). */
  const snapshot = Effect.gen(function* () {
    const all = yield* Queued.listAll().pipe(withDb);
    const pauses = yield* Queued.pauses().pipe(withDb);
    return {
      queue: (threadId: string): ReadonlyArray<QueuedMessage> | undefined => all.get(threadId)?.map(Queued.toQueued),
      paused: (threadId: string): QueuePauseReason | undefined => (all.has(threadId) ? pauses.get(threadId) : undefined),
    };
  });

  return { enqueue, remove, take, sendNow, afterTurn, boot, snapshot };
};

export type MessageQueue = ReturnType<typeof makeMessageQueue>;
