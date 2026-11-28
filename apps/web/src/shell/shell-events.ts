import type { ShellEvent } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { onConnected } from "@/data/connection";
import { openThread, openThreadBesideBoard } from "@/dock/dock-store";

/*
 * Server → renderer shell events (`WatchShellEvents`): one subscription for the app's life,
 * re-opened by the connection on every reconnect. The server emits only on a notification
 * click; nothing here polls.
 */

/** A clicked notification: focus the thread's panel, or open it (a card's chat beside its board). */
export const handleShellEvent = (event: ShellEvent): void => {
  if (event.type !== "focus-thread") return;
  if (event.cardId !== null) openThreadBesideBoard(event.threadId, event.projectId);
  else openThread(event.threadId, event.projectId);
};

/** Starts the subscription; returns the disposer. */
export const startShellEvents = (): (() => void) =>
  onConnected((client) =>
    Stream.runForEach(client.WatchShellEvents({}), (event) =>
      Effect.sync(() => handleShellEvent(event)),
    ),
  );
