import { actorLine } from "@aftermath/contracts";
import { type ReactNode, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import type { ActiveChat } from "@/dock/dock-store";
import type { SideTab } from "../side-tabs-store";
import { DevicePicker } from "./device-picker";
import {
  type TabDevice,
  type UnavailableReason,
  NOTICE_STREAM_LOST,
  backToPicker,
  cancelOpen,
  openDevice,
  reprobe,
  takeOver,
  useTabDevice,
  wasShown,
} from "./device-store";
import { DeviceView } from "./device-view";

/*
 * The Device side-panel kind (plan 2026-11-30-device-panel, Task 3): a picker, then the chosen
 * device live. One device has one owning chat at a time: another chat's tab shows who has it and
 * offers to take it over.
 */

export const DEVICE_KIND_TITLE = "Device";
export const BOOTING = "Booting…";
const OPENING = "Opening…";
const CANCEL = "Cancel";
const TAKE_OVER = "Take over";
const BACK = "Back";
const inUseBy = (title: string): string => `In use by ${title}`;
/** The ticking boot timer: a cold boot can take minutes on a loaded machine. */
const TICK_MS = 1_000;

const UNAVAILABLE_COPY: Record<UnavailableReason, string> = {
  "unsupported-xcode": "This Xcode version isn't supported yet",
  "foreign-emulator": "Restart with Aftermath to view",
  "not-found": "The device is gone",
  "boot-failed": "The device didn't start",
  "helper-missing": "The device helper is missing from this build",
  "sdk-missing": "The Android SDK wasn't found",
  busy: "The device is starting or stopping. Try again in a moment.",
  "server-stopping": "Aftermath is quitting",
  "owner-only": "Only the owner can start this device. Ask them to open it in this thread.",
  disconnected: "Lost the connection to Aftermath",
  "no-chat": "Open a device from a saved thread in a project you can use",
  error: "Couldn't open the device",
};

function Centered({ testId, children }: { testId: string; children: ReactNode }) {
  return (
    <div data-testid={testId} className="flex h-full flex-col items-center justify-center gap-3 p-4 text-center text-xs text-text-muted">
      {children}
    </div>
  );
}

function Opening({ tabId, state }: { tabId: string; state: Extract<TabDevice, { phase: "opening" }> }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - state.since) / TICK_MS));
  return (
    <Centered testId="device-booting">
      <span className="text-text">{state.device.name}</span>
      <span role="status">
        {state.booting ? BOOTING : OPENING} {seconds} s
      </span>
      <Button data-testid="device-cancel" variant="outline" size="xs" onClick={() => cancelOpen(tabId)}>
        {CANCEL}
      </Button>
    </Centered>
  );
}

export function DeviceTab({ chat, tab }: { chat: ActiveChat; tab: SideTab }) {
  const state = useTabDevice(tab.id);

  // A draft that became a thread keeps its tab: the session moves to the thread's key.
  const liveChatKey = state.phase === "live" ? state.chatKey : null;
  const liveSession = state.phase === "live" ? state.opened.deviceSessionId : null;
  useEffect(() => {
    if (state.phase !== "live" || liveChatKey === chat.key || liveSession === null) return;
    takeOver(tab.id, chat.key, liveSession, state.device);
    // Only a change of the chat key (or a new session) moves it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat.key, liveChatKey, liveSession, tab.id]);

  // Shown again (the tab or the chat is back): ask the server before reusing the capability.
  // Judged once, when this tab's view mounts: later renders of the same mount are not a re-show.
  const [shownBefore] = useState(() => (state.phase === "live" && wasShown(state.attempt) ? state.attempt : null));
  const stale = state.phase === "live" && state.attempt === shownBefore;
  const staleAttempt = stale ? state.attempt : null;
  useEffect(() => {
    if (staleAttempt !== null) reprobe(tab.id, staleAttempt, chat.key, NOTICE_STREAM_LOST);
    // Only a stale grant asks; the chat key is the one shown now.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [staleAttempt, tab.id]);

  let body: ReactNode;
  switch (state.phase) {
    case "picker":
      body = <DevicePicker notice={state.notice} onChoose={(device, booting) => openDevice(tab.id, chat.key, device, booting)} />;
      break;
    case "opening":
      body = <Opening tabId={tab.id} state={state} />;
      break;
    case "in-use":
      body = (
        <Centered testId="device-in-use">
          <span className="text-text">{state.device.name}</span>
          <span>{inUseBy(state.title)}</span>
          {state.actor === undefined ? null : (
            <span data-testid="device-in-use-actor">{actorLine(state.actor)}</span>
          )}
          <div className="flex gap-2">
            <Button
              data-testid="device-take-over"
              variant="outline"
              size="xs"
              onClick={() => takeOver(tab.id, chat.key, state.deviceSessionId, state.device)}
            >
              {TAKE_OVER}
            </Button>
            <Button data-testid="device-back" variant="ghost" size="xs" onClick={() => backToPicker(tab.id)}>
              {BACK}
            </Button>
          </div>
        </Centered>
      );
      break;
    case "unavailable":
      body = (
        <Centered testId="device-unavailable">
          <span className="text-text">{state.device.name}</span>
          <span data-reason={state.reason}>{UNAVAILABLE_COPY[state.reason]}</span>
          <Button data-testid="device-back" variant="ghost" size="xs" onClick={() => backToPicker(tab.id)}>
            {BACK}
          </Button>
        </Centered>
      );
      break;
    case "live":
      body = stale ? (
        <Opening tabId={tab.id} state={{ phase: "opening", device: state.device, booting: false, since: Date.now(), attempt: state.attempt, chatKey: chat.key }} />
      ) : (
        <DeviceView
          key={state.attempt}
          tabId={tab.id}
          device={state.device}
          deviceSessionId={state.opened.deviceSessionId}
          stream={state.opened.stream}
          screen={state.opened.screen}
          buttons={state.opened.buttons}
          attempt={state.attempt}
          chatKey={chat.key}
        />
      );
      break;
  }

  return (
    <div data-testid="device-tab" data-tab-id={tab.id} data-state={state.phase} className="h-full min-h-0">
      {body}
    </div>
  );
}
