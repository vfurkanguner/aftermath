import { useSyncExternalStore } from "react";
import type { ActiveChat } from "@/dock/dock-store";
import { kindOf, type SideKindId } from "./side-kinds";

/*
 * The right column's tabs. The column is one for the whole window: every tab stays in its strip,
 * in the order it was opened, whichever chat is in front (`usePanelTabs`); only the owner or an
 * agent changes which one shows (`activateTab`).
 *
 * A tab still belongs to the chat it was opened for, whose checkout, browser session or task list
 * it shows: `sets` keeps each chat's own tabs under its key (a thread id, or `draft:<panelId>` for
 * a draft) with the one last used, which is what that chat's agent acts on. All in renderer memory.
 * A set outlives its dock tab, and a draft's set moves to the thread id when the first message
 * creates the thread (`rekeySideTabs`).
 */

export interface SideTab {
  readonly id: string;
  readonly kind: SideKindId;
  /** The PTY a terminal tab runs (Task 3 fills it once the open has landed). */
  readonly terminalId?: string;
  /** The shell that PTY runs (its basename: `zsh`), for the "Open" page's Terminal line. */
  readonly shell?: string;
  /** A terminal tab whose open failed (no PTY ever ran): it holds no shell in any checkout. */
  readonly failed?: true;
  /** The artifact an Artifacts tab shows; absent: the project's list. */
  readonly artifactId?: string;
  /** The version it shows; absent: the newest, as it changes. */
  readonly artifactVersion?: number;
  /** A thread tab: the sub-thread it shows, and its title when it was opened. */
  readonly thread?: SideThreadRef;
  readonly title?: string;
}

/** A sub-thread: a thread of its own, or a subagent of `threadId` (the tool call that started it). */
export interface SideThreadRef {
  readonly threadId: string;
  readonly toolCallId?: string;
}

export interface SideTabs {
  readonly tabs: readonly SideTab[];
  readonly activeId: string | null;
}

const TAB_ID_PREFIX = "st-";
const EMPTY: SideTabs = { tabs: [], activeId: null };

const sets = new Map<string, SideTabs>();
const listeners = new Set<() => void>();
const closedListeners = new Set<(tab: SideTab, key: string) => void>();
const rekeyListeners = new Set<(from: string, to: string, moved: readonly SideTab[]) => void>();

const emit = (): void => {
  for (const l of listeners) l();
};

/** The column itself: every chat's tabs in one strip, and the one that shows. */
let panel: SideTabs = EMPTY;

/**
 * The strip after a change of `sets`: known tabs keep their place, new ones go to the end. A shown
 * tab that is gone gives way to its left neighbour (else the first); `show` brings one to the front.
 */
const syncPanel = (show?: string): void => {
  const alive = new Map<string, SideTab>();
  for (const set of sets.values()) for (const t of set.tabs) alive.set(t.id, t);
  const order = panel.tabs.map((t) => t.id);
  const known = new Set(order);
  const tabs = [...order.filter((id) => alive.has(id)), ...[...alive.keys()].filter((id) => !known.has(id))].map((id) => alive.get(id)!);
  let activeId = show ?? panel.activeId;
  if (activeId === null || !alive.has(activeId)) {
    const at = activeId === null ? -1 : order.indexOf(activeId);
    activeId = order.slice(0, Math.max(0, at)).findLast((id) => alive.has(id)) ?? tabs[0]?.id ?? null;
  }
  panel = tabs.length === 0 ? EMPTY : { tabs, activeId };
};

const put = (key: string, next: SideTabs, show?: string): void => {
  if (next.tabs.length === 0) sets.delete(key);
  else sets.set(key, next);
  syncPanel(show);
  emit();
};

const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

/** Every change to any chat's set (the column terminal holds follow the PTYs the tabs hold). */
export const subscribeSideTabs = subscribe;

/** One chat's own tabs. */
export const useSideTabs = (key: string): SideTabs =>
  useSyncExternalStore(subscribe, () => sets.get(key) ?? EMPTY);

/** The column's tabs, every chat's, and the one it shows (outside React). */
export const panelTabs = (): SideTabs => panel;

export const usePanelTabs = (): SideTabs => useSyncExternalStore(subscribe, panelTabs);

/** Adds a New tab page to the chat's set and activates it; returns its id. */
export const openNewTab = (key: string): string => {
  const cur = sets.get(key) ?? EMPTY;
  const tab: SideTab = { id: `${TAB_ID_PREFIX}${crypto.randomUUID()}`, kind: "new" };
  put(key, { tabs: [...cur.tabs, tab], activeId: tab.id }, tab.id);
  return tab.id;
};

/**
 * The New tab page of `tabId` becomes a tab of `kind`, in place (same id, same position), and
 * `chat`'s: the page may have been opened with another chat in front. A kind the chat cannot open
 * yet (a worktree draft's terminal) is refused here, whoever asks.
 */
export const chooseKind = (
  chat: ActiveChat,
  tabId: string,
  kind: Exclude<SideKindId, "new">,
): boolean => {
  const key = chat.key;
  if (kindOf(kind)?.enabled(chat) !== true) return false;
  const from = keyOfTab(tabId);
  const held = from === null ? undefined : sets.get(from);
  if (from === null || held === undefined || !held.tabs.some((t) => t.id === tabId && t.kind === "new")) return false;
  if (from === key) {
    put(key, { ...held, tabs: held.tabs.map((t) => (t.id === tabId ? { id: t.id, kind } : t)) });
    return true;
  }
  const rest = without(held, tabId);
  if (rest.tabs.length === 0) sets.delete(from);
  else sets.set(from, rest);
  put(key, { tabs: [...sideTabsOf(key), { id: tabId, kind }], activeId: tabId });
  return true;
};

/**
 * Adds a tab of `kind` at the end of the chat's set WITHOUT activating it (an agent-opened tab
 * never takes the column from what the owner is looking at, nor moves focus); only an empty
 * column shows it at once, as a launcher card would. No-op when the set already
 * holds a tab of `kind`. Returns whether it added one.
 */
export const openBackgroundTab = (key: string, kind: Exclude<SideKindId, "new">): boolean => {
  const cur = sets.get(key) ?? EMPTY;
  if (cur.tabs.some((t) => t.kind === kind)) return false;
  const tab: SideTab = { id: `${TAB_ID_PREFIX}${crypto.randomUUID()}`, kind };
  put(key, { tabs: [...cur.tabs, tab], activeId: cur.activeId ?? tab.id });
  return true;
};

/**
 * Adds a tab of `kind` at the end of the chat's set even when it holds one already, without
 * activating it (a set with no tab yet gets it as its active one). Returns its id. `id`: the tab's
 * own (a browser tab the desktop main opened, or a restored one); a set already holding it is left.
 */
export const appendBackgroundTab = (key: string, kind: Exclude<SideKindId, "new">, id?: string): string => {
  const cur = sets.get(key) ?? EMPTY;
  if (id !== undefined && cur.tabs.some((t) => t.id === id)) return id;
  const tab: SideTab = { id: id ?? `${TAB_ID_PREFIX}${crypto.randomUUID()}`, kind };
  put(key, { tabs: [...cur.tabs, tab], activeId: cur.activeId ?? tab.id });
  return tab.id;
};

/** Adds a tab of `kind` at the end of the chat's set and activates it; returns its id. */
export const openTabOfKind = (key: string, kind: Exclude<SideKindId, "new">): string => {
  const cur = sets.get(key) ?? EMPTY;
  const tab: SideTab = { id: `${TAB_ID_PREFIX}${crypto.randomUUID()}`, kind };
  put(key, { tabs: [...cur.tabs, tab], activeId: tab.id }, tab.id);
  return tab.id;
};

/** Shows a sub-thread in the chat's set: its own tab, made the first time. */
export const openThreadTab = (key: string, thread: SideThreadRef, title: string): void => {
  const cur = sets.get(key) ?? EMPTY;
  const known = cur.tabs.find((t) => t.thread?.threadId === thread.threadId && t.thread.toolCallId === thread.toolCallId);
  if (known !== undefined) return activateTab(key, known.id);
  const tab: SideTab = { id: `${TAB_ID_PREFIX}${crypto.randomUUID()}`, kind: "thread", thread, title };
  put(key, { tabs: [...cur.tabs, tab], activeId: tab.id }, tab.id);
};

/** Every chat's set now, by chat key (outside React). */
export const allSideTabSets = (): ReadonlyMap<string, SideTabs> => sets;

/** A chat's tabs now (outside React). */
export const sideTabsOf = (key: string): readonly SideTab[] => sets.get(key)?.tabs ?? [];

/** Shows a chat's tab in the column. */
export const activateTab = (key: string, tabId: string): void => {
  const cur = sets.get(key);
  if (cur === undefined || !cur.tabs.some((t) => t.id === tabId)) return;
  if (cur.activeId === tabId && panel.activeId === tabId) return;
  put(key, { ...cur, activeId: tabId }, tabId);
};

/** Makes a tab its chat's current one (its agent acts on it) without changing what the column shows. */
export const selectChatTab = (key: string, tabId: string): void => {
  const cur = sets.get(key);
  if (cur === undefined || cur.activeId === tabId || !cur.tabs.some((t) => t.id === tabId)) return;
  put(key, { ...cur, activeId: tabId });
};

/** A strip tab was picked: shows it, whichever chat it belongs to. */
export const showPanelTab = (tabId: string): void => {
  const key = keyOfTab(tabId);
  if (key !== null) activateTab(key, tabId);
};

/** A strip tab was closed. */
export const closePanelTab = (tabId: string): void => {
  const key = keyOfTab(tabId);
  if (key !== null) closeTab(key, tabId);
};

export const setTabTerminal = (key: string, tabId: string, terminalId: string, shell?: string): void => {
  const cur = sets.get(key);
  const tab = cur?.tabs.find((t) => t.id === tabId);
  if (cur === undefined || tab === undefined || (tab.terminalId === terminalId && tab.shell === shell)) return;
  const next: SideTab = { ...tab, terminalId, ...(shell === undefined ? {} : { shell }) };
  put(key, { ...cur, tabs: cur.tabs.map((t) => (t.id === tabId ? next : t)) });
};

/** The artifact (and version: absent, the newest) an Artifacts tab shows; null: the project's list. */
export const setTabArtifact = (key: string, tabId: string, artifactId: string | null, version?: number): void => {
  const cur = sets.get(key);
  const tab = cur?.tabs.find((t) => t.id === tabId);
  if (cur === undefined || tab === undefined || ((tab.artifactId ?? null) === artifactId && tab.artifactVersion === version)) return;
  const next: SideTab = {
    id: tab.id,
    kind: tab.kind,
    ...(artifactId === null ? {} : { artifactId, ...(version === undefined ? {} : { artifactVersion: version }) }),
  };
  put(key, { ...cur, tabs: cur.tabs.map((t) => (t.id === tabId ? next : t)) });
};

const announceClosed = (key: string, tab: SideTab): void => {
  for (const l of closedListeners) l(tab, key);
};

const closeGuards = new Set<(tab: SideTab) => boolean>();

/** A guard asked before a tab is closed by the owner (the Editor: unsaved files); false keeps it open. */
export const onBeforeTabClose = (guard: (tab: SideTab) => boolean): (() => void) => {
  closeGuards.add(guard);
  return () => closeGuards.delete(guard);
};

/** The set less one tab: the neighbour to its left (else right) becomes active when it was the active one. */
const without = (set: SideTabs, tabId: string): SideTabs => {
  const index = set.tabs.findIndex((t) => t.id === tabId);
  const tabs = set.tabs.filter((t) => t.id !== tabId);
  return { tabs, activeId: set.activeId !== tabId ? set.activeId : (tabs[Math.max(0, index - 1)]?.id ?? null) };
};

/** Closes a tab; the column falls back to its neighbour when it showed it. */
export const closeTab = (key: string, tabId: string): void => {
  const cur = sets.get(key);
  const index = cur?.tabs.findIndex((t) => t.id === tabId) ?? -1;
  if (cur === undefined || index < 0) return;
  const closed = cur.tabs[index]!;
  for (const guard of closeGuards) if (!guard(closed)) return;
  put(key, without(cur, tabId));
  announceClosed(key, closed);
};

/** Closes every tab of a chat that is gone for good (a closed draft): each one is announced. */
export const dropSideTabs = (key: string): void => {
  const cur = sets.get(key);
  if (cur === undefined) return;
  put(key, EMPTY);
  for (const tab of cur.tabs) announceClosed(key, tab);
};

/**
 * A draft became a thread: its set moves to the thread id (appended to a set that thread already
 * has, which only happens when another panel already showed it).
 */
export const rekeySideTabs = (from: string, to: string): void => {
  const moved = sets.get(from);
  if (moved === undefined || from === to) return;
  const existing = sets.get(to);
  sets.delete(from);
  for (const l of rekeyListeners) l(from, to, moved.tabs);
  put(
    to,
    existing === undefined
      ? moved
      : { tabs: [...existing.tabs, ...moved.tabs], activeId: existing.activeId },
  );
};

/** Every terminal id a column tab holds (the stray sweep of a terminal open must spare them). */
export const allSideTerminalIds = (): ReadonlySet<string> => {
  const ids = new Set<string>();
  for (const set of sets.values()) {
    for (const t of set.tabs) if (t.terminalId !== undefined) ids.add(t.terminalId);
  }
  return ids;
};

/** A draft's set moved to its thread (`rekeySideTabs`), with the tabs it moved; returns the remover. */
export const onTabsRekeyed = (listener: (from: string, to: string, moved: readonly SideTab[]) => void): (() => void) => {
  rekeyListeners.add(listener);
  return () => rekeyListeners.delete(listener);
};

/** Task 3 ends a terminal tab's PTY from here. */
export const onTabClosed = (listener: (tab: SideTab, key: string) => void): (() => void) => {
  closedListeners.add(listener);
  return () => closedListeners.delete(listener);
};

/** The chat key whose set holds `tabId` now (a draft's set moves to its thread), `null` for none. */
export const keyOfTab = (tabId: string): string | null => {
  for (const [key, set] of sets) if (set.tabs.some((t) => t.id === tabId)) return key;
  return null;
};

/** The first tab of `kind` in a chat's set, `null` for none. */
export const tabOfKind = (key: string, kind: SideKindId): string | null =>
  sets.get(key)?.tabs.find((t) => t.kind === kind)?.id ?? null;

/** The chat's own current tab (the column may show another chat's), `null` for none. */
export const activeTabId = (key: string): string | null => sets.get(key)?.activeId ?? null;

/** Every terminal tab of every chat's set, with its chat key. */
export const sideTerminalTabs = (): readonly {
  readonly key: string;
  readonly tabId: string;
  readonly terminalId: string | undefined;
}[] => {
  const out: { key: string; tabId: string; terminalId: string | undefined }[] = [];
  for (const [key, set] of sets) {
    for (const t of set.tabs) {
      if (t.kind === "terminal") out.push({ key, tabId: t.id, terminalId: t.terminalId });
    }
  }
  return out;
};

/** Marks a terminal tab's open as failed, or clears it for a retry. */
export const setTabFailed = (key: string, tabId: string, failed: boolean): void => {
  const cur = sets.get(key);
  const tab = cur?.tabs.find((t) => t.id === tabId);
  if (cur === undefined || tab === undefined || (tab.failed === true) === failed) return;
  put(key, {
    ...cur,
    tabs: cur.tabs.map((t) => {
      if (t.id !== tabId) return t;
      const { failed: _old, ...rest } = t;
      return failed ? { ...rest, failed: true as const } : rest;
    }),
  });
};

/** Whether a chat's set holds a terminal tab whose PTY runs or is opening (a failed open is not one). */
export const useHasSideTerminal = (key: string): boolean =>
  useSyncExternalStore(subscribe, () =>
    (sets.get(key)?.tabs ?? []).some((t) => t.kind === "terminal" && t.failed !== true),
  );
