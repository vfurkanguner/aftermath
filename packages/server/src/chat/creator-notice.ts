import { Effect } from "effect";

/*
 * AFT-602: a card's notice for the chat that created it (`ChatService.creatorNotice`, fed by
 * `CreatorNoticeTracker`). The line is posted in that chat; its agent is woken as a finished
 * `board_run_job` wakes it: a short turn when the chat is idle and is not a card's own chat (whose
 * runs the board starts), else a note on its next turn (told once). AFT-614: with Settings › Chat ›
 * "Report finished jobs" off (`wakes`), no turn is started: the line is posted and the note waits
 * for the chat's next turn. A card with no creating chat,
 * or whose chat is gone, tells no one.
 */

/** The notice line's lead, in the chat. */
export const CREATOR_NOTICE_PREFIX = "[Aftermath board]";
/** The message of the short turn that wakes an idle creating chat (before the notice line). */
export const CREATOR_REPORT_PREFIX =
  "[Aftermath] A card this chat created changed while no turn was running. Tell the owner in a line or two what it means " +
  "and what to do next (or do it, when it is yours to do); do not poll the board for it.";
/** The heading of the notes a busy chat's next turn gets. */
export const CREATOR_NOTES_HEADING = "Aftermath note: cards this chat created changed since your last turn:";
/** At most this many waiting notes per chat (the newest). */
export const CREATOR_NOTES_MAX = 20;

export interface CreatorNoticeDeps {
  /** The chat that created the card, when it still exists; null otherwise. */
  readonly creatorOf: (cardId: string) => Effect.Effect<string | null, unknown>;
  /** Posts the line in the chat. */
  readonly post: (threadId: string, line: string) => Effect.Effect<void, unknown>;
  /** The chat runs no turn and holds none (a delete, a move): a turn may start. */
  readonly idle: (threadId: string) => boolean;
  readonly isCardThread: (threadId: string) => Effect.Effect<boolean, unknown>;
  /** AFT-614: the app may start a turn by itself (Settings › Chat › "Report finished jobs"). */
  readonly wakes: () => boolean;
  /** Starts the short turn with `message`. */
  readonly wake: (threadId: string, message: string) => Effect.Effect<void, unknown>;
  readonly log: (line: string) => Effect.Effect<void>;
}

export interface CreatorNotices {
  readonly notice: (cardId: string, text: string) => Effect.Effect<void>;
  /** The notes waiting for the chat's next turn (then forgotten), or null. */
  readonly takeNote: (threadId: string) => string | null;
}

export const makeCreatorNotices = (deps: CreatorNoticeDeps): CreatorNotices => {
  const pending = new Map<string, string[]>();
  const notice: CreatorNotices["notice"] = (cardId, text) =>
    Effect.gen(function* () {
      const threadId = yield* deps.creatorOf(cardId);
      if (threadId === null) return;
      const line = `${CREATOR_NOTICE_PREFIX} ${text}`;
      yield* deps.post(threadId, line);
      // The woken turn also gets what was waiting (`takeNote`, in its prompt).
      if (deps.wakes() && deps.idle(threadId) && !(yield* deps.isCardThread(threadId))) {
        yield* deps.wake(threadId, `${CREATOR_REPORT_PREFIX}\n\n${line}`);
        yield* deps.log(`thread ${threadId} card notice turn started (card ${cardId})`);
        return;
      }
      const notes = pending.get(threadId) ?? [];
      if (!notes.includes(line)) notes.push(line);
      pending.set(threadId, notes.slice(-CREATOR_NOTES_MAX));
    }).pipe(Effect.catchCause(() => deps.log(`card ${cardId} creator notice not delivered`)));
  const takeNote: CreatorNotices["takeNote"] = (threadId) => {
    const notes = pending.get(threadId);
    if (notes === undefined) return null;
    pending.delete(threadId);
    return `${CREATOR_NOTES_HEADING}\n${notes.map((n) => `- ${n}`).join("\n")}`;
  };
  return { notice, takeNote };
};
