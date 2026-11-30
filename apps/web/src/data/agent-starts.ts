import { Effect, Stream } from "effect";
import { pushStartToast } from "@/board/toast-store";
import { onConnected } from "./connection";

/*
 * Review I1: the undo windows agents open with the board tools (`WatchAgentStarts`, every
 * project). Held for the app's life by the shell's toast mount, not by a board panel: the owner
 * gets the toast with Undo over any screen. The store keeps one toast per run, so a window the
 * stream repeats (a reconnect lists the open ones again) shows once.
 */
export const watchAgentStarts = (): (() => void) =>
  onConnected((client) =>
    Stream.runForEach(client.WatchAgentStarts({}), (start) =>
      Effect.sync(() => {
        if (start.undoRemainingMs <= 0) return;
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
