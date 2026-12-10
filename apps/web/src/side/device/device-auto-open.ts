import { DEVICE_REF_PARAM, DEVICE_SHOW_TOOLS, type DeviceList, resolveListedDevice, type ThreadEvent } from "@aftermath/contracts";
import { call } from "@/data/connection";
import { getThreadMeta } from "@/data/store";
import type { ThreadView } from "@/data/thread-view";
import { onThreadFold } from "@/data/use-thread";
import { getSideLayout, toggleRight } from "../side-layout-store";
import { activateTab, appendBackgroundTab, sideTabsOf } from "../side-tabs-store";
import { type DeviceRef, deviceOf, showDevice } from "./device-store";

/*
 * Card 2026-12-08: Claude's `device_open` / `device_boot` in an owner chat opened a device of the
 * panel for that chat on the server; here the chat's Device tab follows. Once the tool's result is
 * in (and only a success), the chat's set gets a Device tab showing that device: the one already
 * showing it, else one in its picker (or an in-use / unavailable page), else a new one. The tab's
 * open asks the server like the owner's pick does, and gets the chat's own session back (nothing
 * boots twice). `device_open` brings the tab to the front and opens the column; `device_boot`
 * leaves it in the background. Driven by folded batches, as the Tasks tab is: only results that
 * came in after the view was first held, or while their turn still runs (never history).
 */

const SHOW = new Set<string>(DEVICE_SHOW_TOOLS);
const FRONT = DEVICE_SHOW_TOOLS[0];

/** How many followed tool calls are remembered: a replay comes right after its batch, never hundreds later. */
export const FOLLOWED_MAX = 256;

/**
 * Records `key` in `seen` (insertion-ordered), forgetting the oldest past `max`, so the set stays
 * bounded for as long as the renderer runs. True when it was not there yet.
 */
export const rememberOnce = (seen: Set<string>, key: string, max = FOLLOWED_MAX): boolean => {
  if (seen.has(key)) return false;
  seen.add(key);
  for (const old of seen) {
    if (seen.size <= max) break;
    seen.delete(old);
  }
  return true;
};

/** Tool calls already followed (a replay of the same batch must not open the tab again). */
const followed = new Set<string>();

const liveResult = (threadId: string, e: ThreadEvent, view: ThreadView, heldSince: number): boolean => {
  const at = Date.parse(e.at);
  if (Number.isFinite(at) && at >= heldSince) return true;
  const running = view.turns.findLast((t) => t.turnId === e.turnId)?.state === "running";
  return running && (getThreadMeta(threadId)?.status ?? "idle") !== "idle";
};

/** The `device_open` / `device_boot` call a result answers: its name and device argument. */
const callOf = (view: ThreadView, e: ThreadEvent): { name: string; ref: string } | null => {
  if (e.body.type !== "tool-result") return null;
  const id = e.body.toolCallId;
  const turn = view.turns.findLast((t) => t.turnId === e.turnId);
  const part = turn?.parts.find((p) => p.kind === "tool" && p.toolCallId === id);
  if (part === undefined || part.kind !== "tool" || !SHOW.has(part.name)) return null;
  const input = part.input as Record<string, unknown> | null;
  const ref = input !== null && typeof input === "object" ? input[DEVICE_REF_PARAM] : undefined;
  return typeof ref === "string" && ref.trim() !== "" ? { name: part.name, ref } : null;
};

const same = (a: DeviceRef, b: DeviceRef): boolean => a.platform === b.platform && a.id === b.id;

/** The chat's Device tab that is to show `device` (see the header), added when there is none. */
export const deviceTabFor = (chatKey: string, device: DeviceRef): { tabId: string; showing: boolean } => {
  const tabs = sideTabsOf(chatKey).filter((t) => t.kind === "device");
  const showing = tabs.find((t) => {
    const s = deviceOf(t.id);
    return (s.phase === "live" || s.phase === "opening") && same(s.device, device);
  });
  if (showing !== undefined) return { tabId: showing.id, showing: true };
  const free = tabs.find((t) => {
    const s = deviceOf(t.id);
    return s.phase === "picker" || s.phase === "unavailable" || s.phase === "in-use";
  });
  return { tabId: free?.id ?? appendBackgroundTab(chatKey, "device"), showing: false };
};

/** Shows the listed device `ref` in the chat's Device tab (in front when `front`). */
export const followDeviceTool = async (chatKey: string, ref: string, front: boolean): Promise<void> => {
  const listed = await call((c) => c.ListDevices({}));
  if (!listed.ok) return;
  const d = resolveListedDevice(listed.value as DeviceList, ref);
  if (d === null) return;
  const device: DeviceRef = { platform: d.platform, id: d.id, name: d.name };
  const { tabId, showing } = deviceTabFor(chatKey, device);
  if (!showing) showDevice(tabId, chatKey, device);
  if (front) {
    activateTab(chatKey, tabId);
    if (!getSideLayout().rightOpen) toggleRight();
  }
};

/** Starts following the device tools' results; returns the stop. */
export const installDeviceAutoOpen = (): (() => void) =>
  onThreadFold((threadId, events, view, heldSince) => {
    for (const e of events) {
      if (e.body.type !== "tool-result" || e.body.isError || e.body.parentToolCallId !== undefined) continue;
      const key = `${threadId}:${e.body.toolCallId}`;
      if (followed.has(key) || !liveResult(threadId, e, view, heldSince)) continue;
      const c = callOf(view, e);
      if (c === null) continue;
      rememberOnce(followed, key);
      void followDeviceTool(threadId, c.ref, c.name === FRONT);
    }
  });
