import type { ShellEvent } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { onConnected } from "@/data/connection";
import { openThread, openThreadBesideBoard } from "@/dock/dock-store";
import { isRemoteWindow } from "@/remote/remote-config";

/*
 * Server → renderer shell events (`WatchShellEvents` locally; `WatchRemoteNotifications` in a
 * remote host window, AFT-636): one subscription for the app's life, re-opened on every reconnect.
 */

/** A clicked notification: focus the thread's panel, or open it (a card's chat beside its board). */
export const handleShellEvent = (event: ShellEvent): void => {
  if (event.type !== "focus-thread") return;
  if (event.cardId !== null) openThreadBesideBoard(event.threadId, event.projectId);
  else openThread(event.threadId, event.projectId);
};

/** Starts the subscription; returns the disposer. */
export const startShellEvents = (): (() => void) => {
  if (isRemoteWindow()) {
    const offClick = window.aftermathShell?.onRemoteNotificationClick?.((target) =>
      handleShellEvent({ type: "focus-thread", projectId: target.projectId, threadId: target.threadId, cardId: target.cardId }),
    );
    const offStream = onConnected((client) =>
      Stream.runForEach(client.WatchRemoteNotifications({}), (n) =>
        Effect.sync(() => window.aftermathShell?.showRemoteNotification?.(n)),
      ),
    );
    return () => {
      offClick?.();
      offStream();
    };
  }
  return onConnected((client) =>
    Stream.runForEach(client.WatchShellEvents({}), (event) =>
      Effect.sync(() => handleShellEvent(event)),
    ),
  );
};
