import type { ShellEvent } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { onConnected } from "@/data/connection";
import { whenDockReady } from "@/dock/dock-ready";
import { openThread, openThreadBesideBoard } from "@/dock/dock-store";
import { isRemoteWindow } from "@/remote/remote-config";
import { closeSettings } from "@/settings/settings-store";
import { openCardTarget } from "@/spotlight/openers";
import { runDock } from "@/voice/voice-targets";

/*
 * Server → renderer shell events (`WatchShellEvents` locally; `WatchRemoteNotifications` in a
 * remote host window, AFT-636): one subscription for the app's life, re-opened on every reconnect.
 */

/**
 * A clicked notification or menu bar item (AFT-657): focus the thread's panel, or open it (a card's
 * chat beside its board), a card's drawer, a new chat, or Settings.
 */
const act = (event: ShellEvent): void => {
  switch (event.type) {
    case "focus-thread":
      if (event.cardId !== null) openThreadBesideBoard(event.threadId, event.projectId);
      else openThread(event.threadId, event.projectId);
      return;
    case "open-card":
      openCardTarget(event.cardId, event.projectId);
      return;
    case "new-chat":
      // As ⌘T with the focus in the dock: Settings would cover the chat, and ⌘T in the side column opens a side tab.
      closeSettings();
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      runDock("new-tab");
      return;
    case "open-settings":
      runDock("settings");
      return;
  }
};

/** The event may be what opened this window: it waits until the saved layout is back, or it would be lost under it. */
export const handleShellEvent = (event: ShellEvent): void => whenDockReady(() => act(event));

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
