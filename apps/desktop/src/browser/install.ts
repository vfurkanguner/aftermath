import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent } from "electron";
import { BROWSER_URL_MAX } from "@aftermath/contracts";
import {
  BROWSER_ACTION_CHANNEL,
  BROWSER_ACTIONS,
  BROWSER_CLOSE_CHANNEL,
  BROWSER_EVENT_CHANNEL,
  BROWSER_HIDE_CHANNEL,
  BROWSER_NAVIGATE_CHANNEL,
  BROWSER_REKEY_CHANNEL,
  BROWSER_SHOW_CHANNEL,
  BROWSER_STATE_CHANNEL,
  type BrowserAction,
  type BrowserRect,
  type BrowserState,
} from "../ipc.js";
import { isAppPage } from "../window.js";
import { BrowserPanes } from "./panes.js";

/*
 * The browser pane's IPC for one window (spec 2026-12-07 §2): every handler takes only the app's
 * own page's main frame (a browser page or a render frame can never call one), and checks its
 * payload's shape and sizes before acting.
 */

const KEY_MAX = 256;
const RECT_MAX = 100_000;

const fromApp = (event: IpcMainEvent | IpcMainInvokeEvent): boolean => {
  const frame = event.senderFrame;
  return frame !== null && frame.parent === null && isAppPage(frame.url);
};

const record = (payload: unknown): Record<string, unknown> | null =>
  typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : null;

const key = (value: unknown): string | null => (typeof value === "string" && value !== "" && value.length <= KEY_MAX ? value : null);

const rect = (value: unknown): BrowserRect | null => {
  const r = record(value);
  if (r === null) return null;
  const nums = [r["x"], r["y"], r["width"], r["height"]];
  if (!nums.every((n) => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= RECT_MAX)) return null;
  return { x: r["x"] as number, y: r["y"] as number, width: r["width"] as number, height: r["height"] as number };
};

/** Installs the handlers on `win` and returns its panes (the agent's commands run on them). */
export const installBrowserIpc = (win: BrowserWindow): BrowserPanes => {
  const panes = new BrowserPanes(win, (event) => {
    if (!win.isDestroyed()) win.webContents.send(BROWSER_EVENT_CHANNEL, event);
  });
  const ipc = win.webContents.ipc;
  ipc.on(BROWSER_SHOW_CHANNEL, (event, payload: unknown) => {
    const p = record(payload);
    if (!fromApp(event) || p === null) return;
    const chatKey = key(p["chatKey"]);
    const projectId = key(p["projectId"]);
    const bounds = rect(p["rect"]);
    if (chatKey === null || projectId === null || bounds === null) return;
    panes.show(chatKey, projectId, bounds);
  });
  ipc.on(BROWSER_HIDE_CHANNEL, (event, payload: unknown) => {
    const chatKey = key(record(payload)?.["chatKey"]);
    if (fromApp(event) && chatKey !== null) panes.hide(chatKey);
  });
  ipc.on(BROWSER_CLOSE_CHANNEL, (event, payload: unknown) => {
    const chatKey = key(record(payload)?.["chatKey"]);
    if (fromApp(event) && chatKey !== null) panes.close(chatKey);
  });
  ipc.on(BROWSER_REKEY_CHANNEL, (event, payload: unknown) => {
    const p = record(payload);
    const from = key(p?.["from"]);
    const to = key(p?.["to"]);
    if (fromApp(event) && from !== null && to !== null) panes.rekey(from, to);
  });
  ipc.on(BROWSER_ACTION_CHANNEL, (event, payload: unknown) => {
    const p = record(payload);
    const chatKey = key(p?.["chatKey"]);
    const action = p?.["action"];
    if (!fromApp(event) || chatKey === null || !(BROWSER_ACTIONS as ReadonlyArray<unknown>).includes(action)) return;
    panes.action(chatKey, action as BrowserAction);
  });
  ipc.handle(BROWSER_NAVIGATE_CHANNEL, (event, payload: unknown): boolean => {
    const p = record(payload);
    const chatKey = key(p?.["chatKey"]);
    const projectId = key(p?.["projectId"]);
    const url = p?.["url"];
    if (!fromApp(event) || chatKey === null || projectId === null || typeof url !== "string" || url.length > BROWSER_URL_MAX) return false;
    return panes.navigate(chatKey, projectId, url);
  });
  ipc.handle(BROWSER_STATE_CHANNEL, (event, payload: unknown): BrowserState | null => {
    const chatKey = key(record(payload)?.["chatKey"]);
    return fromApp(event) && chatKey !== null ? panes.state(chatKey) : null;
  });
  return panes;
};
