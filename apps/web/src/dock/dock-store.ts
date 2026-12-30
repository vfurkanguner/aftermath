import {
  type AccountTerminalAction,
  type DockPanelParams,
  decodeDockPanelParams,
} from "@aftermath/contracts";
import { closeSettings, openSettingsTab } from "@/settings/settings-store";
import type { DockviewApi, IDockviewPanel } from "dockview-react";
import { useSyncExternalStore } from "react";
import { addProject, discardUnsent, getThreadMeta, isGeneralProjectId, onWorkspace } from "@/data/store";
import {
  addKnownTerminalIds,
  closeTerminal,
  isTerminalExited,
  isTerminalGone,
  receivedOutputUnits,
  releasePanel,
  write as writeTerminal,
} from "@/terminal/terminal-client";
import { dropSideTabs, rekeySideTabs } from "@/side/side-tabs-store";
import { markPruned } from "./restore-guard";
import {
  ACCOUNT_TERMINAL_TITLE,
  releaseAccountPanel,
  requestAccountOpen,
} from "./account-terminal-open";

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
/**
 * UI 1: the Scheduled tasks and From terminal panels, opened from the sidebar under Usage. Each is
 * a singleton; its component, tab component and panel id are all this name.
 */
export const SCHEDULED_COMPONENT = "scheduled";
export const FROM_TERMINAL_COMPONENT = "from-terminal";
/** UI v2: the Docs panel, a singleton like Scheduled (component, tab component and panel id). */
export const DOCS_COMPONENT = "docs";
export const PULL_REQUESTS_COMPONENT = "prs";
/** UI v2: the Skills and Plugins panels, singletons like Docs. */
export const SKILLS_COMPONENT = "skills";
export const PLUGINS_COMPONENT = "plugins";
/** The Artifacts gallery, a singleton like Docs. */
export const ARTIFACTS_COMPONENT = "artifacts";
/** The board panel's component and tab component name (phase 6). */
export const BOARD_COMPONENT = "board";
/**
 * Phase 9: the old Settings panel's and an account terminal's component and tab component names.
 * Settings is a modal now; its name stays registered only so an older saved layout still restores
 * (layout-persistence then drops the panel).
 */
export const SETTINGS_COMPONENT = "settings";
export const ACCOUNT_TERMINAL_COMPONENT = "account-terminal";
/** One board per project: its panel id is `board:<projectId>`. */
export const boardPanelId = (projectId: string): string => `board:${projectId}`;
/** Git panel: the Source Control panel's component and tab component name. */
export const SCM_COMPONENT = "scm";
/** One Source Control panel per project: its panel id is `scm:<projectId>`. */
export const scmPanelId = (projectId: string): string => `scm:${projectId}`;
const PANEL_ID_PREFIX = "p-";
/** The narrowest a chat panel gets: its composer toolbar still fits (see `four-chats-narrow`). */
const PANEL_MIN_WIDTH_PX = 280;
const COMPOSER_INPUT_SELECTOR = '[data-testid="composer-input"]';
/** The textarea xterm takes its keyboard input from. */
const XTERM_INPUT_SELECTOR = "textarea.xterm-helper-textarea";
/** How many frames a terminal focus waits for its xterm to mount. */
const TERMINAL_FOCUS_MAX_FRAMES = 10;

export type DockSplit = "right" | "below";

/** The chat the side column follows (side panels). */
export interface ActiveChat {
  /** The thread id, or `draft:<panelId>` for a draft. */
  readonly key: string;
  readonly projectId: string;
  readonly threadId: string | null;
  /** A draft with its Worktree toggle on: the checkout does not exist until the first message. */
  readonly worktreePending: boolean;
}

const DRAFT_KEY_PREFIX = "draft:";
export const draftKey = (panelId: string): string => `${DRAFT_KEY_PREFIX}${panelId}`;

const sameChat = (a: ActiveChat | null, b: ActiveChat | null): boolean =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.key === b.key &&
    a.projectId === b.projectId &&
    a.threadId === b.threadId &&
    a.worktreePending === b.worktreePending);

export interface DockState {
  readonly activeThreadId: string | null;
  readonly activeProjectId: string | null;
  /** What the active panel shows (a chat, a board, Docs, ...); `null` on an empty dock. */
  readonly activeKind: DockPanelParams["kind"] | null;
  readonly openThreadIds: ReadonlySet<string>;
}

const EMPTY_STATE: DockState = {
  activeThreadId: null,
  activeProjectId: null,
  activeKind: null,
  openThreadIds: new Set(),
};

let dockApi: DockviewApi | null = null;
let apiSubscriptions: { dispose(): void }[] = [];
let snapshot: DockState = EMPTY_STATE;
/**
 * The dock's active chat, else the last one that was and still has a dock panel; `null` when no
 * chat panel is open (the column then shows its empty state, while the chats' sets stay in memory
 * for when they reopen: final review M1).
 */
let activeChat: ActiveChat | null = null;
/** Chats that were active, most recent first: where the column falls back to when a draft closes unsent. */
let recentChats: readonly ActiveChat[] = [];
const RECENT_CHATS_MAX = 8;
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

/**
 * The group each project's card chats open into (the one to the right of its board), by id. A
 * group that was closed or emptied is gone from the dock, so the next card chat makes a new one.
 */
const cardChatGroups = new Map<string, string>();

const forgetClaimsOf = (panelId: string): void => {
  for (const [threadId, owner] of claimedThreads) {
    if (owner === panelId) claimedThreads.delete(threadId);
  }
};

export const panelParams = (panel: IDockviewPanel | undefined): DockPanelParams | null =>
  panel === undefined ? null : decodeDockPanelParams(panel.params);

/**
 * Panels that belong to no project: Usage, Scheduled and From terminal (every project's), and
 * phase 9's Settings and account terminals.
 */
type ProjectlessParams = Extract<
  DockPanelParams,
  { kind: "usage" | "scheduled" | "from-terminal" | "docs" | "prs" | "skills" | "plugins" | "artifacts" | "settings" | "account-terminal" }
>;
export const isProjectless = (p: DockPanelParams): p is ProjectlessParams =>
  p.kind === "usage" ||
  p.kind === "scheduled" ||
  p.kind === "from-terminal" ||
  p.kind === "docs" ||
  p.kind === "prs" ||
  p.kind === "skills" ||
  p.kind === "plugins" ||
  p.kind === "artifacts" ||
  p.kind === "settings" ||
  p.kind === "account-terminal";

/** The project a panel belongs to; `null` for none, project-less panels, and hidden General chats. */
export const projectIdOf = (p: DockPanelParams | null): string | null =>
  p === null || isProjectless(p) || isGeneralProjectId(p.projectId) ? null : p.projectId;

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
    activeKind: active?.kind ?? null,
    openThreadIds,
  };
};

/** The chat `panel` shows, a project-free daily one too; `null` for non-chats and a draft with no project picked. */
const chatOf = (panel: IDockviewPanel | undefined): ActiveChat | null => {
  const p = panelParams(panel);
  if (panel === undefined || p === null) return null;
  if (p.kind === "thread") {
    return {
      key: p.threadId,
      projectId: p.projectId,
      threadId: p.threadId,
      worktreePending: false,
    };
  }
  if (p.kind === "draft") {
    if (p.projectId === null) return null;
    return {
      key: draftKey(panel.id),
      projectId: p.projectId,
      threadId: null,
      worktreePending: p.worktree === true,
    };
  }
  return null;
};

/**
 * A remembered chat as it is now: a draft's `worktreePending` is read from its panel's params (a
 * snapshot in `recentChats` can predate a toggle or the first send), and a draft panel that became
 * its thread reads as that thread. A chat with no panel any more keeps what was remembered.
 */
const liveChat = (c: ActiveChat | null): ActiveChat | null => {
  if (c === null || c.threadId !== null || !c.key.startsWith(DRAFT_KEY_PREFIX)) return c;
  const panel = dockApi?.getPanel(c.key.slice(DRAFT_KEY_PREFIX.length));
  return panel === undefined ? c : chatOf(panel);
};

/** Whether a chat still has a dock panel: its thread's, or its draft's. */
const panelOfChat = (c: ActiveChat): boolean => {
  const api = dockApi;
  if (api === null) return false;
  if (c.threadId !== null) return findThreadPanel(api, c.threadId) !== undefined;
  return api.getPanel(c.key.slice(DRAFT_KEY_PREFIX.length)) !== undefined;
};

/** `c` as it is now, or `null` when it has no dock panel any more. */
const openChat = (c: ActiveChat | null): ActiveChat | null => {
  const live = liveChat(c);
  return live !== null && panelOfChat(live) ? live : null;
};

/** The most recent remembered chat that still has a dock panel. */
const firstOpenChat = (): ActiveChat | null => {
  for (const c of recentChats) {
    const open = openChat(c);
    if (open !== null) return open;
  }
  return null;
};

/** Whether the chat with this key (a thread id or a draft key) has a dock panel now. */
export const chatHasPanel = (key: string): boolean =>
  key.startsWith(DRAFT_KEY_PREFIX)
    ? dockApi?.getPanel(key.slice(DRAFT_KEY_PREFIX.length)) !== undefined
    : dockApi !== null && findThreadPanel(dockApi, key) !== undefined;

const refresh = (): void => {
  const next = computeState(dockApi);
  // A non-chat active panel (board, terminal, usage, settings) keeps the last chat.
  // dockview still reports a panel that is being removed as active until it picks the next one.
  const live = dockApi?.activePanel;
  const current =
    live !== undefined && dockApi?.getPanel(live.id) !== undefined ? chatOf(live) : null;
  const nextChat = current ?? openChat(activeChat) ?? firstOpenChat();
  if (current !== null) {
    recentChats = [current, ...recentChats.filter((c) => c.key !== current.key)].slice(
      0,
      RECENT_CHATS_MAX,
    );
  }
  const chatChanged = !sameChat(nextChat, activeChat);
  if (
    !chatChanged &&
    next.activeThreadId === snapshot.activeThreadId &&
    next.activeProjectId === snapshot.activeProjectId &&
    next.activeKind === snapshot.activeKind &&
    sameIds(next.openThreadIds, snapshot.openThreadIds)
  ) {
    return;
  }
  snapshot = next;
  activeChat = nextChat;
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
  if (p?.kind === "account-terminal") {
    releasePanel(panel.id, p.terminalId);
    releaseAccountPanel(panel.id, p.terminalId);
    if (!silent && p.terminalId !== undefined) closeTerminal(p.terminalId);
    return;
  }
  if (p?.kind !== "terminal") return;
  releasePanel(panel.id, p.terminalId);
  if (!silent && p.terminalId !== undefined) closeTerminal(p.terminalId);
};

/**
 * A draft panel that closes unsent is gone for good: its column tabs end with it (a thread's set
 * stays, so reopening the chat shows it again).
 */
const dropClosedDraft = (panel: IDockviewPanel): void => {
  if (panelParams(panel)?.kind !== "draft") return;
  forgetChat(draftKey(panel.id));
};

/** Drops a chat that is gone for good (a closed draft, a deleted thread): its column tabs and recency. */
const forgetChat = (key: string): void => {
  dropSideTabs(key);
  chatsByKey.delete(key);
  recentChats = recentChats.filter((c) => c.key !== key);
  // The column falls back to the most recent chat that is still open, else nothing.
  if (activeChat?.key === key) {
    activeChat = firstOpenChat();
    // `refresh` compares against the value just assigned and would see no change: tell the column.
    for (const l of listeners) l();
  }
};

/**
 * A restore's prune is no close of the owner's, so "Reopen closed tab" never offers it
 * (`restore-guard`; `tab-actions`' listener runs after ours).
 */
export { asRestore, markPruned, wasClosedSilently } from "./restore-guard";

/** The restore's prune closes `panel`: its PTY is dead already, so no `CloseTerminal`. */
export const closeSilently = (panel: IDockviewPanel): void => {
  silentRemovals.add(panel.id);
  markPruned(panel.id);
  panel.api.close();
  // Cleared by the removal; a close that removed nothing must not leave the id behind.
  silentRemovals.delete(panel.id);
};

/** The terminal ids the dock's panels hold (the stray sweep of a retried open spares them). */
const dockTerminalIds = (): ReadonlySet<string> => {
  const ids = new Set<string>();
  for (const panel of dockApi?.panels ?? []) {
    const p = panelParams(panel);
    if ((p?.kind === "terminal" || p?.kind === "account-terminal") && p.terminalId !== undefined) {
      ids.add(p.terminalId);
    }
  }
  return ids;
};
addKnownTerminalIds(dockTerminalIds);
// Re-evaluate `activeProjectId` / `activeChat` once workspace metadata arrives (e.g. restored General panels).
onWorkspace(() => {
  if (dockApi !== null) refresh();
});

/** The dock, for the tab menu's moves and closes (`tab-actions`); `null` before it exists. */
export const getDockApi = (): DockviewApi | null => dockApi;

/**
 * UI 6 "Reopen closed tab": adds a panel back at `groupId`/`index` when that group is still there,
 * else in the active group. Singletons (Usage, a board, Source Control) keep their fixed id, so a
 * second copy never opens; returns the panel id.
 */
export const addPanelBack = (opts: {
  component: string;
  params: DockPanelParams;
  id?: string;
  groupId?: string;
  index?: number;
}): string | null => {
  const api = dockApi;
  if (api === null) return null;
  if (opts.id !== undefined) {
    const existing = api.getPanel(opts.id);
    if (existing !== undefined) {
      existing.api.setActive();
      return existing.id;
    }
  }
  const id = opts.id ?? `${PANEL_ID_PREFIX}${crypto.randomUUID()}`;
  const group = opts.groupId === undefined ? undefined : api.getGroup(opts.groupId);
  const base = {
    id,
    component: opts.component,
    tabComponent: opts.component,
    params: opts.params,
    minimumWidth: PANEL_MIN_WIDTH_PX,
  };
  if (group !== undefined) {
    api.addPanel<DockPanelParams>({
      ...base,
      position: { referenceGroup: group.id, direction: "within", index: Math.min(opts.index ?? group.panels.length, group.panels.length) },
    });
  } else if (api.activeGroup !== undefined) {
    api.addPanel<DockPanelParams>({ ...base, position: { referenceGroup: api.activeGroup, direction: "within" } });
  } else {
    api.addPanel<DockPanelParams>(base);
  }
  api.getPanel(id)?.api.setActive();
  refresh();
  return id;
};

export const setDockApi = (api: DockviewApi | null): void => {
  if (api === dockApi) return;
  for (const d of apiSubscriptions) d.dispose();
  apiSubscriptions = [];
  dockApi = api;
  cardChatGroups.clear();
  if (api !== null) {
    apiSubscriptions = [
      api.onDidActivePanelChange(refresh),
      api.onDidAddPanel(refresh),
      api.onDidRemovePanel((panel) => {
        closeTerminalOnRemove(panel);
        dropClosedDraft(panel);
        forgetClaimsOf(panel.id);
        pendingFocus.delete(panel.id);
        emptyDrafts.delete(panel.id);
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

/** Whether a panel shows `threadId` right now (a closed tab's thread has none). */
export const threadPanelOpen = (threadId: string): boolean =>
  dockApi !== null && findThreadPanel(dockApi, threadId) !== undefined;

/**
 * The thread was deleted: closes every panel showing it and forgets its column tabs and recency.
 * Its terminals are the caller's to end first (`closeChatTerminals`, which also reaches the server).
 */
export const closeThreadPanels = (threadId: string): void => {
  const api = dockApi;
  const claimant = claimedThreads.get(threadId);
  claimedThreads.delete(threadId);
  if (api !== null) {
    const shown = api.panels.filter((panel) => {
      const p = panelParams(panel);
      return panel.id === claimant || (p?.kind === "thread" && p.threadId === threadId);
    });
    for (const panel of shown) panel.api.close();
  }
  forgetChat(threadId);
};

/** The project left Aftermath: its board, Source Control, drafts and terminals close with it. */
export const closeProjectPanels = (projectId: string): void => {
  for (const panel of (dockApi?.panels ?? []).filter((x) => projectIdOf(panelParams(x)) === projectId)) panel.api.close();
};

/** A draft panel's first send created `threadId`: opening that thread now focuses this panel. */
export const claimThread = (threadId: string, panelId: string): void => {
  claimedThreads.set(threadId, panelId);
};

/** `groupId` places the panel in that group; without it, beside or within the active group. */
const addChatPanel = (
  api: DockviewApi,
  params: DockPanelParams,
  split?: DockSplit,
  groupId?: string,
): string => addDockPanel(api, PANEL_COMPONENT, TAB_COMPONENT, params, split, undefined, undefined, groupId);

const addDockPanel = (
  api: DockviewApi,
  component: string,
  tabComponent: string,
  params: DockPanelParams,
  split?: DockSplit | "within",
  id = `${PANEL_ID_PREFIX}${crypto.randomUUID()}`,
  title?: string,
  referenceGroup?: string,
): string => {
  const base = {
    id,
    component,
    tabComponent,
    params,
    ...(title === undefined ? {} : { title }),
    minimumWidth: PANEL_MIN_WIDTH_PX,
  };
  const group = referenceGroup ?? api.activeGroup;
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

/**
 * Asked of a composer folded into its floating button: unfold and take focus. The composer
 * listens for it on its input (`Composer`), so every caller that focuses a composer reaches a
 * hidden one too.
 */
export const REVEAL_COMPOSER_EVENT = "am:reveal-composer";
/**
 * Set on the folded composer's floating button just before the app itself focuses it: its
 * tooltip stays closed until the pointer arrives or focus leaves (a Tab to it still shows it).
 */
export const QUIET_FOCUS_ATTR = "data-quiet-focus";

/**
 * Focuses the composer inside `root` (a mounted chat panel); false when it is not there yet. A
 * hidden composer is unfolded first and focuses itself once shown; with `reveal: false` (focus
 * merely handed back, e.g. the side panel closing) it stays folded and its floating button takes
 * the focus instead. `text` also goes into it, at the caret (nothing is sent).
 */
export const focusComposerIn = (root: HTMLElement, opts?: { reveal?: boolean; text?: string }): boolean => {
  const input = root.querySelector<HTMLElement>(COMPOSER_INPUT_SELECTOR);
  if (input === null) return false;
  // Covered (the review pane over a narrow chat makes its column inert): nothing in it can take
  // focus, so the caller's fallback must run instead of focus silently dropping to the page.
  if (input.closest("[inert]") !== null) return false;
  if (opts?.text !== undefined) {
    input.dispatchEvent(new CustomEvent(REVEAL_COMPOSER_EVENT, { bubbles: true, detail: opts.text }));
    return true;
  }
  if (input.closest('[data-composer-hidden="true"]') !== null) {
    if (opts?.reveal === false) {
      const show = root.querySelector<HTMLElement>('[data-testid="composer-show"]');
      if (show === null) return false;
      show.setAttribute(QUIET_FOCUS_ATTR, "");
      show.focus();
      return true;
    }
    input.dispatchEvent(new CustomEvent(REVEAL_COMPOSER_EVENT, { bubbles: true }));
    return true;
  }
  input.focus();
  return true;
};

/**
 * A chat panel's composer folded into its floating button (`true`) or shown. Kept in the panel's
 * params, so each tab keeps its own choice across a restart; a no-op on anything but a chat.
 */
export const setComposerHidden = (panelId: string, hidden: boolean): void => {
  const panel = dockApi?.getPanel(panelId);
  const p = panelParams(panel);
  if (panel === undefined || (p?.kind !== "draft" && p?.kind !== "thread")) return;
  if ((p.composerHidden === true) === hidden) return;
  // dockview merges params and deletes a key passed as `undefined`: shown removes the key.
  panel.api.updateParameters({ ...p, composerHidden: hidden ? true : undefined });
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

/** The thread goes on under another id (it came back from another machine): its open tab shows that one. */
export const followThread = (from: string, to: string, projectId: string): void => {
  const panel = dockApi === null ? undefined : findThreadPanel(dockApi, from);
  if (dockApi === null || panel === undefined) return;
  // Only a tab that is looked at goes on by itself; another keeps its banner with the way there.
  if (dockApi.activePanel?.id !== panel.id) return;
  openThread(to, projectId);
  if (findThreadPanel(dockApi, to) !== undefined) panel.api.close();
};

/**
 * Draft panels whose composer holds nothing (no text, no attachment), as each composer reports
 * it (`setDraftEmpty`). An untouched new chat is never stacked on: the next "new chat" goes back
 * to it instead of opening another.
 */
const emptyDrafts = new Set<string>();
export const setDraftEmpty = (panelId: string, empty: boolean): void => {
  if (empty) emptyDrafts.add(panelId);
  else emptyDrafts.delete(panelId);
};

/** The open draft panel nobody has written in yet, if any (the active one first). */
const untouchedDraft = (api: DockviewApi): IDockviewPanel | undefined => {
  const isUntouched = (p: IDockviewPanel | undefined): p is IDockviewPanel =>
    p !== undefined && panelParams(p)?.kind === "draft" && emptyDrafts.has(p.id);
  if (isUntouched(api.activePanel)) return api.activePanel;
  return api.panels.find(isUntouched);
};

/**
 * Opens (or, without a split, reuses the active) draft of `projectId`. Without a split, an
 * untouched draft (no text, no attachment) anywhere in the dock is reused rather than stacked on:
 * it moves to `projectId` (and the requested "Worktree" toggle) and comes to the front. Returns the draft panel's
 * id, so a caller can hand its composer text (`insertIntoComposer`); `null` before the dock exists.
 * `worktree` (phase 10 T12) opens the draft with its "Worktree" toggle on; an active draft of the
 * project whose toggle differs is never flipped: a new draft opens beside it.
 */
export const openDraft = (
  projectId: string | null,
  opts?: { split?: DockSplit; focusComposer?: boolean; worktree?: boolean },
): string | null => {
  const api = dockApi;
  if (api === null) return null;
  const worktree = projectId !== null && opts?.worktree === true;
  if (opts?.split === undefined) {
    const active = api.activePanel;
    const p = panelParams(active);
    if (
      active !== undefined &&
      p?.kind === "draft" &&
      p.bot !== true &&
      p.projectId === projectId &&
      (p.worktree === true) === worktree
    ) {
      active.api.setActive();
      if (opts?.focusComposer) {
        const root = document.querySelector<HTMLElement>(
          `[data-testid="chat-panel"][data-panel-id="${CSS.escape(active.id)}"]`,
        );
        if (root !== null) focusComposerIn(root);
      }
      return active.id;
    }
  }
  // An explicit split asks for a second pane beside: only a plain new chat is never stacked.
  const untouched = opts?.split === undefined ? untouchedDraft(api) : undefined;
  if (untouched !== undefined) {
    const p = panelParams(untouched);
    if (p?.kind === "draft" && (p.projectId !== projectId || (p.worktree === true) !== worktree)) {
      // dockview merges params and deletes a key passed as `undefined`: off removes the key.
      untouched.api.updateParameters({ ...p, projectId, worktree: worktree ? true : undefined });
    }
    untouched.api.setActive();
    if (opts?.focusComposer) {
      // Mounted already (the usual case): focus it now; a hidden tab takes the request on mount.
      const root = document.querySelector<HTMLElement>(
        `[data-testid="chat-panel"][data-panel-id="${CSS.escape(untouched.id)}"]`,
      );
      // A request is read only on mount: a mounted panel that cannot take focus now (covered,
      // inert) gets none, or it would steal focus whenever the panel next remounts.
      if (root === null) requestFocus(untouched.id);
      else focusComposerIn(root);
    }
    return untouched.id;
  }
  // The key only when on, so a plain draft's params (and a saved layout) are unchanged.
  const id = addChatPanel(
    api,
    { kind: "draft", projectId, ...(worktree ? { worktree: true } : {}) },
    opts?.split,
  );
  if (opts?.focusComposer) requestFocus(id);
  return id;
};

/** A new bot's screen: the one there is, or a tab of its own. */
export const openNewBot = (projectId: string | null): void => {
  const api = dockApi;
  if (api === null) return;
  const open = api.panels.find((p) => {
    const params = panelParams(p);
    return params?.kind === "draft" && params.bot === true;
  });
  if (open !== undefined) open.api.setActive();
  else addChatPanel(api, { kind: "draft", projectId, bot: true });
};

/**
 * The draft composer's "Worktree" toggle (phase 10 T12): stored in that draft panel's params, so
 * a saved layout keeps it and `openDraft` can tell the drafts apart. A no-op unless `panelId` is
 * a draft (a draft that already turned into its thread keeps its thread params).
 */
export const setDraftWorktree = (panelId: string, worktree: boolean): void => {
  const panel = dockApi?.getPanel(panelId);
  const p = panelParams(panel);
  if (panel === undefined || p?.kind !== "draft") return;
  // dockview merges params and deletes a key passed as `undefined`: off removes the key.
  panel.api.updateParameters({ ...p, worktree: worktree ? true : undefined });
};

/**
 * UI v3 P8d: a chat moved to another project; its open panels follow it (their header, side tabs
 * and links read the panel's project).
 */
export const setThreadPanelsProject = (threadId: string, projectId: string): void => {
  const api = dockApi;
  if (api === null) return;
  for (const panel of api.panels) {
    const p = panelParams(panel);
    if (p?.kind === "thread" && p.threadId === threadId && p.projectId !== projectId) panel.api.updateParameters({ ...p, projectId });
  }
  refresh();
};

/**
 * The draft composer's project chip (UI v2): the draft moves to `projectId`, keeping its text and
 * attachments (the composer stays mounted). Its "Worktree" toggle goes off: the new project may
 * not be a git repository. A no-op unless `panelId` is a draft.
 */
export const setDraftProject = (panelId: string, projectId: string | null): void => {
  const panel = dockApi?.getPanel(panelId);
  const p = panelParams(panel);
  if (panel === undefined || p?.kind !== "draft" || p.projectId === projectId) return;
  panel.api.updateParameters({ ...p, projectId, worktree: undefined });
  refresh();
};

/**
 * A group's "+" (after its tabs, as in a browser): a new chat in that group, on the project of
 * the group's shown panel, else the dock's active one, else `fallbackProjectId`; with no project
 * at all, what the sidebar's New chat does. Unlike ⌘T it stays in its group: only an untouched
 * draft of this group is reused (never one elsewhere, never one with text in it).
 */
export const newChatInGroup = (groupId: string, fallbackProjectId?: string): void => {
  const api = dockApi;
  if (api === null) return;
  const group = api.getGroup(groupId);
  if (group === undefined) return;
  const shown = group.activePanel;
  const projectId = projectIdOf(panelParams(shown)) ?? activeProjectId() ?? fallbackProjectId ?? null;
  const untouched = group.panels.find((p) => panelParams(p)?.kind === "draft" && emptyDrafts.has(p.id));
  if (untouched !== undefined) {
    const p = panelParams(untouched);
    if (p?.kind === "draft" && (p.projectId !== projectId || p.worktree === true)) {
      untouched.api.updateParameters({ ...p, projectId, worktree: undefined });
    }
    untouched.api.setActive();
    const root = document.querySelector<HTMLElement>(
      `[data-testid="chat-panel"][data-panel-id="${CSS.escape(untouched.id)}"]`,
    );
    // As in `openDraft`: a focus request only for a panel not mounted yet.
    if (root === null) requestFocus(untouched.id);
    else focusComposerIn(root);
    return;
  }
  // Into this group by reference, whether or not it is the active one (or shows a panel).
  requestFocus(addChatPanel(api, { kind: "draft", projectId }, undefined, group.id));
};

/** Adds a project through the folder picker and opens a draft on it (nothing on cancel). */
export const addProjectAndOpen = async (focusComposer = false): Promise<void> => {
  const id = await addProject();
  if (id !== null) openDraft(id, { focusComposer });
};

/**
 * The draft's column tabs move to the thread id, and the "last chat" follows when the draft is
 * not the active panel at that moment.
 */
const moveDraftChat = (panelId: string, threadId: string): void => {
  const from = draftKey(panelId);
  rekeySideTabs(from, threadId);
  const moved = (c: ActiveChat): ActiveChat => ({
    ...c,
    key: threadId,
    threadId,
    worktreePending: false,
  });
  if (activeChat?.key === from) activeChat = moved(activeChat);
  recentChats = recentChats.map((c) => (c.key === from ? moved(c) : c));
};

/** A no-op when the panel is gone (closed while its first send ran). */
export const convertDraft = (panelId: string, threadId: string, createdProjectId?: string): void => {
  const api = dockApi;
  if (api === null) return;
  claimedThreads.delete(threadId);
  const panel = api.getPanel(panelId);
  const p = panelParams(panel);
  // No composer will take a failed first send's text and uploads: they are discarded.
  if (panel === undefined || p === null || isProjectless(p)) {
    discardUnsent(threadId);
    return;
  }
  const resolvedProjectId = createdProjectId ?? p.projectId;
  if (resolvedProjectId === null) {
    discardUnsent(threadId);
    return;
  }
  // Backstop for ruling 2: if another panel already shows the thread, it wins. Its composer
  // mounted before the send ended, so it never takes the unsent message either.
  const other = findThreadPanel(api, threadId);
  if (other !== undefined && other.id !== panelId) {
    discardUnsent(threadId);
    moveDraftChat(panelId, threadId);
    other.api.setActive();
    panel.api.close();
    return;
  }
  const next: DockPanelParams = { kind: "thread", projectId: resolvedProjectId, threadId };
  moveDraftChat(panelId, threadId);
  // dockview merges params: a draft's `worktree` key is dropped explicitly (`undefined` deletes).
  panel.api.updateParameters({ ...next, worktree: undefined, bot: undefined });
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

/** Focuses the active chat's composer, waiting a few frames for its panel to mount; nothing on another tab. */
export const focusActiveComposer = (): void => {
  let tries = 0;
  const attempt = (): void => {
    const id = activeChatPanelId();
    if (id === null) return;
    const root = document.querySelector<HTMLElement>(`[data-testid="chat-panel"][data-panel-id="${CSS.escape(id)}"]`);
    if (root !== null && focusComposerIn(root)) return;
    tries += 1;
    if (tries < TERMINAL_FOCUS_MAX_FRAMES) requestAnimationFrame(attempt);
  };
  attempt();
};

/** Closes the dock terminal panels of `threadId` (each removal ends its PTY). */
export const closeDockTerminalsOf = (threadId: string): void => {
  for (const panel of [...(dockApi?.panels ?? [])]) {
    const p = panelParams(panel);
    if (p?.kind === "terminal" && p.threadId === threadId) panel.api.close();
  }
};

/** Shows the dock panel that holds `terminalId` (the status bar's Resources › PTYs › Open); false when none does. */
export const revealTerminal = (terminalId: string): boolean => {
  const api = dockApi;
  if (api === null) return false;
  const panel = api.panels.find((p) => {
    const params = panelParams(p);
    return (params?.kind === "terminal" || params?.kind === "account-terminal") && params.terminalId === terminalId;
  });
  if (panel === undefined) return false;
  panel.api.setActive();
  return true;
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
 * The checkout a panel's work happens in: the thread id of a card thread's own worktree, `null`
 * for the project's root (drafts, boards, and every thread without a worktree; a terminal opened
 * for a thread resolves the same way on the server).
 */
const workdirOfParams = (
  p: Exclude<DockPanelParams, ProjectlessParams>,
): string | null | undefined => {
  if (p.kind !== "thread" && !(p.kind === "terminal" && p.threadId !== undefined)) return null;
  const threadId = p.kind === "thread" ? p.threadId : (p.threadId as string);
  const meta = getThreadMeta(threadId);
  // An unknown thread fails closed: `undefined` matches no workdir, so no terminal is reused.
  if (meta === undefined) return undefined;
  return meta.worktree === undefined ? null : threadId;
};

/**
 * ⌘J. On a chat or board: that checkout's live terminal, activated and focused, or a new one below. On a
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
  if (isProjectless(p) || p.projectId === null || isGeneralProjectId(p.projectId)) {
    // Project-less panels and project-free chats fall back to the first real project's terminal.
    if (fallbackProjectId !== undefined && !isGeneralProjectId(fallbackProjectId))
      openTerminal({ projectId: fallbackProjectId, split: "within" });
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
  // Reuse only the terminal that works in the same checkout as this panel: a worktree chat's
  // (projectId, threadId) terminal, or a root-checkout terminal for every other panel. A root or
  // sibling terminal is never focused from a worktree chat.
  const workdir = workdirOfParams(p);
  const existing = api.panels.find((panel) => {
    const q = panelParams(panel);
    // An exited shell is not that project's terminal any more: ⌘J opens a fresh one.
    return (
      q?.kind === "terminal" &&
      q.projectId === p.projectId &&
      workdir !== undefined &&
      workdirOfParams(q) === workdir &&
      !isTerminalExited(panel.id)
    );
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

/** How long ▶ waits for a fresh terminal's PTY and first prompt before typing anyway / giving up. */
const RUN_PTY_TIMEOUT_MS = 10_000;
const RUN_PROMPT_TIMEOUT_MS = 4_000;
/** Output quiet this long after the first byte: the shell's prompt (and its startup) is drawn. */
const RUN_PROMPT_QUIET_MS = 150;
const RUN_POLL_MS = 50;

export type RunInTerminalResult = "sent" | "no-dock" | "unknown-thread" | "failed";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The panel's PTY id once its open has landed; `null` if the panel went away or never got one. */
const waitForTerminalId = async (panelId: string): Promise<string | null> => {
  const deadline = Date.now() + RUN_PTY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const panel = dockApi?.getPanel(panelId);
    if (panel === undefined) return null;
    const p = panelParams(panel);
    if (p?.kind === "terminal" && p.terminalId !== undefined) return p.terminalId;
    await sleep(RUN_POLL_MS);
  }
  return null;
};

/**
 * Waits until a fresh shell has printed its prompt and gone quiet: input typed before the shell
 * reads its line editor can be dropped by some setups (zsh instant prompts flush typeahead).
 * Gives up waiting after `RUN_PROMPT_TIMEOUT_MS`; the input is then typed anyway.
 */
const waitForPrompt = async (terminalId: string): Promise<void> => {
  const deadline = Date.now() + RUN_PROMPT_TIMEOUT_MS;
  let last = receivedOutputUnits(terminalId);
  let quietSince = last > 0 ? Date.now() : Number.POSITIVE_INFINITY;
  while (Date.now() < deadline && !isTerminalGone(terminalId)) {
    await sleep(RUN_POLL_MS);
    const now = receivedOutputUnits(terminalId);
    if (now !== last) {
      last = now;
      quietSince = Date.now();
    } else if (now > 0 && Date.now() - quietSince >= RUN_PROMPT_QUIET_MS) {
      return;
    }
  }
};

/**
 * ▶ on a shell fence of `threadId`'s chat: types `input` into the terminal of that chat's checkout
 * (the one ⌘J would focus: same project, same worktree, shell still running), or into a new one
 * opened below the chat. The terminal is shown and focused, so the person sees it run.
 */
export const runInTerminal = async (threadId: string, input: string): Promise<RunInTerminalResult> => {
  const api = dockApi;
  if (api === null) return "no-dock";
  const meta = getThreadMeta(threadId);
  if (meta === undefined) return "unknown-thread";
  const own: DockPanelParams = { kind: "thread", projectId: meta.projectId, threadId };
  const workdir = workdirOfParams(own);
  const existing = api.panels.find((panel) => {
    const q = panelParams(panel);
    return (
      q?.kind === "terminal" &&
      q.projectId === meta.projectId &&
      workdir !== undefined &&
      workdirOfParams(q) === workdir &&
      !isTerminalExited(panel.id)
    );
  });
  let panelId: string;
  let fresh: boolean;
  if (existing !== undefined) {
    existing.api.setActive();
    panelId = existing.id;
    // A terminal whose open has not landed yet is as fresh as a new one: its shell may not be up.
    const q = panelParams(existing);
    fresh = q?.kind === "terminal" && q.terminalId === undefined;
  } else {
    const chatPanel = api.panels.find((panel) => {
      const q = panelParams(panel);
      return q?.kind === "thread" && q.threadId === threadId;
    });
    panelId = addDockPanel(
      api,
      TERMINAL_COMPONENT,
      TERMINAL_COMPONENT,
      { kind: "terminal", projectId: meta.projectId, threadId },
      "below",
      undefined,
      undefined,
      chatPanel?.group.id,
    );
    fresh = true;
  }
  const terminalId = await waitForTerminalId(panelId);
  if (terminalId === null || isTerminalGone(terminalId)) return "failed";
  if (fresh) await waitForPrompt(terminalId);
  if (!writeTerminal(terminalId, input)) return "failed";
  focusTerminalPanel(panelId);
  return "sent";
};

/** A no-op on an empty dock. */
export const closeActivePanel = (): void => {
  dockApi?.activePanel?.api.close();
};

export const activeProjectId = (): string | null => projectIdOf(panelParams(dockApi?.activePanel));

/** The active panel's kind, `null` on an empty dock (the Spotlight hides what cannot run). */
export const activePanelKind = (): DockPanelParams["kind"] | null =>
  panelParams(dockApi?.activePanel)?.kind ?? null;

/** Whether the dock holds any panel (⌘W has something to close). */
export const hasDockPanels = (): boolean => (dockApi?.panels.length ?? 0) > 0;

/**
 * Voice "next tab" / "previous tab": activates the tab beside the active one in its group,
 * wrapping. `false` when there is no other tab to go to.
 */
export const activateSiblingTab = (step: 1 | -1): boolean => {
  const active = dockApi?.activePanel;
  const tabs = active?.group.panels ?? [];
  if (active === undefined || tabs.length < 2) return false;
  const at = tabs.indexOf(active);
  const next = tabs[(at + step + tabs.length) % tabs.length];
  if (next === undefined || next === active) return false;
  next.api.setActive();
  return true;
};

/** The active panel's id when it is a chat (a thread or a draft), else `null`. */
export const activeChatPanelId = (): string | null => {
  const active = dockApi?.activePanel;
  const kind = panelParams(active)?.kind;
  return active !== undefined && (kind === "thread" || kind === "draft") ? active.id : null;
};

/** Shows the thread's changes beside it, in its own panel ("Review changes" under a turn). */
export const openThreadReview = (threadId: string): void => {
  const panel = dockApi === null ? undefined : findThreadPanel(dockApi, threadId);
  const p = panelParams(panel);
  if (panel === undefined || p?.kind !== "thread" || p.reviewOpen === true) return;
  panel.api.updateParameters({ ...p, reviewOpen: true });
};

/** Opens or closes the active thread's review pane, as its header toggle does; else a no-op. */
export const toggleActiveReview = (): void => {
  const active = dockApi?.activePanel;
  const p = panelParams(active);
  if (active === undefined || p?.kind !== "thread" || isGeneralProjectId(p.projectId)) return;
  active.api.updateParameters({ ...p, reviewOpen: p.reviewOpen !== true });
};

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

/** The sidebar's Scheduled / From terminal: activates the singleton panel, or adds it (as Usage). */
const openSingleton = (kind: "scheduled" | "from-terminal" | "docs" | "prs" | "skills" | "plugins" | "artifacts"): void => {
  const api = dockApi;
  if (api === null) return;
  const existing = api.getPanel(kind);
  if (existing !== undefined) {
    existing.api.setActive();
    return;
  }
  addDockPanel(api, kind, kind, { kind }, undefined, kind);
};
export const openScheduled = (): void => openSingleton(SCHEDULED_COMPONENT);
export const openFromTerminal = (): void => openSingleton(FROM_TERMINAL_COMPONENT);
/** The sidebar's Docs: activates the singleton Docs panel, or adds it. */
export const openDocs = (): void => openSingleton(DOCS_COMPONENT);
/** The sidebar's Artifacts: every project's artifacts in one singleton panel. */
export const openArtifacts = (): void => openSingleton(ARTIFACTS_COMPONENT);
/** The sidebar's Pull requests (UI v2): every project's pull requests in one singleton panel. */
export const openPullRequests = (): void => openSingleton(PULL_REQUESTS_COMPONENT);
/**
 * The sidebar's "Skills and plugins": one page with two sides, a singleton panel each. Opens Skills,
 * or the side already open.
 */
export const openSkills = (): void =>
  openSingleton(dockApi?.getPanel(SKILLS_COMPONENT) === undefined && dockApi?.getPanel(PLUGINS_COMPONENT) !== undefined ? PLUGINS_COMPONENT : SKILLS_COMPONENT);
/** The page's own switch: the other side takes this one's tab. */
export const switchSkillsPage = (to: "skills" | "plugins"): void => {
  const from = dockApi?.getPanel(to === "skills" ? PLUGINS_COMPONENT : SKILLS_COMPONENT);
  from?.api.setActive();
  openSingleton(to);
  from?.api.close();
};

/**
 * ⌘, and the sidebar's gear: opens the Settings modal (on General, or on its shown tab when it is
 * already open). Settings is no longer a dock panel; a layout saved with one drops it on restore.
 * Takes no argument on purpose: it is passed straight to `onClick`.
 */
export const openSettings = (): void => openSettingsTab();

/**
 * A new terminal tab running the agent's `auth login|logout` for `accountId`, beside the active
 * panel (a new one each time: a finished login is a dead shell, never reused).
 */
export const openAccountTerminal = (accountId: string, action: AccountTerminalAction): void => {
  const api = dockApi;
  if (api === null) return;
  // Opened from the Settings modal: the login runs in the dock, so the modal steps out of its way.
  closeSettings();
  const id = `${PANEL_ID_PREFIX}${crypto.randomUUID()}`;
  requestAccountOpen(id, accountId, action);
  addDockPanel(
    api,
    ACCOUNT_TERMINAL_COMPONENT,
    ACCOUNT_TERMINAL_COMPONENT,
    { kind: "account-terminal", accountId },
    "within",
    id,
    ACCOUNT_TERMINAL_TITLE[action],
  );
};

/** ⌘B and the sidebar's Board: activates the project's board panel, or adds it. */
export const openBoard = (projectId: string): void => {
  const api = dockApi;
  if (api === null) return;
  const existing = api.getPanel(boardPanelId(projectId));
  if (existing !== undefined) {
    existing.api.setActive();
    return;
  }
  // Within the active group (the first group of an empty dock).
  addDockPanel(
    api,
    BOARD_COMPONENT,
    BOARD_COMPONENT,
    { kind: "board", projectId },
    "within",
    boardPanelId(projectId),
  );
};

/** The sidebar's git line and the project menu's Source Control (UI 2): activates the project's Source Control panel, or adds it. */
export const openScm = (projectId: string): void => {
  const api = dockApi;
  if (api === null) return;
  const existing = api.getPanel(scmPanelId(projectId));
  if (existing !== undefined) {
    existing.api.setActive();
    return;
  }
  addDockPanel(api, SCM_COMPONENT, SCM_COMPONENT, { kind: "scm", projectId }, "within", scmPanelId(projectId), "Source Control");
};

/** ⌘B: the active panel's project (chat, terminal or board), else `fallbackProjectId`, else nothing. */
export const boardShortcut = (fallbackProjectId?: string): void => {
  const projectId = activeProjectId() ?? (isGeneralProjectId(fallbackProjectId) ? undefined : fallbackProjectId);
  if (projectId !== undefined) openBoard(projectId);
};

/**
 * A card's chat opens beside its board: activated when its panel exists, else a tab of the one
 * group to the right of the board's group (made the first time), so starting four cards never
 * makes four panes.
 */
export const openThreadBesideBoard = (threadId: string, projectId: string, opts?: { readonly review?: boolean }): void => {
  const api = dockApi;
  if (api === null) return;
  const review = opts?.review === true;
  const existing = findThreadPanel(api, threadId);
  if (existing !== undefined) {
    const p = panelParams(existing);
    if (review && p?.kind === "thread" && p.reviewOpen !== true) existing.api.updateParameters({ ...p, reviewOpen: true });
    existing.api.setActive();
    return;
  }
  const params: DockPanelParams = { kind: "thread", projectId, threadId, ...(review ? { reviewOpen: true } : {}) };
  const boardGroup = api.getPanel(boardPanelId(projectId))?.group;
  if (boardGroup === undefined) {
    addChatPanel(api, params);
    return;
  }
  let known = cardChatGroups.get(projectId);
  if (known === undefined || api.getGroup(known) === undefined) {
    // After a restore: reuse the group a card chat of this project already sits in.
    known = api.panels.find((panel) => {
      const q = panelParams(panel);
      return (
        q?.kind === "thread" &&
        q.projectId === projectId &&
        // A card chat's group only, never a worktree chat's (phase 10 T12, no card).
        (getThreadMeta(q.threadId)?.worktree?.cardId ?? null) !== null &&
        panel.group.id !== boardGroup.id
      );
    })?.group.id;
  }
  const group = known === undefined ? undefined : api.getGroup(known);
  const base = {
    id: `${PANEL_ID_PREFIX}${crypto.randomUUID()}`,
    component: PANEL_COMPONENT,
    tabComponent: TAB_COMPONENT,
    params,
    minimumWidth: PANEL_MIN_WIDTH_PX,
  };
  const panel =
    group !== undefined && group.id !== boardGroup.id
      ? api.addPanel<DockPanelParams>({
          ...base,
          position: { referenceGroup: group.id, direction: "within" },
        })
      : api.addPanel<DockPanelParams>({
          ...base,
          position: { referenceGroup: boardGroup.id, direction: "right" },
        });
  cardChatGroups.set(projectId, panel.group.id);
  panel.api.setActive();
  refresh();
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

/** The chat the side column follows: the active chat panel, else the last active chat, else `null`. */
export const useActiveChat = (): ActiveChat | null =>
  useSyncExternalStore(subscribe, () => activeChat);

const chatsByKey = new Map<string, ActiveChat>();

/**
 * The chat a side-panel tab belongs to, by its key, open in the dock or not; null while it is not
 * known (a restored tab before the workspace is read). The same object while nothing changed.
 */
export const chatOfKey = (key: string): ActiveChat | null => {
  if (activeChat?.key === key) return activeChat;
  const projectId = getThreadMeta(key)?.projectId;
  const found = key.startsWith(DRAFT_KEY_PREFIX)
    ? chatOf(dockApi?.getPanel(key.slice(DRAFT_KEY_PREFIX.length)))
    : projectId === undefined
      ? (recentChats.find((c) => c.key === key) ?? null)
      : { key, projectId, threadId: key, worktreePending: false };
  if (found === null) {
    chatsByKey.delete(key);
    return null;
  }
  const known = chatsByKey.get(key) ?? null;
  if (known !== null && sameChat(known, found)) return known;
  chatsByKey.set(key, found);
  return found;
};

const subscribeChats = (cb: () => void): (() => void) => {
  const offDock = subscribe(cb);
  const offWorkspace = onWorkspace(cb);
  return () => {
    offDock();
    offWorkspace();
  };
};

export const useChatOfKey = (key: string | null): ActiveChat | null =>
  useSyncExternalStore(subscribeChats, () => (key === null ? null : chatOfKey(key)));

export const useDockState = (): DockState => useSyncExternalStore(subscribe, () => snapshot);

/** Runs `listener` when the dock changes (outside React: read `getActiveChat` there). */
export const onDockChange = subscribe;

/** The non-hook read of `useActiveChat` (the shortcut layer). */
export const getActiveChat = (): ActiveChat | null => activeChat;
