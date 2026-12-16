import { DEVICE_REF_PARAM, DEVICE_SHOW_TOOLS, type DeviceList, resolveListedDevice } from "@aftermath/contracts";
import { call } from "@/data/connection";
import { getSideLayout, toggleRight } from "../side-layout-store";
import type { RevealTarget } from "../side-reveal";
import { activateTab, appendBackgroundTab, sideTabsOf } from "../side-tabs-store";
import { type DeviceRef, deviceOf, showDevice } from "./device-store";

/*
 * Card 2026-12-08: Claude's `device_open` / `device_boot` in an owner chat opened a device of the
 * panel for that chat on the server; here the chat's Device tab follows. Once the tool's result is
 * in (and only a success), the chat's set gets a Device tab showing that device: the one already
 * showing it, else one in its picker (or an in-use / unavailable page), else a new one. The tab's
 * open asks the server like the owner's pick does, and gets the chat's own session back (nothing
 * boots twice). Card AFT-548: the results are followed by the shared side-panel reveal
 * (`side-reveal.ts`), which brings the tab to the front when the call shows (`device_open`,
 * `device_install_app`, `device_launch_app`, `device_open_url` by default; `device_boot` and the
 * reads only with show: true).
 */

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
export const followDeviceTool = async (chatKey: string, ref: string, front: boolean): Promise<string | null> => {
  const listed = await call((c) => c.ListDevices({}));
  if (!listed.ok) return null;
  const d = resolveListedDevice(listed.value as DeviceList, ref);
  if (d === null) return null;
  const device: DeviceRef = { platform: d.platform, id: d.id, name: d.name };
  const { tabId, showing } = deviceTabFor(chatKey, device);
  if (!showing) showDevice(tabId, chatKey, device);
  if (front) {
    activateTab(chatKey, tabId);
    if (!getSideLayout().rightOpen) toggleRight();
  }
  return tabId;
};

const OPENS = new Set<string>(DEVICE_SHOW_TOOLS);

/**
 * The Device tab a device tool's call is about (the side-panel reveal's target, `side-reveal.ts`):
 * `device_open` / `device_boot` put the listed device in the chat's Device tab first; the others
 * (install, launch, open a URL, the reads) act on the chat's live device, whose tab it is.
 */
export const deviceRevealTarget: RevealTarget = async (chatKey, c) => {
  if (OPENS.has(c.name)) {
    const input = c.input as Record<string, unknown> | null;
    const ref = input !== null && typeof input === "object" ? input[DEVICE_REF_PARAM] : undefined;
    return typeof ref === "string" && ref.trim() !== "" ? followDeviceTool(chatKey, ref, false) : null;
  }
  const tabs = sideTabsOf(chatKey).filter((t) => t.kind === "device");
  const live = tabs.find((t) => {
    const s = deviceOf(t.id);
    return s.phase === "live" && s.chatKey === chatKey;
  });
  return live?.id ?? null;
};
