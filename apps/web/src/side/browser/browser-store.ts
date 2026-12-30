import { BROWSER_SERVER_NAME, clampBrowserTabCap } from "@aftermath/contracts";
import { useMemo, useSyncExternalStore } from "react";
import { appSettingsNow, useAppSettings } from "@/data/accounts";
import { getThreadMeta, onWorkspace, useThreadMeta } from "@/data/store";
import { getSideLayout, toggleRight } from "../side-layout-store";
import { addPick, dropPicks, pickGone, picksOf, rekeyPicks } from "@/picks/picks";
import { SIDE_PANEL_ID } from "../ids";
import { refocusColumn } from "../side-keys";
import {
  activateTab,
  allSideTabSets,
  appendBackgroundTab,
  closeTab,
  dropSideTabs,
  onTabClosed,
  onTabsRekeyed,
  openTabOfKind,
  panelTabs,
  selectChatTab,
  sideTabsOf,
  subscribeSideTabs,
  useSideTabs,
} from "../side-tabs-store";
import { isPageThere, opensHere, worksThere } from "./there-page";

/*
 * The Browser tabs' state (spec 2026-12-07 §3.4; several tabs per chat, 2026-12-10): what the
 * desktop main reports of each browser tab (url, title, favicon, loading, history, error), kept per
 * chat key + side-tab id in renderer memory. The main owns the views; this mirrors them, registers
 * the chat's Browser side tabs with the main (`bridge.tabs`), and follows what the main opens,
 * selects or closes (the agent, a page's `window.open`, ⌘T / ⌘W in a page). An agent's tab is
 * added in the background here; the shared side-panel reveal (`side-reveal.ts`, card AFT-548)
 * brings it to the front once a call that shows (`browser_open` by default) has its result.
 *
 * The open browser tabs of every thread (their URLs and titles, and the selected one) persist in
 * `localStorage` with the side-panel layout, and come back at launch unloaded: a tab loads its page
 * again when it is shown.
 */

export const bridge = (): BrowserBridge | undefined => window.aftermathShell?.browser;

const BROWSER = "browser";
const BROWSER_OPEN = `mcp__${BROWSER_SERVER_NAME}__browser_open`;
export const BROWSER_TABS_STORE_KEY = "aftermath.side.panelBrowserTabs";
/**
 * What builds before the shared strip kept: up to 40 chats' tabs, each seen only in its own chat.
 * Read when there is nothing newer, for the latest chat alone, so they do not all land in one strip.
 */
const PER_CHAT_STORE_KEY = "aftermath.side.browserTabs";
const SAVE_DELAY_MS = 400;
/** The most chats whose browser tabs are kept across launches (the most recently changed: `changedAt`). */
const SAVED_CHATS_MAX = 40;
const SAVED_TITLE_MAX = 300;
const SAVED_URL_MAX = 4096;
const DRAFT_PREFIX = "draft:";

const keyOf = (chatKey: string, tabId: string): string => `${chatKey}\n${tabId}`;

const states = new Map<string, BrowserState>();
/** The main's selected browser tab of each chat (the one the agent's tools act on). */
const selectedOf = new Map<string, string>();
/** Restored tabs' last pages, until the main has them. */
const hints = new Map<string, BrowserTabHint>();
let version = 0;
const listeners = new Set<() => void>();
const emit = (): void => {
  version += 1;
  for (const l of listeners) l();
};
const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

export const useBrowserState = (chatKey: string, tabId: string): BrowserState | undefined =>
  useSyncExternalStore(subscribe, () => states.get(keyOf(chatKey, tabId)));

/** Re-renders on any browser tab's change (the tab strip reads `browserStateOf` for each of its tabs). */
export const useBrowserStatesVersion = (): number => useSyncExternalStore(subscribe, () => version);

/** Each tab's latest download (a page's file saved into ~/Downloads), until dismissed. */
const downloads = new Map<string, BrowserDownload>();

export const useBrowserDownload = (chatKey: string, tabId: string): BrowserDownload | undefined =>
  useSyncExternalStore(subscribe, () => downloads.get(keyOf(chatKey, tabId)));

export const browserDownloadOf = (chatKey: string, tabId: string): BrowserDownload | undefined => downloads.get(keyOf(chatKey, tabId));

/** Hides the tab's download notice (the file stays where it is). */
export const dismissBrowserDownload = (chatKey: string, tabId: string): void => {
  if (downloads.delete(keyOf(chatKey, tabId))) emit();
};

export const browserStateOf = (chatKey: string, tabId: string): BrowserState | undefined => states.get(keyOf(chatKey, tabId));

const hasPage = (url: string | undefined): boolean => url !== undefined && url !== "" && url !== "about:blank";

/** What a browser tab's strip entry says: the page title, else its host, else "Browser". */
export const browserTabTitle = (state: BrowserState | undefined, fallback: string): string => {
  const title = state?.title.trim() ?? "";
  if (title !== "") return title;
  if (state !== undefined && hasPage(state.url)) {
    try {
      return new URL(state.url).host || fallback;
    } catch {
      return fallback;
    }
  }
  return fallback;
};

/** Asks the main for a tab's state once (a tab mounting after a reload of the renderer). */
export const refreshBrowserState = (chatKey: string, tabId: string): void => {
  void bridge()
    ?.state(chatKey, tabId)
    .then((state) => {
      if (state === null) return;
      states.set(keyOf(chatKey, tabId), state);
      emit();
    });
};

// ------------------------------------------------------------ the cap

/** The most browser tabs a chat may hold (Settings › Browser). */
export const browserTabCap = (): number => clampBrowserTabCap(appSettingsNow()?.browser.tabCap);

const browserTabsOf = (chatKey: string) => sideTabsOf(chatKey).filter((t) => t.kind === BROWSER);

/** Whether the chat may open another browser tab. */
export const canOpenBrowserTab = (chatKey: string): boolean => browserTabsOf(chatKey).length < browserTabCap();

/** The same, re-rendering as the chat's tabs and the settings change. */
export const useBrowserTabRoom = (chatKey: string): { readonly count: number; readonly cap: number } => {
  const settings = useAppSettings();
  const { tabs } = useSideTabs(chatKey);
  return { count: tabs.filter((t) => t.kind === BROWSER).length, cap: clampBrowserTabCap(settings?.browser.tabCap) };
};

export const atCapNote = (cap: number): string => `${cap} browser tabs open, the most per thread (Settings › Browser)`;

/** Focuses a browser tab's address field once it has rendered. */
const focusAddress = (tabId: string): void => {
  let tries = 10;
  const attempt = (): void => {
    const field = document.querySelector<HTMLInputElement>(`[data-testid="browser-tab"][data-tab-id="${CSS.escape(tabId)}"] [data-testid="browser-address"]`);
    if (field !== null) field.focus();
    else if (--tries > 0) requestAnimationFrame(attempt);
  };
  requestAnimationFrame(attempt);
};

/**
 * A new Browser tab, active, with focus in its address field (⌘T in a browser tab). `null` at the
 * cap (nothing opens).
 */
export const newBrowserTab = (chatKey: string): string | null => {
  if (!canOpenBrowserTab(chatKey)) return null;
  const id = openTabOfKind(chatKey, BROWSER);
  focusAddress(id);
  return id;
};

// ------------------------------------------------------------ persistence

interface SavedTab {
  readonly id: string;
  readonly url: string;
  readonly title: string;
}
interface SavedChat {
  readonly tabs: readonly SavedTab[];
  readonly selected: string | null;
}

const readSaved = (): ReadonlyMap<string, SavedChat> => {
  const saved = readStore(BROWSER_TABS_STORE_KEY);
  return saved ?? new Map([...(readStore(PER_CHAT_STORE_KEY) ?? [])].slice(-1));
};

/** The saved tabs under `storeKey`, least recently changed chat first; null when nothing was saved. */
const readStore = (storeKey: string): ReadonlyMap<string, SavedChat> | null => {
  const out = new Map<string, SavedChat>();
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(storeKey);
  } catch {
    return out;
  }
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return out;
    for (const [chatKey, value] of Object.entries(parsed as Record<string, unknown>)) {
      const v = value as { tabs?: unknown; selected?: unknown } | null;
      if (chatKey.startsWith(DRAFT_PREFIX) || v === null || typeof v !== "object" || !Array.isArray(v.tabs)) continue;
      const tabs: SavedTab[] = [];
      for (const t of v.tabs as unknown[]) {
        const tab = t as { id?: unknown; url?: unknown; title?: unknown } | null;
        if (tab === null || typeof tab.id !== "string" || tab.id === "" || tab.id.length > 200) continue;
        tabs.push({
          id: tab.id,
          url: typeof tab.url === "string" && tab.url.length <= SAVED_URL_MAX ? tab.url : "",
          title: typeof tab.title === "string" ? tab.title.slice(0, SAVED_TITLE_MAX) : "",
        });
      }
      if (tabs.length === 0) continue;
      out.set(chatKey, { tabs, selected: typeof v.selected === "string" ? v.selected : null });
    }
  } catch {
    // A damaged entry: nothing comes back.
  }
  return out;
};

let saveTimer: ReturnType<typeof setTimeout> | null = null;

/** When each chat's browser tabs last changed (a counter): the save keeps the latest chats. */
const changedAt = new Map<string, number>();
let changes = 0;
const touch = (chatKey: string): void => {
  changedAt.set(chatKey, ++changes);
};

const saveNow = (): void => {
  saveTimer = null;
  const out: Record<string, SavedChat> = {};
  const entries: [string, SavedChat][] = [];
  for (const [chatKey, set] of allSideTabSets()) {
    if (chatKey.startsWith(DRAFT_PREFIX)) continue;
    const tabs = set.tabs
      .filter((t) => t.kind === BROWSER)
      .map((t): SavedTab => {
        const state = states.get(keyOf(chatKey, t.id));
        const hint = hints.get(t.id);
        return {
          id: t.id,
          url: (state?.url ?? hint?.url ?? "").slice(0, SAVED_URL_MAX),
          title: (state?.title ?? hint?.title ?? "").slice(0, SAVED_TITLE_MAX),
        };
      });
    if (tabs.length === 0) continue;
    const selected = selectedOf.get(chatKey);
    entries.push([chatKey, { tabs, selected: selected !== undefined && tabs.some((t) => t.id === selected) ? selected : null }]);
  }
  // Oldest change first, so the cap drops the chats changed longest ago (and a launch reads them
  // back in that order).
  entries.sort(([a], [b]) => (changedAt.get(a) ?? 0) - (changedAt.get(b) ?? 0));
  for (const [chatKey, chat] of entries.slice(-SAVED_CHATS_MAX)) out[chatKey] = chat;
  try {
    window.localStorage.setItem(BROWSER_TABS_STORE_KEY, JSON.stringify(out));
  } catch {
    // A blocked or full store: the tabs still work for this session.
  }
};

const scheduleSave = (): void => {
  if (saveTimer === null) saveTimer = setTimeout(saveNow, SAVE_DELAY_MS);
};

/** Saves now what a scheduled save would (the window closing or quitting). */
const flushSave = (): void => {
  if (saveTimer === null) return;
  clearTimeout(saveTimer);
  saveNow();
};

/** The chats whose tabs came back at launch, until the workspace shows whether they still exist. */
const restoredKeys = new Set<string>();
/** Every thread id the workspace has listed this session. */
const knownThreads = new Set<string>();

/**
 * Drops the tabs of chats whose thread is gone (deleted, or archived out of the workspace): a
 * restored chat absent from the workspace, or a thread it listed before and no longer does. A
 * chat it has not listed yet (a draft that just became a thread) is kept.
 */
export const pruneGoneChats = (threadIds: ReadonlySet<string>): void => {
  // An empty list is a workspace not (yet) read, never "every thread deleted".
  if (threadIds.size === 0) return;
  for (const [chatKey, set] of [...allSideTabSets()]) {
    if (chatKey.startsWith(DRAFT_PREFIX) || threadIds.has(chatKey) || set.tabs.length === 0) continue;
    if (restoredKeys.has(chatKey) || knownThreads.has(chatKey)) dropSideTabs(chatKey);
  }
  restoredKeys.clear();
  for (const id of threadIds) knownThreads.add(id);
};

/** Brings back the saved browser tabs (unloaded: each loads when shown). */
const restore = (): void => {
  for (const [chatKey, chat] of readSaved()) {
    restoredKeys.add(chatKey);
    touch(chatKey);
    for (const tab of chat.tabs) {
      if (sideTabsOf(chatKey).some((t) => t.id === tab.id)) continue;
      hints.set(tab.id, { id: tab.id, ...(tab.url === "" ? {} : { url: tab.url }), ...(tab.title === "" ? {} : { title: tab.title }) });
      states.set(keyOf(chatKey, tab.id), {
        chatKey,
        tabId: tab.id,
        url: tab.url,
        title: tab.title,
        loading: false,
        canGoBack: false,
        canGoForward: false,
        error: null,
        favicon: null,
        discarded: tab.url !== "",
        picking: false,
        agent: null,
      });
      appendBackgroundTab(chatKey, BROWSER, tab.id);
    }
    const selected = chat.selected;
    if (selected !== null && chat.tabs.some((t) => t.id === selected)) {
      selectedOf.set(chatKey, selected);
      // Restored browser tabs only: the selected one is the active one, and the chat changed last shows.
      if (panelTabs().tabs.every((t) => t.kind === BROWSER)) activateTab(chatKey, selected);
    }
  }
  emit();
};

// ------------------------------------------------------------ the main

const lastSync = new Map<string, string>();

/** Registers every chat's Browser side tabs with the main (only the chats whose list changed). */
const syncAll = (b: BrowserBridge): void => {
  const cap = browserTabCap();
  const seen = new Set<string>();
  for (const [chatKey, set] of allSideTabSets()) {
    const tabs = set.tabs.filter((t) => t.kind === BROWSER);
    if (tabs.length === 0) continue;
    seen.add(chatKey);
    const active = set.activeId !== null && tabs.some((t) => t.id === set.activeId) ? set.activeId : null;
    const signature = `${cap}|${active ?? ""}|${tabs.map((t) => t.id).join(",")}`;
    if (lastSync.get(chatKey) === signature) continue;
    // A restored chat keeps its saved place until it really changes.
    if (lastSync.has(chatKey) || !changedAt.has(chatKey)) touch(chatKey);
    lastSync.set(chatKey, signature);
    if (active !== null && selectedOf.get(chatKey) !== active) selectedOf.set(chatKey, active);
    b.tabs(chatKey, tabs.map((t) => hints.get(t.id) ?? { id: t.id }), active, cap);
  }
  for (const chatKey of [...lastSync.keys()]) if (!seen.has(chatKey)) lastSync.delete(chatKey);
};

const onEvent = (event: BrowserEvent): void => {
  switch (event.type) {
    case "state": {
      states.set(keyOf(event.state.chatKey, event.state.tabId), event.state);
      hints.delete(event.state.tabId);
      touch(event.state.chatKey);
      emit();
      scheduleSave();
      return;
    }
    case "tab-opened": {
      appendBackgroundTab(event.chatKey, BROWSER, event.tabId);
      if (event.activate) activateTab(event.chatKey, event.tabId);
      return;
    }
    case "tab-closed": {
      if (sideTabsOf(event.chatKey).some((t) => t.id === event.tabId)) closeTab(event.chatKey, event.tabId);
      return;
    }
    case "selected": {
      selectedOf.set(event.chatKey, event.tabId);
      touch(event.chatKey);
      const set = allSideTabSets().get(event.chatKey);
      const isBrowser = (id: string | null | undefined): boolean => set?.tabs.some((t) => t.id === id && t.kind === BROWSER) === true;
      // The owner is looking at the chat's browser: the column follows the agent's tab.
      if (isBrowser(panelTabs().activeId)) activateTab(event.chatKey, event.tabId);
      else if (isBrowser(set?.activeId)) selectChatTab(event.chatKey, event.tabId);
      scheduleSave();
      return;
    }
    case "picked": {
      addPick(event.chatKey, event.tabId, event.pick);
      return;
    }
    case "pick-gone": {
      pickGone(event.chatKey, event.id, event.gone);
      return;
    }
    case "download": {
      downloads.set(keyOf(event.chatKey, event.tabId), event.download);
      emit();
      return;
    }
    case "shortcut": {
      if (event.id === "new-tab") {
        newBrowserTab(event.chatKey);
        return;
      }
      if (event.id === "address") {
        document.querySelector<HTMLInputElement>(`#${SIDE_PANEL_ID} [data-testid="browser-address"]`)?.focus();
        return;
      }
      if (sideTabsOf(event.chatKey).some((t) => t.id === event.tabId)) closeTab(event.chatKey, event.tabId);
      refocusColumn();
      return;
    }
  }
};

/** Starts following the main's browser events and registering the tabs with it; returns the stop. */
export const installBrowserEvents = (): (() => void) => {
  const b = bridge();
  if (b === undefined) return () => undefined;
  const offEvents = b.onEvent(onEvent);
  const offTabs = subscribeSideTabs(() => {
    syncAll(b);
    scheduleSave();
  });
  // A closed Browser tab ends its browser (the page, its history and its DevTools).
  const offClosed = onTabClosed((tab, chatKey) => {
    if (tab.kind !== BROWSER) return;
    b.close(chatKey, tab.id);
    touch(chatKey);
    states.delete(keyOf(chatKey, tab.id));
    downloads.delete(keyOf(chatKey, tab.id));
    hints.delete(tab.id);
    // Its page is closed: their pictures still go, without one there is nothing to send.
    dropPicks(chatKey, picksOf(chatKey).filter((p) => p.tabId === tab.id && p.picture === null).map((p) => p.id));
    if (selectedOf.get(chatKey) === tab.id) selectedOf.delete(chatKey);
    emit();
    scheduleSave();
  });
  // A draft became a thread: its Browser tabs moved to the thread's key, so their pages move with
  // them (the main keys views by chat key; without this they would be orphaned under the draft's).
  const offRekeyed = onTabsRekeyed((from, to, moved) => {
    rekeyPicks(from, to);
    const browsers = moved.filter((t) => t.kind === BROWSER);
    if (browsers.length === 0) return;
    b.rekey(from, to);
    for (const tab of browsers) {
      const state = states.get(keyOf(from, tab.id));
      states.delete(keyOf(from, tab.id));
      if (state !== undefined) states.set(keyOf(to, tab.id), { ...state, chatKey: to });
    }
    const selected = selectedOf.get(from);
    selectedOf.delete(from);
    if (selected !== undefined && !selectedOf.has(to)) selectedOf.set(to, selected);
    lastSync.delete(from);
    touch(to);
    emit();
  });
  restore();
  syncAll(b);
  // A deleted or archived thread's tabs are dropped (closed in the main, and no longer saved).
  const offWorkspace = onWorkspace((workspace) => {
    const threads = workspace.projects.flatMap((p) => p.threads);
    pruneGoneChats(new Set(threads.map((t) => t.id)));
    // A page taken over from the agent is its to use again once its turn has ended.
    const idle = new Set(threads.flatMap((t) => (t.status === "idle" ? [t.id] : [])));
    for (const s of states.values()) if (s.agent === "taken" && idle.has(s.chatKey)) b.action(s.chatKey, s.tabId, "give-back");
  });
  // Quitting (⌘Q) or closing the window never runs the stop below: save what is waiting now.
  window.addEventListener("pagehide", flushSave);
  window.addEventListener("beforeunload", flushSave);
  return () => {
    offEvents();
    offTabs();
    offClosed();
    offRekeyed();
    offWorkspace();
    window.removeEventListener("pagehide", flushSave);
    window.removeEventListener("beforeunload", flushSave);
    flushSave();
  };
};

/** Loads `url` in the chat's selected browser tab, or a new one, without bringing it to the front. */
const loadInTab = (chatKey: string, projectId: string, url: string, newTab: boolean): string | null => {
  const b = bridge();
  if (b === undefined) return null;
  const tabs = browserTabsOf(chatKey);
  const selected = selectedOf.get(chatKey);
  const had = newTab && canOpenBrowserTab(chatKey) ? undefined : (tabs.find((t) => t.id === selected) ?? tabs.at(-1));
  const tabId = had?.id ?? appendBackgroundTab(chatKey, BROWSER);
  void b.navigate(chatKey, tabId, projectId, url);
  return tabId;
};

/**
 * "Open in browser": the chat's selected browser tab loads `url` (a Browser tab is added when the
 * chat has none), and becomes the active tab in an open column.
 */
export const openInBrowser = (chatKey: string, projectId: string, url: string): void => {
  const tabId = loadInTab(chatKey, projectId, url, false);
  if (tabId === null) return;
  activateTab(chatKey, tabId);
  if (!getSideLayout().rightOpen) toggleRight();
};

/**
 * Shows a page the chat has open already as it is (nothing loads again); one it has not, opens.
 * `inUse`: the agent works in its selected tab, which is shown wherever it is by now, never moved.
 */
export const showPage = (chatKey: string, projectId: string, url: string, inUse = false): void => {
  const showing = browserTabsOf(chatKey).filter((t) => (states.get(keyOf(chatKey, t.id))?.url ?? hints.get(t.id)?.url) === url);
  const agents = inUse && !worksThere(chatKey) ? browserTabsOf(chatKey).find((t) => t.id === selectedOf.get(chatKey)) : undefined;
  const open = agents ?? showing.find((t) => t.id === selectedOf.get(chatKey)) ?? showing[0];
  if (open === undefined) return openInBrowser(chatKey, projectId, url);
  activateTab(chatKey, open.id);
  if (!getSideLayout().rightOpen) toggleRight();
};

/** What a link to a page of the thread's machine does (`PageThereContext`); null while the thread works here. */
export const usePageThere = (threadId: string): ((href: string) => (() => void) | null) | null => {
  const projectId = useThreadMeta(threadId)?.projectId;
  const there = worksThere(threadId);
  return useMemo(() => (there && projectId !== undefined ? (href) => (isPageThere(href) ? () => openInBrowser(threadId, projectId, href) : null) : null), [there, threadId, projectId]);
};

/** The chat's current page: its selected browser tab's, else its last one's (null with none). */
export const chatBrowserPage = (chatKey: string): BrowserState | null => {
  const tabs = browserTabsOf(chatKey);
  const selected = selectedOf.get(chatKey);
  const tab = tabs.find((t) => t.id === selected) ?? tabs.at(-1);
  return tab === undefined ? null : (states.get(keyOf(chatKey, tab.id)) ?? null);
};

/** How long the reveal waits for the main's `tab-opened` of an agent's first tab (it comes over IPC, the result over the server). */
const AGENT_TAB_WAIT_MS = 1500;

/**
 * The Browser tab a browser tool's call acted on (the side-panel reveal's target, card AFT-548):
 * the chat's selected browser tab (the one the agent's tools act on), else its last one. The
 * agent's first `browser_open` adds the tab: its `tab-opened` may land just after the result, so
 * a call that shows waits for it a moment. An agent on another machine has its tabs there: what it
 * opens to show is loaded in a tab here, and its other calls touch none of this Mac's.
 */
export const browserRevealTarget = async (chatKey: string, c: { readonly show: boolean; readonly name?: string; readonly input?: unknown }): Promise<string | null> => {
  if (worksThere(chatKey)) {
    const { url, newTab } = (c.input ?? {}) as { readonly url?: unknown; readonly newTab?: unknown };
    const projectId = getThreadMeta(chatKey)?.projectId;
    if (!c.show || c.name !== BROWSER_OPEN || typeof url !== "string" || projectId === undefined || !opensHere(url.trim())) return null;
    return loadInTab(chatKey, projectId, url.trim(), newTab === true || newTab === "true");
  }
  const find = (): string | null => {
    const tabs = browserTabsOf(chatKey);
    const selected = selectedOf.get(chatKey);
    return (tabs.find((t) => t.id === selected) ?? tabs.at(-1))?.id ?? null;
  };
  const deadline = Date.now() + (c.show ? AGENT_TAB_WAIT_MS : 0);
  let found = find();
  while (found === null && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    found = find();
  }
  return found;
};

/** Whether a chat's set has a Browser tab (for the launcher's "already open" state). */
export const useHasBrowserTab = (chatKey: string): boolean => useSideTabs(chatKey).tabs.some((t) => t.kind === BROWSER);
