import type { Actor, DeviceOpened, DevicePlatform } from "@aftermath/contracts";
import { Effect } from "effect";
import { useSyncExternalStore } from "react";
import { call, onConnected } from "@/data/connection";
import { DIAGNOSTICS_ENABLED } from "@/diagnostics-gate";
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
      /** Remote access (Task 12): the paired account whose take-over gave it to that chat. */
      readonly actor?: Actor;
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
  /** Final wave I6: a person (a paired non-owner) never boots a device. */
  | "owner-only"
  | "disconnected"
  /**
   * Remote access, Task 12 fix round 1 (M8): in a host's window a person opened a device from a chat
   * the host does not count as theirs: a draft (no project yet), or a chat of a project no longer
   * granted to them (the host answers both alike).
   */
  | "no-chat"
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
  const previous = states.get(tabId);
  if (previous?.phase === "live" && (next.phase !== "live" || next.attempt !== previous.attempt)) {
    shownAttempts.delete(previous.attempt);
  }
  states.set(tabId, next);
  emit();
  recheckDeferred();
};
/** Every Device tab's change (the "Open" page names the chat's device). */
export const subscribeDeviceStates = subscribe;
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
  "owner-only",
]);

const closeSession = (deviceSessionId: string): void => {
  void call((c) => c.CloseDevice({ deviceSessionId }));
};

/*
 * A session is released only when nothing holds it. The server hands a chat's own session back
 * on every open and take-over, so a stale answer (a boot cancelled after it had finished, a
 * re-key effect run twice) can carry the very session a newer attempt holds, or is about to.
 * Such an answer's session is closed only once no tab shows it live and no tab is still opening
 * the same device; until then it waits here, and every state change looks again.
 */
const deferred = new Map<string, DeviceRef>();

const holds = (s: TabDevice, deviceSessionId: string): boolean =>
  s.phase === "live" && s.opened.deviceSessionId === deviceSessionId;
const awaits = (s: TabDevice, device: DeviceRef): boolean =>
  s.phase === "opening" && s.device.platform === device.platform && s.device.id === device.id;

const releaseIfOrphan = (deviceSessionId: string, device: DeviceRef): void => {
  const all = [...states.values()];
  if (all.some((s) => holds(s, deviceSessionId))) {
    deferred.delete(deviceSessionId);
    return;
  }
  if (all.some((s) => awaits(s, device))) {
    deferred.set(deviceSessionId, device);
    return;
  }
  deferred.delete(deviceSessionId);
  closeSession(deviceSessionId);
};

function recheckDeferred(): void {
  if (deferred.size === 0) return;
  // Deleting the entry being visited is safe in a Map iteration.
  for (const [id, device] of deferred) releaseIfOrphan(id, device);
}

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
    // A boot cancelled (or a tab closed) after the device came up anyway: let it go again,
    // unless a newer attempt holds (or may get) that same session.
    if (stale) releaseIfOrphan(result.value.deviceSessionId, device);
    else set(tabId, { phase: "live", device, opened: result.value, chatKey, attempt });
    return;
  }
  if (stale) return;
  const error = result.error as Record<string, unknown>;
  const tag = tagOf(error);
  if (tag === "DeviceInUse") {
    const actor = error["actor"] as Actor | undefined;
    set(tabId, {
      phase: "in-use",
      device,
      title: String(error["title"] ?? ""),
      deviceSessionId: String(error["deviceSessionId"] ?? ""),
      ...(actor !== undefined && typeof actor.name === "string" ? { actor } : {}),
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
    reason:
      tag === "Disconnected"
        ? "disconnected"
        : tag === "NotFound" && error["what"] === "chat"
          ? "no-chat"
          : UNAVAILABLE.has(reason)
            ? (reason as UnavailableReason)
            : "error",
  });
};

const openCall = (device: DeviceRef, chatKey: string) =>
  call((c) => c.OpenDevice({ platform: device.platform, id: device.id, chatKey }));

/**
 * Test-only, in an unpackaged diagnostics run (never in a shipped app): E2E can hold the next
 * `OpenDevice` answer back before it lands (`__aftermathHoldNextOpenMs`) to make the stale-answer
 * race (review I3) on purpose, and reads when each open landed (`__aftermathLandedOpens`).
 */
interface OpenProbe {
  __aftermathHoldNextOpenMs?: number;
  __aftermathLandedOpens?: { at: number; session: string | null }[];
}
const probe = (): OpenProbe | null => (DIAGNOSTICS_ENABLED ? (window as unknown as OpenProbe) : null);
const takeHold = (): number => {
  const p = probe();
  const ms = p?.__aftermathHoldNextOpenMs ?? 0;
  if (p !== null) p.__aftermathHoldNextOpenMs = 0;
  return ms;
};
const noteLanded = (session: string | null): void => {
  const p = probe();
  if (p === null) return;
  (p.__aftermathLandedOpens ??= []).push({ at: Date.now(), session });
};

/** Opens (booting when needed) `device` for the tab's chat. */
export const openDevice = (tabId: string, chatKey: string, device: DeviceRef, booting: boolean): void => {
  hookLifecycle();
  const attempt = ++attempts;
  set(tabId, { phase: "opening", device, booting, since: Date.now(), attempt, chatKey });
  const hold = takeHold();
  void openCall(device, chatKey)
    .then((result) => (hold > 0 ? new Promise<typeof result>((r) => setTimeout(() => r(result), hold)) : result))
    .then((result) => {
      noteLanded(result.ok ? result.value.deviceSessionId : null);
      land(tabId, attempt, device, chatKey, result);
    });
};

/**
 * Card 2026-12-08: Claude opened `device` for the chat (`device_open` / `device_boot`): the tab
 * (never one live on another device) asks for it like the owner's pick, and the server hands the
 * chat's own session back. A tab already showing or opening it is left alone.
 */
export const showDevice = (tabId: string, chatKey: string, device: DeviceRef): void => {
  const current = deviceOf(tabId);
  const showing =
    (current.phase === "live" || current.phase === "opening") &&
    current.device.platform === device.platform &&
    current.device.id === device.id;
  if (showing || current.phase === "live") return;
  openDevice(tabId, chatKey, device, false);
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
      if (result.ok) releaseIfOrphan(result.value.deviceSessionId, device);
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

/**
 * The tab's stream was refused (its capability is dead) or another chat took the device over:
 * ask again what the device is now. A device still running gets an `OpenDevice` (it boots
 * nothing: the answer is this chat's session, or `In use by …` with the other chat's title); a
 * stopped one shows the picker with `notice`. Never boots a device the owner shut down. While
 * there is no connection nothing can be asked: the tab stays opening and asks once it is back.
 */
export const reprobe = (tabId: string, attempt: number, chatKey: string, notice: string): void => {
  const current = deviceOf(tabId);
  if (current.phase !== "live" || current.attempt !== attempt) return;
  const device = current.device;
  const next = ++attempts;
  set(tabId, { phase: "opening", device, booting: false, since: Date.now(), attempt: next, chatKey });
  const waiting = (): boolean => {
    const now = deviceOf(tabId);
    return now.phase === "opening" && now.attempt === next;
  };
  const ask = async (): Promise<void> => {
    while (waiting()) {
      const r = await call((c) => c.ListDevices({}));
      if (!waiting()) return;
      if (!r.ok && tagOf(r.error) === "Disconnected") {
        await reconnected();
        continue;
      }
      const running =
        r.ok &&
        (device.platform === "ios"
          ? r.value.ios.some((d) => d.udid === device.id && d.state === "booted")
          : r.value.android.some((d) => d.avd === device.id && d.state === "running"));
      if (!running) {
        set(tabId, { phase: "picker", notice });
        return;
      }
      const result = await openCall(device, chatKey);
      if (!result.ok && tagOf(result.error) === "Disconnected") {
        await reconnected();
        continue;
      }
      land(tabId, next, device, chatKey, result);
      return;
    }
  };
  void ask();
};

/** A call can fail just before the drop is known: this pause keeps it from being asked again at once. */
const DROP_SETTLE_MS = 250;
/** Resolves at the next connection (at once when there is one after the pause). */
const reconnected = async (): Promise<void> => {
  await new Promise((done) => setTimeout(done, DROP_SETTLE_MS));
  let off = (): void => undefined;
  await new Promise<void>((done) => {
    off = onConnected(() => Effect.sync(done));
  });
  off();
};

/**
 * Grants whose view has been shown. A view shown again later (the tab or chat comes back) asks
 * the server first instead of reusing the old capability: another chat may have taken the device
 * meanwhile, and a socket to a dead capability fails loudly in the console.
 */
const shownAttempts = new Set<number>();
export const wasShown = (attempt: number): boolean => shownAttempts.has(attempt);
export const markShown = (attempt: number): void => {
  shownAttempts.add(attempt);
};

/** The owner closed the device view: the session ends, the picker shows. */
export const closeDevice = (tabId: string): void => {
  const current = deviceOf(tabId);
  set(tabId, PICKER);
  // Another Device tab of the same chat may show the same session: it stays.
  if (current.phase === "live") releaseIfOrphan(current.opened.deviceSessionId, current.device);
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
    if (current?.phase === "live") shownAttempts.delete(current.attempt);
    // A session deferred while this tab was opening the same device may be free to close now.
    recheckDeferred();
    if (current === undefined) return;
    if (current.phase === "live") releaseIfOrphan(current.opened.deviceSessionId, current.device);
    else if (current.phase === "opening") {
      const { device, chatKey } = current;
      void call((c) => c.CancelDeviceOpen({ platform: device.platform, id: device.id, chatKey }));
    }
  });
};
