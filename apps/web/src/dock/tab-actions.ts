import type { DockPanelParams } from "@aftermath/contracts";
import type { DockviewApi, DockviewGroupPanel, IDockviewPanel } from "dockview-react";
import { useSyncExternalStore } from "react";
import { getThreadMeta, hasProject } from "@/data/store";
import { closeTerminal } from "@/terminal/terminal-client";
import { clearTerminalView } from "@/terminal/terminal-clearer";
import {
  BOARD_COMPONENT,
  PANEL_COMPONENT,
  SCM_COMPONENT,
  TERMINAL_COMPONENT,
  USAGE_COMPONENT,
  USAGE_PANEL_ID,
  addPanelBack,
  boardPanelId,
  getDockApi,
  panelParams,
  scmPanelId,
  wasClosedSilently,
} from "./dock-store";
import { type BulkClose, bulkCloseIndexes, isPinnedFirst, moveIndex, pinIndex, pinnedFirstOrder } from "./tab-order";

/*
 * UI 6: what the dock tab menu does (`tab-menu.tsx`), its keys (⌘⌥← / ⌘⌥→, ⇧⌘T) and the app
 * menu's "Reopen Closed Tab". Moves and closes go through dockview's own panel API, so the layout
 * autosave (`layout-persistence`) keeps the order, the groups and the pins across a restart.
 */

const panelOf = (panelId: string): IDockviewPanel | undefined => getDockApi()?.getPanel(panelId);

/** Whether a panel is pinned (its params' `pinned`). */
export const isPanelPinned = (panel: IDockviewPanel | undefined): boolean => panelParams(panel)?.pinned === true;

/** `isPanelPinned` by id. */
export const isTabPinned = (panelId: string): boolean => isPanelPinned(panelOf(panelId));

const pinnedFlags = (group: DockviewGroupPanel): boolean[] => group.panels.map(isPanelPinned);

/** Where a panel sits in its group, and how its group's tabs are pinned. */
export interface TabPlace {
  readonly index: number;
  readonly pinned: readonly boolean[];
  readonly groupId: string;
  /** Every group of the dock, in dockview's order. */
  readonly groupIds: readonly string[];
}

export const tabPlace = (panelId: string): TabPlace | null => {
  const api = getDockApi();
  const panel = panelOf(panelId);
  if (api === null || panel === undefined) return null;
  return {
    index: panel.group.panels.indexOf(panel),
    pinned: pinnedFlags(panel.group),
    groupId: panel.group.id,
    groupIds: api.groups.map((g) => g.id),
  };
};

export const closeTab = (panelId: string): void => panelOf(panelId)?.api.close();

/** "Close others", "Close tabs to the right", "Close all in this group": pinned tabs stay. */
export const closeTabs = (panelId: string, mode: BulkClose): void => {
  const panel = panelOf(panelId);
  if (panel === undefined) return;
  const panels = [...panel.group.panels];
  const doomed = bulkCloseIndexes(panels.map(isPanelPinned), panels.indexOf(panel), mode).map((i) => panels[i]);
  for (const p of doomed) p?.api.close();
};

/** The group menu's "Close all": every unpinned tab of the group. */
export const closeAllInGroup = (groupId: string): void => {
  const group = getDockApi()?.getGroup(groupId);
  const first = group?.panels[0];
  if (first !== undefined) closeTabs(first.id, "all");
};

/** "Move left" / "Move right" within the group; a no-op at the end or at the pinned line. */
export const moveTab = (panelId: string, step: -1 | 1): boolean => {
  const panel = panelOf(panelId);
  if (panel === undefined) return false;
  const group = panel.group;
  const to = moveIndex(pinnedFlags(group), group.panels.indexOf(panel), step);
  if (to === null) return false;
  panel.api.moveTo({ group, position: "center", index: to });
  return true;
};

/** ⌘⌥← / ⌘⌥→: moves the active tab. */
export const moveActiveTab = (step: -1 | 1): boolean => {
  const active = getDockApi()?.activePanel;
  return active === undefined ? false : moveTab(active.id, step);
};

/** "Move to new group → Right / Down": a new group beside this one, holding only this tab. */
export const moveTabToNewGroup = (panelId: string, direction: "right" | "below"): void => {
  const panel = panelOf(panelId);
  if (panel === undefined || panel.group.panels.length < 2) return;
  panel.api.moveTo({ group: panel.group, position: direction === "right" ? "right" : "bottom" });
};

/** "Move to group…": appended after the group's tabs (pinned order kept by `keepPinnedFirst`). */
export const moveTabToGroup = (panelId: string, groupId: string): void => {
  const api = getDockApi();
  const panel = panelOf(panelId);
  // `getGroup` answers the interface; `moveTo` takes the panel class: the grid's groups are those.
  const group = api?.groups.find((g) => g.id === groupId);
  if (panel === undefined || group === undefined || group === panel.group) return;
  panel.api.moveTo({ group, position: "center", index: group.panels.length });
};

/** Pin or unpin: the params keep it (and so the saved layout); the tab moves to its side's edge. */
export const setTabPinned = (panelId: string, pin: boolean): void => {
  const panel = panelOf(panelId);
  const p = panelParams(panel);
  if (panel === undefined || p === null || (p.pinned === true) === pin) return;
  const group = panel.group;
  const to = pinIndex(pinnedFlags(group), group.panels.indexOf(panel), pin);
  // dockview merges params and deletes a key passed as `undefined`: unpinned removes the key.
  panel.api.updateParameters({ ...p, pinned: pin ? true : undefined });
  if (group.panels.indexOf(panel) !== to) panel.api.moveTo({ group, position: "center", index: to });
};

/**
 * A drag, a new tab beside a pinned one or a move between groups can leave an unpinned tab left
 * of a pinned one: this puts the group back in pinned-first order, keeping each side's own order.
 */
export const keepPinnedFirst = (group: DockviewGroupPanel): void => {
  const flags = pinnedFlags(group);
  if (isPinnedFirst(flags)) return;
  const wanted = pinnedFirstOrder(flags).map((i) => group.panels[i]);
  const active = group.activePanel;
  wanted.forEach((panel, index) => {
    if (panel !== undefined && group.panels.indexOf(panel) !== index) {
      panel.api.moveTo({ group, position: "center", index, skipSetActive: true });
    }
  });
  if (active !== undefined && group.activePanel !== active) active.api.setActive();
};

/* ---- Terminals ---- */

/** Rename a terminal tab; an empty name goes back to the default `Terminal · <project>`. */
export const renameTerminalTab = (panelId: string, title: string): void => {
  const panel = panelOf(panelId);
  const p = panelParams(panel);
  if (panel === undefined || p?.kind !== "terminal") return;
  const name = title.trim();
  panel.api.updateParameters({ ...p, title: name === "" ? undefined : name });
};

/** "Clear": the terminal's screen and scrollback (the shell itself is untouched). */
export const clearTerminalTab = (panelId: string): boolean => {
  const p = panelParams(panelOf(panelId));
  return p?.kind === "terminal" && p.terminalId !== undefined && clearTerminalView(p.terminalId);
};

/** "Kill": ends the shell; the tab stays, showing that it exited, until closed. */
export const killTerminalTab = (panelId: string): void => {
  const p = panelParams(panelOf(panelId));
  if (p?.kind === "terminal" && p.terminalId !== undefined) closeTerminal(p.terminalId);
};

/* ---- Reopen closed tab ---- */

interface ClosedTab {
  readonly component: string;
  readonly params: DockPanelParams;
  /** The fixed id of a singleton (Usage, a board, Source Control); a chat or terminal gets a new one. */
  readonly id?: string;
  readonly groupId?: string;
  readonly index?: number;
}

/** The most recent last. A browser keeps about this many. */
const CLOSED_MAX = 25;
let closed: readonly ClosedTab[] = [];
const closedListeners = new Set<() => void>();
const setClosed = (next: readonly ClosedTab[]): void => {
  closed = next;
  for (const l of closedListeners) l();
};

/**
 * What a closed panel reopens as; `null` for what cannot come back: an unsent draft (its composer
 * is gone), an account login terminal, the retired Settings panel. A terminal reopens as a new
 * shell in the same place (its PTY ended with the close).
 */
const reopenable = (panel: IDockviewPanel, place: { groupId: string; index: number } | undefined): ClosedTab | null => {
  const p = panelParams(panel);
  if (p === null) return null;
  const at = place === undefined ? {} : { groupId: place.groupId, index: place.index };
  const pin = p.pinned === true ? { pinned: true } : {};
  switch (p.kind) {
    case "thread":
      return { component: PANEL_COMPONENT, params: { kind: "thread", projectId: p.projectId, threadId: p.threadId, ...pin }, ...at };
    case "terminal":
      return {
        component: TERMINAL_COMPONENT,
        params: {
          kind: "terminal",
          projectId: p.projectId,
          ...(p.threadId === undefined ? {} : { threadId: p.threadId }),
          ...(p.title === undefined ? {} : { title: p.title }),
          ...pin,
        },
        ...at,
      };
    case "board":
      return { component: BOARD_COMPONENT, params: { kind: "board", projectId: p.projectId, ...pin }, id: boardPanelId(p.projectId), ...at };
    case "scm":
      return { component: SCM_COMPONENT, params: { kind: "scm", projectId: p.projectId, ...pin }, id: scmPanelId(p.projectId), ...at };
    case "usage":
      return { component: USAGE_COMPONENT, params: { kind: "usage", ...pin }, id: USAGE_PANEL_ID, ...at };
    case "scheduled":
    case "from-terminal":
    case "docs":
    case "prs":
    case "skills":
    case "plugins":
    case "artifacts":
      // Singletons whose panel id is their kind (`openSingleton`).
      return { component: p.kind, params: { kind: p.kind, ...pin }, id: p.kind, ...at };
    default:
      return null;
  }
};

/**
 * Whether a closed tab can still come back: not when its project was removed, its chat deleted,
 * or (a terminal) the chat it belonged to deleted.
 */
const stillThere = (tab: ClosedTab): boolean => {
  const p = tab.params;
  if ("projectId" in p && p.projectId !== null && !hasProject(p.projectId)) return false;
  if (p.kind === "thread") return getThreadMeta(p.threadId) !== undefined;
  if (p.kind === "terminal" && p.threadId !== undefined) return getThreadMeta(p.threadId) !== undefined;
  return true;
};

/** ⇧⌘T, the group menu's and the app menu's "Reopen closed tab". `false` when nothing was left to reopen. */
export const reopenClosedTab = (): boolean => {
  let stack = [...closed];
  while (stack.length > 0) {
    const tab = stack.at(-1)!;
    stack = stack.slice(0, -1);
    if (!stillThere(tab)) continue;
    setClosed(stack);
    const api = getDockApi();
    // A thread already open again (from the sidebar) only comes to the front.
    if (tab.params.kind === "thread" && api !== null) {
      const threadId = tab.params.threadId;
      const open = api.panels.find((panel) => {
        const q = panelParams(panel);
        return q?.kind === "thread" && q.threadId === threadId;
      });
      if (open !== undefined) {
        open.api.setActive();
        return true;
      }
    }
    addPanelBack(tab);
    return true;
  }
  setClosed(stack);
  return false;
};

const subscribeClosed = (cb: () => void): (() => void) => {
  closedListeners.add(cb);
  return () => closedListeners.delete(cb);
};
/** How many closed tabs `reopenClosedTab` would still bring back (deleted ones left out; read when a menu opens). */
const reopenableCount = (): number => closed.filter(stillThere).length;
export const useClosedTabCount = (): number => useSyncExternalStore(subscribeClosed, reopenableCount);

/**
 * Bumped on every change of the dock's layout (order, groups, params such as a pin): an open menu
 * reads the tabs again (`useDockLayoutVersion`), so what it enables is never a stale picture.
 */
let layoutVersion = 0;
const layoutListeners = new Set<() => void>();
const bumpLayout = (): void => {
  layoutVersion += 1;
  for (const l of layoutListeners) l();
};
const subscribeLayout = (cb: () => void): (() => void) => {
  layoutListeners.add(cb);
  return () => layoutListeners.delete(cb);
};
export const useDockLayoutVersion = (): number => useSyncExternalStore(subscribeLayout, () => layoutVersion);

/**
 * Remembers each closed tab (and where it was), and keeps every group pinned-first after adds and
 * moves. Returns the disposer.
 */
export const installTabActions = (api: DockviewApi): (() => void) => {
  /** Where each panel last was: a removed panel is already out of its group when we hear of it. */
  const places = new Map<string, { groupId: string; index: number }>();
  const snapshot = (): void => {
    places.clear();
    for (const group of api.groups) group.panels.forEach((p, index) => places.set(p.id, { groupId: group.id, index }));
    bumpLayout();
  };
  const fixLater = (group: DockviewGroupPanel | undefined): void => {
    if (group === undefined) return;
    queueMicrotask(() => {
      if (api.getGroup(group.id) !== undefined) keepPinnedFirst(group);
    });
  };
  snapshot();
  const subs = [
    api.onDidLayoutChange(snapshot),
    api.onDidAddPanel((panel) => {
      fixLater(panel.group);
      snapshot();
    }),
    api.onDidMovePanel((e) => {
      fixLater(e.panel.group);
      snapshot();
    }),
    api.onDidRemovePanel((panel) => {
      const place = places.get(panel.id);
      places.delete(panel.id);
      bumpLayout();
      if (wasClosedSilently(panel.id)) return;
      const tab = reopenable(panel, place);
      if (tab !== null) setClosed([...closed, tab].slice(-CLOSED_MAX));
    }),
  ];
  return () => {
    for (const s of subs) s.dispose();
  };
};
