import type { DeviceOpened, DevicePlatform } from "@aftermath/contracts";
import { useSyncExternalStore } from "react";
import { call } from "@/data/connection";
import { onTabClosed } from "../side-tabs-store";

/*
 * What each Device tab shows, by tab id, in renderer memory (the device session itself lives in
 * the server). A tab's state outlives its view: a chat switch mid-boot unmounts the view, and the
 * boot's answer still lands here; coming back shows it. Closing the tab ends its session (or
 * cancels its boot, and closes a session that landed anyway).
 */

export interface DeviceRef {
  readonly platform: DevicePlatform;
  readonly id: string;
  readonly name: string;
}

export type TabDevice =
  | { readonly phase: "picker"; readonly notice?: string }
  | {
      readonly phase: "opening";
      readonly device: DeviceRef;
      /** The device was not running: this open boots it. */
      readonly booting: boolean;
      readonly since: number;
      readonly attempt: number;
      readonly chatKey: string;
    }
  | {
      readonly phase: "in-use";
      readonly device: DeviceRef;
      readonly title: string;
      readonly deviceSessionId: string;
    }
  | { readonly phase: "unavailable"; readonly device: DeviceRef; readonly reason: UnavailableReason }
  | {
      readonly phase: "live";
      readonly device: DeviceRef;
      readonly opened: DeviceOpened;
      /** The chat the server has as the session's owner. */
      readonly chatKey: string;
      /** Bumped by every new grant: the view reconnects with the new capability. */
      readonly attempt: number;
    };

export type UnavailableReason =
  | "unsupported-xcode"
  | "foreign-emulator"
  | "not-found"
  | "boot-failed"
  | "helper-missing"
  | "sdk-missing"
  | "busy"
  | "server-stopping"
  | "disconnected"
  | "error";

const PICKER: TabDevice = { phase: "picker" };

/** Notices the picker shows after a session ended on its own. */
export const NOTICE_DEVICE_GONE = "The device stopped";
export const NOTICE_STREAM_LOST = "The device's picture stopped";

const states = new Map<string, TabDevice>();
const listeners = new Set<() => void>();
let attempts = 0;

const emit = (): void => {
  for (const l of listeners) l();
};
const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};
const set = (tabId: string, next: TabDevice): void => {
  states.set(tabId, next);
  emit();
};
export const deviceOf = (tabId: string): TabDevice => states.get(tabId) ?? PICKER;
/** Whether the tab's state is still held: a closed tab's is dropped, so an answer for it is stale. */
const alive = (tabId: string): boolean => states.has(tabId);

export const useTabDevice = (tabId: string): TabDevice =>
  useSyncExternalStore(subscribe, () => deviceOf(tabId));

const tagOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "_tag" in error ? String((error as { _tag: unknown })._tag) : "error";

const UNAVAILABLE: ReadonlySet<string> = new Set<UnavailableReason>([
  "unsupported-xcode",
  "foreign-emulator",
  "not-found",
  "boot-failed",
  "helper-missing",
  "sdk-missing",
  "busy",
  "server-stopping",
]);

const closeSession = (deviceSessionId: string): void => {
  void call((c) => c.CloseDevice({ deviceSessionId }));
};

/** The answer of an `OpenDevice` or `TakeOverDevice` for `tabId`'s attempt `attempt`. */
const land = (
  tabId: string,
  attempt: number,
  device: DeviceRef,
  chatKey: string,
  result: Awaited<ReturnType<typeof openCall>>,
): void => {
  const current = deviceOf(tabId);
  const stale = !alive(tabId) || current.phase !== "opening" || current.attempt !== attempt;
  if (result.ok) {
    // A boot cancelled (or a tab closed) after the device came up anyway: let it go again.
    if (stale) closeSession(result.value.deviceSessionId);
    else set(tabId, { phase: "live", device, opened: result.value, chatKey, attempt });
    return;
  }
  if (stale) return;
  const error = result.error as Record<string, unknown>;
  const tag = tagOf(error);
  if (tag === "DeviceInUse") {
    set(tabId, {
      phase: "in-use",
      device,
      title: String(error["title"] ?? ""),
      deviceSessionId: String(error["deviceSessionId"] ?? ""),
    });
    return;
  }
  const reason = String(error["reason"] ?? "");
  if (tag === "DeviceUnavailable" && reason === "cancelled") {
    set(tabId, PICKER);
    return;
  }
  set(tabId, {
    phase: "unavailable",
    device,
    reason: tag === "Disconnected" ? "disconnected" : UNAVAILABLE.has(reason) ? (reason as UnavailableReason) : "error",
  });
};

const openCall = (device: DeviceRef, chatKey: string) =>
  call((c) => c.OpenDevice({ platform: device.platform, id: device.id, chatKey }));

/** Opens (booting when needed) `device` for the tab's chat. */
export const openDevice = (tabId: string, chatKey: string, device: DeviceRef, booting: boolean): void => {
  hookLifecycle();
  const attempt = ++attempts;
  set(tabId, { phase: "opening", device, booting, since: Date.now(), attempt, chatKey });
  void openCall(device, chatKey).then((result) => land(tabId, attempt, device, chatKey, result));
};

/** Stops the tab's boot: the picker shows at once; a session that lands anyway is closed. */
export const cancelOpen = (tabId: string): void => {
  const current = deviceOf(tabId);
  if (current.phase !== "opening") return;
  const { device, chatKey } = current;
  set(tabId, PICKER);
  void call((c) => c.CancelDeviceOpen({ platform: device.platform, id: device.id, chatKey }));
};

/** Moves the device the tab shows as in use (or its own session, to a new chat key) to `chatKey`. */
export const takeOver = (tabId: string, chatKey: string, deviceSessionId: string, device: DeviceRef): void => {
  hookLifecycle();
  const attempt = ++attempts;
  set(tabId, { phase: "opening", device, booting: false, since: Date.now(), attempt, chatKey });
  void call((c) => c.TakeOverDevice({ deviceSessionId, chatKey })).then((result) => {
    const current = deviceOf(tabId);
    const stale = !alive(tabId) || current.phase !== "opening" || current.attempt !== attempt;
    if (stale) {
      if (result.ok) closeSession(result.value.deviceSessionId);
      return;
    }
    if (result.ok) set(tabId, { phase: "live", device, opened: result.value, chatKey, attempt });
    // The session ended meanwhile: the device is free (or gone); the picker says which.
    else set(tabId, tagOf(result.error) === "Disconnected" ? { phase: "unavailable", device, reason: "disconnected" } : PICKER);
  });
};

/** The tab's live session ended on the server's side, or its stream is gone: the picker again. */
export const sessionLost = (tabId: string, attempt: number, notice?: string): void => {
  const current = deviceOf(tabId);
  if (current.phase !== "live" || current.attempt !== attempt) return;
  set(tabId, notice === undefined ? PICKER : { phase: "picker", notice });
};

/** Another chat took the device over: show who has it now (asking the server, which boots nothing for a running session). */
export const sessionTakenOver = (tabId: string, attempt: number, chatKey: string): void => {
  const current = deviceOf(tabId);
  if (current.phase !== "live" || current.attempt !== attempt) return;
  const device = current.device;
  const next = ++attempts;
  set(tabId, { phase: "opening", device, booting: false, since: Date.now(), attempt: next, chatKey });
  void openCall(device, chatKey).then((result) => land(tabId, next, device, chatKey, result));
};

/** The owner closed the device view: the session ends, the picker shows. */
export const closeDevice = (tabId: string): void => {
  const current = deviceOf(tabId);
  if (current.phase === "live") closeSession(current.opened.deviceSessionId);
  set(tabId, PICKER);
};

export const backToPicker = (tabId: string): void => set(tabId, PICKER);

let hooked = false;
/** Once, before the first open: a closed tab ends its session or cancels its boot. */
const hookLifecycle = (): void => {
  if (hooked) return;
  hooked = true;
  onTabClosed((tab) => {
    const current = states.get(tab.id);
    states.delete(tab.id);
    if (current === undefined) return;
    if (current.phase === "live") closeSession(current.opened.deviceSessionId);
    else if (current.phase === "opening") {
      const { device, chatKey } = current;
      void call((c) => c.CancelDeviceOpen({ platform: device.platform, id: device.id, chatKey }));
    }
  });
};
