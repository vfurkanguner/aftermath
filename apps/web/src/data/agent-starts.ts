import { Effect, Stream } from "effect";
import { closeStartToast, pushStartToast } from "@/board/toast-store";
import { onConnected } from "./connection";

/*
 * Review I1: the undo windows agents open with the board tools (`WatchAgentStarts`), for this
 * renderer's projects. Held by the shell's toast mount, not by a board panel: the owner gets the
 * toast with Undo over any screen.
 *
 * Re-review 3: every window is announced once per renderer. A replay (a reconnect lists the open
 * windows again, or the project list changed and the watch restarted) never brings back a toast
 * the owner dismissed or undid. A window id is kept until its window has passed.
 */

/** Window id → when its undo window ends (`performance.now()` ms). */
const announced = new Map<string, number>();

const forgetPassed = (now: number): void => {
  for (const [runId, endsAt] of announced) if (endsAt <= now) announced.delete(runId);
};

export const watchAgentStarts = (projectIds: ReadonlyArray<string>): (() => void) =>
  onConnected((client) =>
    Stream.runForEach(client.WatchAgentStarts({ projectIds }), (start) =>
      Effect.sync(() => {
        const now = performance.now();
        forgetPassed(now);
        // Final review B-M2: the window closed early (the owner moved the card or undid it):
        // its toast goes, rather than offer an Undo that could only say "Could not undo".
        if (start.closed === true) {
          closeStartToast(start.runId);
          return;
        }
        if (start.undoRemainingMs <= 0 || announced.has(start.runId)) return;
        announced.set(start.runId, now + start.undoRemainingMs);
        pushStartToast({
          cardId: start.cardId,
          runId: start.runId,
          title: start.title,
          queued: start.queued,
          undoMs: start.undoRemainingMs,
          test: start.test,
        });
      }),
    ),
  );
