import { randomUUID } from "node:crypto";
import {
  type Actor,
  AttachmentRejected,
  NotFound,
  OwnerOnlySetting,
  type QueuedMessage,
  type QueuePauseReason,
  type ThreadBusy,
} from "@aftermath/contracts";
import { Cause, Effect, Semaphore } from "effect";
import { SqlClient } from "effect/sql";
import * as Queued from "../db/queued-messages.js";
import type { AttachmentStoreShape } from "../media/attachment-store.js";

/**
 * Who acts on a queued message: this Mac's window or the owner's own remote Mac (`isOwner`), or a
 * paired non-owner (`accountId`). A non-owner may only edit, remove or send now what they queued
 * themselves: a queued message's turn runs as its sender, so letting another account release it
 * would act with that sender's rights (the owner's, say).
 */
export interface QueueCaller {
  readonly accountId: string | undefined;
  readonly isOwner: boolean;
}
export const LOCAL_QUEUE_CALLER: QueueCaller = { accountId: undefined, isOwner: true };

/** How a turn ended, as the queue sees it: only a completed one lets the next message go. */
export type QueueTurnOutcome = "completed" | "failed" | "interrupted";

export interface MessageQueueDeps {
  readonly sql: SqlClient.SqlClient;
  readonly attachments: AttachmentStoreShape;
  /** The thread exists (`NotFound` otherwise). */
  readonly ensureThread: (threadId: string) => Effect.Effect<unknown, NotFound>;
  /** A turn holds the thread right now. */
  readonly busy: (threadId: string) => boolean;
  /** Stops the turn that holds the thread; false when there is none it may stop. */
  readonly stopTurn: (threadId: string, actor: Actor | undefined) => Effect.Effect<boolean>;
  /**
   * The owner's own send (`ChatService.sendMessage`), as the message's sender. `queuedId`'s row is
   * deleted in the transaction that stores the turn's user message: sent and still queued can
   * never both be true, whatever fails or stops in between.
   */
  readonly send: (
    threadId: string,
    text: string,
    attachmentIds: ReadonlyArray<string>,
    actor: Actor | undefined,
    actorIsOwner: boolean,
    queuedId: string,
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
 * A message may also carry a time (`sendAt`: an account's limit opens again): the queue waits for it.
 */
export const makeMessageQueue = (deps: MessageQueueDeps) => {
  const withDb = Effect.provideService(SqlClient.SqlClient, deps.sql);
  /** Threads whose running turn was stopped to let the first message go (`sendNow`). */
  const goingNext = new Set<string>();
  const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));
  const gone = (id: string) => new NotFound({ what: "queued message", id });
  const notYours = (threadId: string) => new OwnerOnlySetting({ threadId });
  /** `caller` may act on `row`: the owner, or the account that queued it. */
  const mayAct = (caller: QueueCaller, row: Queued.QueuedRow): boolean =>
    caller.isOwner || (caller.accountId !== undefined && row.actor?.accountId === caller.accountId);

  /**
   * One lock per thread around every change to its queue (a send, an edit, a removal, a resume).
   * Without it two sends could both read the same first message (a turn's end and a Send now at
   * once), or an Edit could take a message a send had already read. A send holds it only while
   * the turn starts, never for the turn. Kept per thread for the server's life (one permit each).
   */
  const locks = new Map<string, Semaphore.Semaphore>();
  const locked = <A, E>(threadId: string, effect: Effect.Effect<A, E>): Effect.Effect<A, E> => {
    let lock = locks.get(threadId);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      locks.set(threadId, lock);
    }
    return lock.withPermits(1)(effect);
  };

  /**
   * Sends the thread's first queued message when nothing holds the thread and the queue is not
   * paused. The row goes in the same transaction as the turn's user message (`deps.send`), so a
   * send that fails leaves it first in line and one that landed never leaves it behind.
   * Never fails: a failure is logged and, unless the thread was just busy, pauses the queue.
   */
  const sendNext = (threadId: string): Effect.Effect<void> =>
    locked(
      threadId,
      Effect.gen(function* () {
        if (deps.busy(threadId)) return;
        if ((yield* Queued.pauseOf(threadId).pipe(withDb)) !== undefined) return;
        const head = (yield* Queued.list(threadId).pipe(withDb))[0];
        if (head === undefined) return;
        const sent = yield* deps
          .send(threadId, head.text, head.attachments.map((a) => a.id), head.actor, head.actorIsOwner, head.id)
          .pipe(Effect.result);
        if (sent._tag === "Success") {
          yield* log(`thread ${threadId} queued message sent (turn ${sent.success.turnId})`);
        } else if (sent.failure._tag === "ThreadBusy") {
          // Another turn took the thread first (a card run, a direct send): this one waits for it.
          return;
        } else {
          // The message itself cannot go (an attachment gone or already sent, the project removed):
          // sending it again would fail the same way, so the owner is asked.
          yield* Queued.pause(threadId, { reason: "unsent" }).pipe(withDb);
          yield* log(`thread ${threadId} queued message not sent (${sent.failure._tag}); queue paused`);
        }
        yield* deps.workspaceChanged;
      }),
    ).pipe(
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
    sendAt?: string,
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
      // Under the thread's lock: an append never lands between a send's read and its delete.
      const until = sendAt === undefined ? Number.NaN : Date.parse(sendAt);
      yield* locked(
        threadId,
        Queued.append({ id, threadId, text, attachments: refs, actor, actorIsOwner }).pipe(
          Effect.andThen(until > Date.now() ? Queued.pause(threadId, { until: new Date(until).toISOString() }) : Effect.void),
          withDb,
        ),
      );
      yield* log(`thread ${threadId} message queued${until > Date.now() ? " for later" : ""}`);
      yield* deps.workspaceChanged;
      // The turn may have ended between the client's look and this call: an idle, unpaused
      // thread sends it now rather than leaving it to wait for a turn that is not coming.
      yield* sendNext(threadId);
      return { id };
    });

  /**
   * Takes a message out of the queue, under the thread's lock: `NotFound` when it was sent (its
   * row went with the send) or is gone; `OwnerOnlySetting` when a non-owner asks for another
   * account's message.
   */
  const takeOut = (threadId: string, id: string, caller: QueueCaller) =>
    locked(
      threadId,
      Effect.gen(function* () {
        const row = yield* Queued.get(threadId, id).pipe(withDb);
        if (row._tag === "None") return yield* Effect.fail(gone(id));
        if (!mayAct(caller, row.value)) return yield* Effect.fail(notYours(threadId));
        if (!(yield* Queued.remove(threadId, id).pipe(withDb))) return yield* Effect.fail(gone(id));
        // An empty queue has nothing left to hold back.
        if ((yield* Queued.list(threadId).pipe(withDb)).length === 0) yield* Queued.unpause(threadId).pipe(withDb);
        return row.value;
      }),
    ).pipe(Effect.tap(() => deps.workspaceChanged));

  const remove = (threadId: string, id: string, caller: QueueCaller): Effect.Effect<void, NotFound | OwnerOnlySetting> =>
    takeOut(threadId, id, caller).pipe(
      // Removed for good: its uploads are discarded like a tray item's.
      Effect.tap((row) =>
        Effect.forEach(row.attachments, (a) => deps.attachments.discard(a.id).pipe(Effect.ignore), { discard: true }),
      ),
      Effect.asVoid,
    );

  /** Edit: the message leaves the queue; its attachments stay pending for the composer. */
  const take = (threadId: string, id: string, caller: QueueCaller): Effect.Effect<QueuedMessage, NotFound | OwnerOnlySetting> =>
    Effect.map(takeOut(threadId, id, caller), Queued.toQueued);

  /**
   * Send now: lifts the pause and sends the first message if no turn runs. A non-owner may only
   * release a queue whose first message is their own (it runs as theirs, never as another's).
   * `stopTurn` stops a running turn first: its end then sends the message instead of pausing.
   */
  const sendNow = (
    threadId: string,
    caller: QueueCaller,
    stopTurn: boolean,
    actor: Actor | undefined,
  ): Effect.Effect<void, NotFound | OwnerOnlySetting> =>
    Effect.gen(function* () {
      yield* deps.ensureThread(threadId);
      const lifted = yield* locked(
        threadId,
        Effect.gen(function* () {
          const head = (yield* Queued.list(threadId).pipe(withDb))[0];
          if (head !== undefined && !mayAct(caller, head)) return yield* Effect.fail(notYours(threadId));
          // Under the lock no send can start a turn, so the one stopped here is never a queued one's.
          if (stopTurn && head !== undefined && deps.busy(threadId)) {
            goingNext.add(threadId);
            if (!(yield* deps.stopTurn(threadId, actor))) goingNext.delete(threadId);
          }
          return yield* Queued.unpause(threadId).pipe(withDb);
        }),
      );
      if (lifted) yield* deps.workspaceChanged;
      yield* sendNext(threadId);
    });

  /**
   * After a turn released its thread (never at shutdown: boot pauses what is left). Completed: the
   * next message goes. Failed or interrupted: a non-empty queue pauses, and the owner is told by
   * the queue's own banner.
   */
  const afterTurn = (threadId: string, outcome: QueueTurnOutcome): Effect.Effect<void> =>
    goingNext.delete(threadId) || outcome === "completed"
      ? sendNext(threadId)
      : locked(
          threadId,
          Effect.gen(function* () {
            if ((yield* Queued.list(threadId).pipe(withDb)).length === 0) return;
            // A queue waiting for its own time keeps it, whatever ran in between.
            const now = yield* Queued.pauseOf(threadId).pipe(withDb);
            if (now !== undefined && "until" in now) return;
            const reason: QueuePauseReason = outcome;
            yield* Queued.pause(threadId, { reason }).pipe(withDb);
            yield* log(`thread ${threadId} queue paused (${reason})`);
            yield* deps.workspaceChanged;
          }),
        ).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log(`thread ${threadId} queue pause failed (database)`),
          ),
        );

  /** Sends on every queue whose time came. Asked again and again, so a sleep or a restart only delays it. */
  const sendDue: Effect.Effect<void> = Effect.gen(function* () {
    const due = [...(yield* Queued.pauses().pipe(withDb))].filter(([, p]) => "until" in p && Date.parse(p.until) <= Date.now());
    for (const [threadId] of due) {
      yield* locked(threadId, Queued.unpause(threadId).pipe(withDb));
      yield* deps.workspaceChanged;
      yield* sendNext(threadId);
    }
  }).pipe(Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log("due queues not sent (database)"))));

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
      paused: (threadId: string): QueuePauseReason | undefined => {
        const pause = all.has(threadId) ? pauses.get(threadId) : undefined;
        return pause !== undefined && "reason" in pause ? pause.reason : undefined;
      },
      resumesAt: (threadId: string): string | undefined => {
        const pause = all.has(threadId) ? pauses.get(threadId) : undefined;
        return pause !== undefined && "until" in pause ? pause.until : undefined;
      },
    };
  });

  return { enqueue, remove, take, sendNow, afterTurn, sendDue, boot, snapshot };
};

export type MessageQueue = ReturnType<typeof makeMessageQueue>;
