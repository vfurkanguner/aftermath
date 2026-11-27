import { type DockPanelParams, decodeDockPanelParams } from "@aftermath/contracts";
import type { DockviewApi, IDockviewPanel } from "dockview-react";
import { useSyncExternalStore } from "react";
import { addProject, discardUnsent } from "@/data/store";
import { closeTerminal, isTerminalExited, releasePanel, setDockTerminalIds } from "@/terminal/terminal-client";

/*
 * The only holder of the `DockviewApi`. Every open/close/convert goes through here, so the
 * dock's panel params stay the one source of truth for "which chats are open".
 */

/** The panel and tab component names registered on `DockviewReact`. */
export const PANEL_COMPONENT = "chat";
export const TAB_COMPONENT = "chat";
/** The terminal panel's component and tab component name. */
export const TERMINAL_COMPONENT = "terminal";
/** The Usage panel's component and tab component name. */
export const USAGE_COMPONENT = "usage";
/** The Usage panel is a singleton: always this id. */
export const USAGE_PANEL_ID = "usage";
const PANEL_ID_PREFIX = "p-";
/** The narrowest a chat panel gets: its composer toolbar still fits (see `four-chats-narrow`). */
const PANEL_MIN_WIDTH_PX = 280;
const COMPOSER_INPUT_SELECTOR = '[data-testid="composer-input"]';
/** The textarea xterm takes its keyboard input from. */
const XTERM_INPUT_SELECTOR = "textarea.xterm-helper-textarea";
/** How many frames a terminal focus waits for its xterm to mount. */
const TERMINAL_FOCUS_MAX_FRAMES = 10;

export type DockSplit = "right" | "below";

export interface DockState {
  readonly activeThreadId: string | null;
  readonly activeProjectId: string | null;
  readonly openThreadIds: ReadonlySet<string>;
}

const EMPTY_STATE: DockState = {
  activeThreadId: null,
  activeProjectId: null,
  openThreadIds: new Set(),
};

let dockApi: DockviewApi | null = null;
let apiSubscriptions: { dispose(): void }[] = [];
let snapshot: DockState = EMPTY_STATE;
const listeners = new Set<() => void>();
/**
 * Panels closed by a restore's prune: their PTYs are dead already, so their removal sends no
 * `CloseTerminal`.
 */
const silentRemovals = new Set<string>();
/** Panels whose composer should take focus once they have mounted. */
const pendingFocus = new Set<string>();
/**
 * Threads created by a draft panel whose first send has not ended yet: the panel is still a
 * draft, but the thread is already in the sidebar. thread id → panel id.
 */
const claimedThreads = new Map<string, string>();

const forgetClaimsOf = (panelId: string): void => {
  for (const [threadId, owner] of claimedThreads) {
    if (owner === panelId) claimedThreads.delete(threadId);
  }
};

export const panelParams = (panel: IDockviewPanel | undefined): DockPanelParams | null =>
  panel === undefined ? null : decodeDockPanelParams(panel.params);

/** The project a panel belongs to; `null` for none and for the project-less Usage panel. */
export const projectIdOf = (p: DockPanelParams | null): string | null =>
  p === null || p.kind === "usage" ? null : p.projectId;

const sameIds = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  a.size === b.size && [...a].every((id) => b.has(id));

const computeState = (api: DockviewApi | null): DockState => {
  if (api === null) return EMPTY_STATE;
  const openThreadIds = new Set<string>();
  for (const panel of api.panels) {
    const p = panelParams(panel);
    if (p?.kind === "thread") openThreadIds.add(p.threadId);
  }
  const active = panelParams(api.activePanel);
  return {
    activeThreadId: active?.kind === "thread" ? active.threadId : null,
    activeProjectId: projectIdOf(active),
    openThreadIds,
  };
};

const refresh = (): void => {
  const next = computeState(dockApi);
  if (
    next.activeThreadId === snapshot.activeThreadId &&
    next.activeProjectId === snapshot.activeProjectId &&
    sameIds(next.openThreadIds, snapshot.openThreadIds)
  ) {
    return;
  }
  snapshot = next;
  for (const l of listeners) l();
};

/**
 * With `closeEmptyGroups` an emptied group goes away by itself; this is the guard that the
 * watermark really shows once the last panel is gone. Runs after dockview's own removal.
 */
export const dropEmptyGroups = (api: DockviewApi): void => {
  if (api.panels.length === 0) {
    if (api.groups.length > 0) api.clear();
    return;
  }
  for (const group of api.groups) {
    if (group.panels.length === 0) api.removeGroup(group);
  }
};

/**
 * A removed terminal panel closes its PTY. A removal is a close: dockview fires nothing here
 * for a panel moved between groups, so a move keeps its shell.
 */
const closeTerminalOnRemove = (panel: IDockviewPanel): void => {
  const silent = silentRemovals.delete(panel.id);
  const p = panelParams(panel);
  if (p?.kind !== "terminal") return;
  releasePanel(panel.id, p.terminalId);
  if (!silent && p.terminalId !== undefined) closeTerminal(p.terminalId);
};

/** The restore's prune closes `panel`: its PTY is dead already, so no `CloseTerminal`. */
export const closeSilently = (panel: IDockviewPanel): void => {
  silentRemovals.add(panel.id);
  panel.api.close();
  // Cleared by the removal; a close that removed nothing must not leave the id behind.
  silentRemovals.delete(panel.id);
};

/** The terminal ids the dock's panels hold (the stray sweep of a retried open spares them). */
const dockTerminalIds = (): ReadonlySet<string> => {
  const ids = new Set<string>();
  for (const panel of dockApi?.panels ?? []) {
    const p = panelParams(panel);
    if (p?.kind === "terminal" && p.terminalId !== undefined) ids.add(p.terminalId);
  }
  return ids;
};
setDockTerminalIds(dockTerminalIds);

export const setDockApi = (api: DockviewApi | null): void => {
  if (api === dockApi) return;
  for (const d of apiSubscriptions) d.dispose();
  apiSubscriptions = [];
  dockApi = api;
  if (api !== null) {
    apiSubscriptions = [
      api.onDidActivePanelChange(refresh),
      api.onDidAddPanel(refresh),
      api.onDidRemovePanel((panel) => {
        closeTerminalOnRemove(panel);
        forgetClaimsOf(panel.id);
        pendingFocus.delete(panel.id);
        refresh();
        queueMicrotask(() => {
          if (dockApi === api) dropEmptyGroups(api);
        });
      }),
      // Fires (batched) for parameter changes too, so a converted draft shows up here.
      api.onDidLayoutChange(refresh),
    ];
  }
  refresh();
};

const findThreadPanel = (api: DockviewApi, threadId: string): IDockviewPanel | undefined => {
  const claimant = claimedThreads.get(threadId);
  const claimed = claimant === undefined ? undefined : api.getPanel(claimant);
  if (claimed !== undefined) return claimed;
  return api.panels.find((panel) => {
    const p = panelParams(panel);
    return p?.kind === "thread" && p.threadId === threadId;
  });
};

/** A draft panel's first send created `threadId`: opening that thread now focuses this panel. */
export const claimThread = (threadId: string, panelId: string): void => {
  claimedThreads.set(threadId, panelId);
};

const addChatPanel = (api: DockviewApi, params: DockPanelParams, split?: DockSplit): string =>
  addDockPanel(api, PANEL_COMPONENT, TAB_COMPONENT, params, split);

const addDockPanel = (
  api: DockviewApi,
  component: string,
  tabComponent: string,
  params: DockPanelParams,
  split?: DockSplit | "within",
  id = `${PANEL_ID_PREFIX}${crypto.randomUUID()}`,
): string => {
  const base = {
    id,
    component,
    tabComponent,
    params,
    minimumWidth: PANEL_MIN_WIDTH_PX,
  };
  const group = api.activeGroup;
  if (group === undefined) {
    api.addPanel<DockPanelParams>(base);
  } else {
    api.addPanel<DockPanelParams>({
      ...base,
      position: { referenceGroup: group, direction: split ?? "within" },
    });
  }
  refresh();
  return id;
};

const requestFocus = (panelId: string): void => {
  pendingFocus.add(panelId);
};

export const hasFocusRequest = (panelId: string): boolean => pendingFocus.has(panelId);

/** Called by a mounted panel once the request is done with: true once per request. */
export const takeFocusRequest = (panelId: string): boolean => pendingFocus.delete(panelId);

/** Focuses the composer inside `root` (a mounted chat panel); false when it is not there yet. */
export const focusComposerIn = (root: HTMLElement): boolean => {
  const input = root.querySelector<HTMLElement>(COMPOSER_INPUT_SELECTOR);
  if (input === null) return false;
  input.focus();
  return true;
};

export const openThread = (
  threadId: string,
  projectId: string,
  opts?: { split?: boolean },
): void => {
  const api = dockApi;
  if (api === null) return;
  const existing = findThreadPanel(api, threadId);
  if (existing !== undefined) {
    existing.api.setActive();
    return;
  }
  addChatPanel(api, { kind: "thread", projectId, threadId }, opts?.split ? "right" : undefined);
};

export const openDraft = (
  projectId: string,
  opts?: { split?: DockSplit; focusComposer?: boolean },
): void => {
  const api = dockApi;
  if (api === null) return;
  if (opts?.split === undefined) {
    const active = api.activePanel;
    const p = panelParams(active);
    if (active !== undefined && p?.kind === "draft" && p.projectId === projectId) {
      active.api.setActive();
      if (opts?.focusComposer) {
        const root = document.querySelector<HTMLElement>(
          `[data-testid="chat-panel"][data-panel-id="${CSS.escape(active.id)}"]`,
        );
        if (root !== null) focusComposerIn(root);
      }
      return;
    }
  }
  const id = addChatPanel(api, { kind: "draft", projectId }, opts?.split);
  if (opts?.focusComposer) requestFocus(id);
};

/** Adds a project through the folder picker and opens a draft on it (nothing on cancel). */
export const addProjectAndOpen = async (focusComposer = false): Promise<void> => {
  const id = await addProject();
  if (id !== null) openDraft(id, { focusComposer });
};

/** A no-op when the panel is gone (closed while its first send ran). */
export const convertDraft = (panelId: string, threadId: string): void => {
  const api = dockApi;
  if (api === null) return;
  claimedThreads.delete(threadId);
  const panel = api.getPanel(panelId);
  const p = panelParams(panel);
  // No composer will take a failed first send's text and uploads: they are discarded.
  if (panel === undefined || p === null || p.kind === "usage") {
    discardUnsent(threadId);
    return;
  }
  // Backstop for ruling 2: if another panel already shows the thread, it wins. Its composer
  // mounted before the send ended, so it never takes the unsent message either.
  const other = findThreadPanel(api, threadId);
  if (other !== undefined && other.id !== panelId) {
    discardUnsent(threadId);
    other.api.setActive();
    panel.api.close();
    return;
  }
  const next: DockPanelParams = { kind: "thread", projectId: p.projectId, threadId };
  panel.api.updateParameters(next);
  refresh();
};

/** Focuses the xterm inside `root` (a mounted terminal panel); false when it is not there yet. */
export const focusTerminalIn = (root: HTMLElement): boolean => {
  const input = root.querySelector<HTMLElement>(XTERM_INPUT_SELECTOR);
  if (input === null) return false;
  input.focus();
  return true;
};

/** Focuses a terminal panel's xterm, waiting a few frames for it to mount. */
const focusTerminalPanel = (panelId: string): void => {
  let tries = 0;
  const attempt = (): void => {
    const root = document.querySelector<HTMLElement>(
      `[data-testid="terminal-panel"][data-panel-id="${CSS.escape(panelId)}"]`,
    );
    if (root !== null && focusTerminalIn(root)) return;
    tries += 1;
    if (tries < TERMINAL_FOCUS_MAX_FRAMES) requestAnimationFrame(attempt);
  };
  attempt();
};

export const openTerminal = (opts: {
  projectId: string;
  threadId?: string;
  split?: DockSplit | "within";
}): void => {
  const api = dockApi;
  if (api === null) return;
  const params: DockPanelParams = {
    kind: "terminal",
    projectId: opts.projectId,
    ...(opts.threadId === undefined ? {} : { threadId: opts.threadId }),
  };
  addDockPanel(api, TERMINAL_COMPONENT, TERMINAL_COMPONENT, params, opts.split);
};

/**
 * ⌘J. On a chat: that project's live terminal, activated and focused, or a new one below. On a
 * terminal: a new terminal tab beside it. On an empty dock: a terminal on `fallbackProjectId`.
 */
export const terminalShortcut = (fallbackProjectId?: string): void => {
  const api = dockApi;
  if (api === null) return;
  const active = api.activePanel;
  const p = panelParams(active);
  if (active === undefined || p === null) {
    if (api.panels.length === 0 && fallbackProjectId !== undefined) {
      openTerminal({ projectId: fallbackProjectId });
    }
    return;
  }
  if (p.kind === "usage") {
    // The Usage panel has no project: the empty-dock rule's project, as a new tab beside it.
    if (fallbackProjectId !== undefined) openTerminal({ projectId: fallbackProjectId, split: "within" });
    return;
  }
  if (p.kind === "terminal") {
    openTerminal({
      projectId: p.projectId,
      ...(p.threadId === undefined ? {} : { threadId: p.threadId }),
      split: "within",
    });
    return;
  }
  const existing = api.panels.find((panel) => {
    const q = panelParams(panel);
    // An exited shell is not that project's terminal any more: ⌘J opens a fresh one.
    return q?.kind === "terminal" && q.projectId === p.projectId && !isTerminalExited(panel.id);
  });
  if (existing !== undefined) {
    existing.api.setActive();
    focusTerminalPanel(existing.id);
    return;
  }
  openTerminal({
    projectId: p.projectId,
    ...(p.kind === "thread" ? { threadId: p.threadId } : {}),
    split: "below",
  });
};

/** A no-op on an empty dock. */
export const closeActivePanel = (): void => {
  dockApi?.activePanel?.api.close();
};

export const activeProjectId = (): string | null => projectIdOf(panelParams(dockApi?.activePanel));

/** ⌘U and the sidebar's Usage: activates the singleton Usage panel, or adds it. */
export const openUsage = (): void => {
  const api = dockApi;
  if (api === null) return;
  const existing = api.getPanel(USAGE_PANEL_ID);
  if (existing !== undefined) {
    existing.api.setActive();
    return;
  }
  addDockPanel(api, USAGE_COMPONENT, USAGE_COMPONENT, { kind: "usage" }, undefined, USAGE_PANEL_ID);
};

const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

/** Diagnostics, counts only. */
export const dockDiagnostics = (): {
  claimedThreads: number;
  pendingFocus: number;
  listeners: number;
  silentRemovals: number;
} => ({
  claimedThreads: claimedThreads.size,
  pendingFocus: pendingFocus.size,
  listeners: listeners.size,
  silentRemovals: silentRemovals.size,
});

export const useDockState = (): DockState => useSyncExternalStore(subscribe, () => snapshot);
