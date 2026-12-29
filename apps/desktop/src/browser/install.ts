import { app, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";
import { BROWSER_TAB_CAP_MAX, BROWSER_URL_MAX } from "@aftermath/contracts";
import {
  BROWSER_ACTION_CHANNEL,
  BROWSER_ACTIONS,
  BROWSER_CLOSE_CHANNEL,
  BROWSER_EVENT_CHANNEL,
  BROWSER_HIDE_CHANNEL,
  BROWSER_NAVIGATE_CHANNEL,
  BROWSER_REKEY_CHANNEL,
  BROWSER_REVEAL_DOWNLOAD_CHANNEL,
  BROWSER_SHOW_CHANNEL,
  BROWSER_STATE_CHANNEL,
  BROWSER_TABS_CHANNEL,
  type BrowserAction,
  type BrowserRect,
  type BrowserState,
  type BrowserTabHint,
} from "../ipc.js";
import { isAppPage } from "../window.js";
import { BrowserPanes, type BrowserPanesOptions } from "./panes.js";

/*
 * The browser pane's IPC for one window (spec 2026-12-07 §2): every handler takes only the app's
 * own page's main frame (a browser page or a render frame can never call one), and checks its
 * payload's shape and sizes before acting.
 */

const KEY_MAX = 256;
const RECT_MAX = 100_000;
/** The most tabs one registration lists (above any cap the settings allow). */
const TABS_MAX = BROWSER_TAB_CAP_MAX * 4;
const TITLE_MAX = 300;
/** Unpackaged test runs only: how soon an unused tab is unloaded (ms), instead of 30 min. */
const DISCARD_ENV = "AFTERMATH_TEST_BROWSER_DISCARD_MS";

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

const hint = (value: unknown): BrowserTabHint | null => {
  const r = record(value);
  const id = key(r?.["id"]);
  if (r === null || id === null) return null;
  const url = r["url"];
  const title = r["title"];
  return {
    id,
    ...(typeof url === "string" && url.length <= BROWSER_URL_MAX ? { url } : {}),
    ...(typeof title === "string" ? { title: title.slice(0, TITLE_MAX) } : {}),
  };
};

const discardAfterMs = (): number | undefined => {
  const ms = Number(process.env[DISCARD_ENV]);
  return !app.isPackaged && Number.isFinite(ms) && ms > 0 ? ms : undefined;
};

/** Installs the handlers on `win` and returns its panes (the agent's commands run on them). */
export const installBrowserIpc = (win: BrowserWindow, away: Pick<BrowserPanesOptions, "sessionFor" | "used">): BrowserPanes => {
  const discard = discardAfterMs();
  const panes = new BrowserPanes(
    win,
    (event) => {
      if (!win.isDestroyed()) win.webContents.send(BROWSER_EVENT_CHANNEL, event);
    },
    { ...away, ...(discard === undefined ? {} : { discardAfterMs: discard }) },
  );
  const ipc = win.webContents.ipc;
  /** `{ chatKey, tabId }` of a payload from the app's own page, or `null`. */
  const target = (event: IpcMainEvent | IpcMainInvokeEvent, p: Record<string, unknown> | null): { chatKey: string; tabId: string } | null => {
    const chatKey = key(p?.["chatKey"]);
    const tabId = key(p?.["tabId"]);
    return fromApp(event) && chatKey !== null && tabId !== null ? { chatKey, tabId } : null;
  };
  ipc.on(BROWSER_SHOW_CHANNEL, (event, payload: unknown) => {
    const p = record(payload);
    const t = target(event, p);
    const projectId = key(p?.["projectId"]);
    const bounds = rect(p?.["rect"]);
    if (t === null || projectId === null || bounds === null) return;
    panes.show(t.chatKey, t.tabId, projectId, bounds);
  });
  ipc.on(BROWSER_HIDE_CHANNEL, (event, payload: unknown) => {
    const t = target(event, record(payload));
    if (t !== null) panes.hide(t.chatKey, t.tabId);
  });
  ipc.on(BROWSER_CLOSE_CHANNEL, (event, payload: unknown) => {
    const t = target(event, record(payload));
    if (t !== null) panes.close(t.chatKey, t.tabId);
  });
  ipc.on(BROWSER_TABS_CHANNEL, (event, payload: unknown) => {
    const p = record(payload);
    const chatKey = key(p?.["chatKey"]);
    const list = p?.["tabs"];
    const active = p?.["active"] === null ? null : key(p?.["active"]);
    const cap = p?.["cap"];
    if (!fromApp(event) || chatKey === null || !Array.isArray(list) || list.length > TABS_MAX || typeof cap !== "number") return;
    const hints = list.map(hint);
    if (hints.some((h) => h === null)) return;
    panes.sync(chatKey, hints as BrowserTabHint[], active, cap);
  });
  ipc.on(BROWSER_REKEY_CHANNEL, (event, payload: unknown) => {
    const p = record(payload);
    const from = key(p?.["from"]);
    const to = key(p?.["to"]);
    if (fromApp(event) && from !== null && to !== null) panes.rekey(from, to);
  });
  ipc.on(BROWSER_ACTION_CHANNEL, (event, payload: unknown) => {
    const p = record(payload);
    const t = target(event, p);
    const action = p?.["action"];
    if (t === null || !(BROWSER_ACTIONS as ReadonlyArray<unknown>).includes(action)) return;
    panes.action(t.chatKey, t.tabId, action as BrowserAction);
  });
  ipc.handle(BROWSER_NAVIGATE_CHANNEL, (event, payload: unknown): boolean | Promise<boolean> => {
    const p = record(payload);
    const t = target(event, p);
    const projectId = key(p?.["projectId"]);
    const url = p?.["url"];
    if (t === null || projectId === null || typeof url !== "string" || url.length > BROWSER_URL_MAX) return false;
    return panes.navigate(t.chatKey, t.tabId, projectId, url);
  });
  ipc.on(BROWSER_REVEAL_DOWNLOAD_CHANNEL, (event, payload: unknown) => {
    const id = key(record(payload)?.["id"]);
    if (fromApp(event) && id !== null) panes.revealDownload(id);
  });
  ipc.handle(BROWSER_STATE_CHANNEL, (event, payload: unknown): BrowserState | null => {
    const t = target(event, record(payload));
    return t !== null ? panes.state(t.chatKey, t.tabId) : null;
  });
  return panes;
};
