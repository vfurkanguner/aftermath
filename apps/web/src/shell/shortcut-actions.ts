import { isGeneralProject } from "@aftermath/contracts";
import { type DockShortcutId, threadRowOf } from "@/dock/shortcuts";
import {
  activateSiblingTab,
  activeChatPanelId,
  activeProjectId,
  focusActiveComposer,
  focusComposerIn,
  getActiveChat,
  openScm,
  openThread,
} from "@/dock/dock-store";
import { renameActiveTab } from "@/dock/tab-menu";
import { latestMoves } from "@/chat/use-moves";
import { getAnsweredThere, getThreadMeta, getWorkspace, setPinned } from "@/data/store";
import { IS_MAC, MOD_KEY, modWith } from "@/lib/os";
import { modalDialogOpen } from "@/lib/modal-open";
import { newBrowserTab } from "@/side/browser/browser-store";
import { ensureEditorTab, setQuickOpen } from "@/side/editor/editor-store";
import { SIDE_PANEL_ID, SIDEBAR_ID } from "@/side/ids";
import { focusInSideColumn } from "@/side/side-keys";
import { SIDE_KINDS, type SideKind } from "@/side/side-kinds";
import { getSideLayout, toggleRight, toggleRightMaximised } from "@/side/side-layout-store";
import { activateTab, openTabOfKind, panelTabs, showPanelTab, tabOfKind } from "@/side/side-tabs-store";
import { needsYouItems, withThere } from "./needs-you-items";
import { openKeyboardShortcuts } from "./keyboard-shortcuts-open";

/*
 * What the keys beyond the dock's own do. Each acts on what the owner can see: the rows the sidebar
 * shows, the chips of the composer in use. A key with nothing to act on does nothing.
 */

const FOCUS_FRAMES = 20;
/** Runs `attempt` now and on the next frames until it reports true. */
const soon = (attempt: () => boolean): void => {
  let tries = 0;
  const step = (): void => {
    if (attempt()) return;
    tries += 1;
    if (tries < FOCUS_FRAMES) requestAnimationFrame(step);
  };
  step();
};

const sidebar = (): HTMLElement | null => document.getElementById(SIDEBAR_ID);
const sidePanel = (): HTMLElement | null => document.getElementById(SIDE_PANEL_ID);

/** The sidebar's threads from top to bottom, folded ones left out. */
export const threadRows = (): HTMLElement[] =>
  Array.from(sidebar()?.querySelectorAll<HTMLElement>('[data-testid="thread-row"]') ?? []).filter((row) => row.closest("[hidden]") === null);

const openRow = (row: HTMLElement | undefined): void => {
  if (row === undefined) return;
  row.click();
  row.scrollIntoView({ block: "nearest" });
  focusActiveComposer();
};

const stepThread = (step: 1 | -1): void => {
  const rows = threadRows();
  const at = rows.findIndex((r) => r.getAttribute("aria-current") === "true");
  // From a page that is no thread, down starts at the first and up at the last.
  openRow(rows[at === -1 ? (step === 1 ? 0 : rows.length - 1) : (at + step + rows.length) % rows.length]);
};

/** The next thread that waits for the owner, after the one in front; with none, the bell says so. */
const openNeedsYou = (): void => {
  const waiting = needsYouItems(withThere(getWorkspace()?.projects ?? [], latestMoves(), getAnsweredThere()), Date.now());
  const here = waiting.findIndex((w) => w.threadId === getActiveChat()?.threadId);
  const next = waiting[(here + 1) % waiting.length];
  if (next === undefined) {
    document.querySelector<HTMLElement>('[data-testid="sidebar-needs-you"], [data-testid="top-bar-needs-you"]')?.click();
    return;
  }
  openThread(next.threadId, next.projectId);
  focusActiveComposer();
};

const togglePin = (): void => {
  const thread = getThreadMeta(getActiveChat()?.threadId ?? "");
  if (thread !== undefined) void setPinned(thread.id, thread.pinnedAt === undefined);
};

/** The chat panel in use: its composer's chips are what the composer keys press. */
const activePanel = (): HTMLElement | null => {
  const id = activeChatPanelId();
  return id === null ? null : document.querySelector<HTMLElement>(`[data-testid="chat-panel"][data-panel-id="${CSS.escape(id)}"]`);
};
const press = (testId: string): boolean => {
  const chip = activePanel()?.querySelector<HTMLElement>(`button[data-testid="${testId}"]`) ?? null;
  if (chip === null || chip.closest("[inert]") !== null) return false;
  chip.click();
  return true;
};

const EFFORT = '[data-testid="effort-slider"]';
const focusEffort = (): boolean => {
  document.querySelector<HTMLElement>(EFFORT)?.focus();
  return document.activeElement?.matches(EFFORT) === true;
};
/** The effort is in the model's menu, or in a menu of its own while the model cannot change. */
const chooseEffort = (): void => {
  if (document.querySelector(EFFORT) === null && !press("effort-picker") && !press("agent-picker")) return;
  soon(focusEffort);
};

/** ⌘L: the address in a browser tab, as in every browser, else the composer. */
const focusComposerOrAddress = (): void => {
  const address = focusInSideColumn() ? (sidePanel()?.querySelector<HTMLInputElement>('[data-testid="browser-address"]') ?? null) : null;
  if (address !== null) address.focus();
  else focusActiveComposer();
};

const showSidePanel = (): void => {
  if (!getSideLayout().rightOpen) toggleRight();
};

/** Before the side panel shows another tab: the one that goes would take the focus with it. */
const holdSideFocus = (): void => {
  if (focusInSideColumn()) sidePanel()?.focus();
};

/** Opens the chat's tab of `id` in the side panel, or goes back to it; its id, or null when it cannot open. */
const openSideTool = (id: SideKind["id"]): string | null => {
  const chat = getActiveChat();
  if (chat === null || SIDE_KINDS.find((k) => k.id === id)?.enabled(chat) !== true) return null;
  holdSideFocus();
  const known = tabOfKind(chat.key, id);
  if (known !== null) activateTab(chat.key, known);
  const tabId = known ?? (id === "browser" ? newBrowserTab(chat.key) : openTabOfKind(chat.key, id));
  if (tabId === null) return null;
  showSidePanel();
  // The keyboard follows, unless the tab took it for a field of its own.
  soon(() => {
    if (!focusInSideColumn()) sidePanel()?.focus();
    return focusInSideColumn();
  });
  return tabId;
};

const goToFile = (): void => {
  const chat = getActiveChat();
  const tabId = openSideTool("editor");
  if (chat === null || tabId === null) return;
  ensureEditorTab(tabId, chat.projectId, chat.threadId);
  setQuickOpen(tabId, true);
};

const openGit = (): void => {
  const real = getWorkspace()?.projects.filter((e) => !isGeneralProject(e.project)) ?? [];
  const active = activeProjectId();
  const projectId = real.some((e) => e.project.id === active) ? active : real[0]?.project.id;
  if (projectId != null) openScm(projectId);
};

/** The next tab of the side panel while the keyboard is in it, else of the group in use. */
const stepTab = (step: 1 | -1): void => {
  if (focusInSideColumn() || getSideLayout().rightMaximised) {
    const { tabs, activeId } = panelTabs();
    const at = tabs.findIndex((t) => t.id === activeId);
    const next = tabs[(at + step + tabs.length) % tabs.length];
    if (next === undefined) return;
    holdSideFocus();
    showPanelTab(next.id);
    return;
  }
  if (activateSiblingTab(step)) focusActiveComposer();
};

const FOCUSABLE = 'button:not([disabled]):not([tabindex="-1"]), [href], input:not([disabled]), textarea:not([disabled]), [tabindex="0"]';
const dock = (): HTMLElement | null => document.querySelector<HTMLElement>('[data-testid="main-dock"]');

/** Sidebar, main area, side panel: the ones that show, each with how it takes the focus. */
const areas = (): ReadonlyArray<{ readonly root: HTMLElement | null; readonly focus: () => void }> => {
  const { leftOpen, rightOpen, rightMaximised } = getSideLayout();
  return [
    ...(leftOpen
      ? [
          {
            root: sidebar(),
            focus: () => {
              const row = threadRows().find((r) => r.getAttribute("aria-current") === "true") ?? threadRows()[0];
              (row ?? sidebar()?.querySelector<HTMLElement>(FOCUSABLE))?.focus();
            },
          },
        ]
      : []),
    ...(rightMaximised
      ? []
      : [
          {
            root: dock(),
            focus: () => {
              const panel = activePanel();
              if (panel !== null && focusComposerIn(panel, { reveal: false })) return;
              dock()?.querySelector<HTMLElement>(".dv-active-group .dv-content-container")?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
            },
          },
        ]),
    ...(rightOpen ? [{ root: sidePanel(), focus: () => sidePanel()?.focus() }] : []),
  ];
};

const stepArea = (step: 1 | -1): void => {
  const all = areas();
  const at = all.findIndex((a) => a.root?.contains(document.activeElement) === true);
  all[at === -1 ? (step === 1 ? 0 : all.length - 1) : (at + step + all.length) % all.length]?.focus();
};

const maximiseSidePanel = (): void => {
  showSidePanel();
  toggleRightMaximised();
};

/** The side panel's "Open" page shows ⌘1…⌘8 on its own cards: they keep those keys while it does. */
const launcherShows = (): boolean => {
  const page = sidePanel()?.querySelector('[data-testid="side-launcher-search"]') ?? null;
  return page !== null && page.closest("[inert], [hidden]") === null && getSideLayout().rightOpen;
};

const ACTIONS: Partial<Record<DockShortcutId, () => void>> = {
  shortcuts: () => openKeyboardShortcuts(),
  "maximise-side-panel": maximiseSidePanel,
  "next-area": () => stepArea(1),
  "previous-area": () => stepArea(-1),
  "next-thread": () => stepThread(1),
  "previous-thread": () => stepThread(-1),
  "needs-you": openNeedsYou,
  "rename-thread": () => void renameActiveTab(),
  "pin-thread": togglePin,
  "focus-composer": focusComposerOrAddress,
  "choose-model": () => void press("agent-picker"),
  "choose-effort": chooseEffort,
  "choose-access": () => void press("permission-toggle"),
  "choose-project": () => void press("composer-project"),
  "toggle-worktree": () => void press("composer-worktree-toggle"),
  "next-tab": () => stepTab(1),
  "previous-tab": () => stepTab(-1),
  git: openGit,
  changes: () => void openSideTool("changes"),
  browser: () => void openSideTool("browser"),
  "go-to-file": goToFile,
};

/** Runs `id`: true when it did, false when the page keeps the key, null when it is the dock's own. */
export const runAppShortcut = (id: DockShortcutId): boolean | null => {
  const row = threadRowOf(id);
  const action = ACTIONS[id];
  if (row === null && action === undefined) return null;
  if (row !== null && launcherShows()) return false;
  // Behind a dialog these would move what the owner cannot see.
  if (modalDialogOpen()) return true;
  if (row !== null) openRow(threadRows()[row]);
  action?.();
  return true;
};

const HELD_MS = 500;
const HINT = "data-row-key";
/**
 * ⌘ held on its own for a moment: the sidebar's first nine rows show their number. Returns the stop.
 */
export const installRowHints = (): (() => void) => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clear = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    for (const row of document.querySelectorAll(`[${HINT}]`)) row.removeAttribute(HINT);
  };
  const show = (): void => {
    if (launcherShows() || modalDialogOpen()) return;
    threadRows()
      .slice(0, 9)
      .forEach((row, i) => row.setAttribute(HINT, modWith(String(i + 1))));
  };
  const onDown = (e: KeyboardEvent): void => {
    const alone = e.key === MOD_KEY && !e.shiftKey && !e.altKey && !(IS_MAC ? e.ctrlKey : e.metaKey);
    if (alone && e.repeat) return;
    clear();
    if (alone) timer = setTimeout(show, HELD_MS);
  };
  window.addEventListener("keydown", onDown, { capture: true });
  window.addEventListener("keyup", clear, { capture: true });
  window.addEventListener("pointerdown", clear, { capture: true });
  window.addEventListener("blur", clear);
  return () => {
    clear();
    window.removeEventListener("keydown", onDown, { capture: true });
    window.removeEventListener("keyup", clear, { capture: true });
    window.removeEventListener("pointerdown", clear, { capture: true });
    window.removeEventListener("blur", clear);
  };
};
