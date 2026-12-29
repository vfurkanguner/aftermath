import { SEARCH_GROUP_LIMIT } from "@aftermath/contracts";
import type { DockPanelParams } from "@aftermath/contracts";
import {
  boardShortcut,
  closeActivePanel,
  openDraft,
  openFromTerminal,
  openSettings,
  openUsage,
  terminalShortcut,
  toggleActiveReview,
} from "@/dock/dock-store";
import { addLocalProject, newProjectFromFolders } from "@/shell/add-local-project";
import { runAppShortcut } from "@/shell/shortcut-actions";
import type { ShortcutId } from "@/dock/shortcuts";
import { toggleLeft, toggleRightWithFocus } from "@/side/side-layout-store";
import { peekProjectHead } from "@/data/project-head";
import { THEMES, getTheme, setTheme } from "@/settings/theme";
import { type IconName } from "@/components/ui/icon";

/*
 * The Spotlight's commands (phase 10, R12): client-side, filtered locally, never sent to the
 * server. Every dock shortcut's action plus the sidebar's actions and the review pane. A command
 * that cannot run in the current context is hidden (`enabled`), never shown disabled. Titles are
 * sentence case; `shortcut` drives the shown keys through `formatShortcut`, which reads the same
 * table `matchShortcut` does.
 *
 * "New chat in a worktree" (R12, restored by Task 12 under ruling P10-R8) opens a draft in the
 * active project with its "Worktree" toggle on; it is hidden when the top bar already knows that
 * project is not a git repository or its folder is missing. The Spotlight's own ⌘K is not a
 * command of itself.
 */

export interface CommandContext {
  /** The active panel's project, else `null` (an empty dock, Usage, Settings). */
  readonly activeProjectId: string | null;
  /** The first project, the fallback every new-chat key uses; `undefined` with no project. */
  readonly fallbackProjectId: string | undefined;
  /** The active panel's kind, `null` on an empty dock. */
  readonly activeKind: DockPanelParams["kind"] | null;
  /** The dock holds at least one panel. */
  readonly hasPanels: boolean;
  /** This window is the host owner's (From terminal's RPC is owner-only); absent reads as not. */
  readonly hostOwner?: boolean;
}

export interface SpotlightCommand {
  readonly id: string;
  readonly title: string;
  readonly shortcut: ShortcutId | null;
  /** The same icon the sidebar or menus show for this action. */
  readonly icon: IconName;
  readonly keywords: ReadonlyArray<string>;
  run(ctx: CommandContext): void;
  enabled?(ctx: CommandContext): boolean;
}

const projectOf = (ctx: CommandContext): string | undefined =>
  ctx.activeProjectId ?? ctx.fallbackProjectId;
const hasProject = (ctx: CommandContext): boolean => projectOf(ctx) !== undefined;

/** A new chat as the dock's new-chat keys open it: works even without any git project. */
const newChat = (ctx: CommandContext, split?: "right" | "below"): void => {
  const projectId = projectOf(ctx) ?? null;
  openDraft(projectId, { focusComposer: true, ...(split === undefined ? {} : { split }) });
};

/**
 * An active project the toggle can work in: its root head (as the top bar last read it) is
 * neither `no-git` nor `missing`. An unread head counts as usable: a `.git` file or a repo with
 * no commits is caught at send anyway, failing closed.
 */
const worktreeProject = (ctx: CommandContext): string | null => {
  if (ctx.activeProjectId === null) return null;
  const head = peekProjectHead(ctx.activeProjectId);
  return head?.state === "no-git" || head?.state === "missing" ? null : ctx.activeProjectId;
};

export const COMMANDS: ReadonlyArray<SpotlightCommand> = [
  {
    id: "new-chat",
    icon: "compose",
    title: "New thread",
    shortcut: "new-tab",
    keywords: ["new tab", "draft", "conversation"],
    run: (ctx) => newChat(ctx),
  },
  {
    id: "new-daily-chat",
    icon: "chat",
    title: "New daily thread",
    shortcut: null,
    keywords: ["general", "daily", "no project", "scratch", "chat"],
    run: () => openDraft(null, { focusComposer: true }),
  },
  {
    id: "new-chat-worktree",
    icon: "branch",
    title: "New thread in a worktree",
    shortcut: null,
    keywords: ["branch", "git", "isolated"],
    run: (ctx) => {
      const projectId = worktreeProject(ctx);
      if (projectId !== null) openDraft(projectId, { focusComposer: true, worktree: true });
    },
    enabled: (ctx) => worktreeProject(ctx) !== null,
  },
  {
    id: "split-right",
    icon: "splitRight",
    title: "Split right",
    shortcut: "split-right",
    keywords: ["new thread", "pane", "side"],
    run: (ctx) => newChat(ctx, "right"),
  },
  {
    id: "split-down",
    icon: "splitDown",
    title: "Split down",
    shortcut: "split-down",
    keywords: ["new thread", "pane", "below"],
    run: (ctx) => newChat(ctx, "below"),
  },
  {
    id: "new-terminal",
    icon: "terminal",
    title: "New terminal",
    shortcut: "terminal",
    keywords: ["shell", "console"],
    run: (ctx) => terminalShortcut(ctx.fallbackProjectId),
    enabled: hasProject,
  },
  {
    id: "open-board",
    icon: "board",
    title: "Open board",
    shortcut: "board",
    keywords: ["cards", "kanban"],
    run: (ctx) => boardShortcut(ctx.fallbackProjectId),
    enabled: hasProject,
  },
  {
    id: "open-usage",
    icon: "usage",
    title: "Open usage",
    shortcut: "usage",
    keywords: ["tokens", "cost", "limits"],
    run: () => openUsage(),
  },
  {
    // From terminal has no sidebar entry (owner 2026-12-15): ⌘K and the Home row open it.
    id: "open-from-terminal",
    icon: "fromTerminal",
    title: "From terminal",
    shortcut: null,
    keywords: ["claude code", "sessions", "outside", "import", "cli"],
    run: () => openFromTerminal(),
    enabled: (ctx) => ctx.hostOwner === true,
  },
  {
    id: "open-settings",
    icon: "settings",
    title: "Open settings",
    shortcut: "settings",
    keywords: ["preferences", "accounts"],
    run: () => openSettings(),
  },
  {
    id: "close-tab",
    icon: "close",
    title: "Close tab",
    shortcut: "close-tab",
    keywords: ["close panel"],
    run: () => closeActivePanel(),
    enabled: (ctx) => ctx.hasPanels,
  },
  {
    id: "toggle-review",
    icon: "diff",
    title: "Toggle review pane",
    shortcut: null,
    keywords: ["diff", "changes"],
    run: () => toggleActiveReview(),
    enabled: (ctx) => ctx.activeKind === "thread" && ctx.activeProjectId !== null,
  },
  {
    id: "toggle-sidebar",
    icon: "sidebar",
    title: "Toggle sidebar",
    shortcut: "toggle-sidebar",
    keywords: ["hide", "show", "left", "collapse"],
    run: () => toggleLeft(),
  },
  {
    id: "toggle-side-panel",
    icon: "sidePanel",
    title: "Toggle side panel",
    shortcut: "toggle-side-panel",
    keywords: ["hide", "show", "right", "column", "terminal"],
    run: () => toggleRightWithFocus(),
  },
  {
    id: "open-git",
    icon: "branch",
    title: "Open Git",
    shortcut: "git",
    keywords: ["source control", "commit", "push", "pull"],
    run: () => void runAppShortcut("git"),
    enabled: hasProject,
  },
  {
    id: "open-changes",
    icon: "diff",
    title: "Open changes",
    shortcut: "changes",
    keywords: ["diff", "files"],
    run: () => void runAppShortcut("changes"),
    enabled: (ctx) => ctx.activeKind === "thread" || ctx.activeKind === "draft",
  },
  {
    id: "go-to-file",
    icon: "file",
    title: "Go to file",
    shortcut: "go-to-file",
    keywords: ["open", "editor", "find"],
    run: () => void runAppShortcut("go-to-file"),
    enabled: (ctx) => ctx.activeKind === "thread" || ctx.activeKind === "draft",
  },
  {
    id: "open-browser",
    icon: "web",
    title: "Open browser",
    shortcut: "browser",
    keywords: ["web", "preview", "page"],
    run: () => void runAppShortcut("browser"),
    enabled: (ctx) => ctx.activeKind === "thread" || ctx.activeKind === "draft",
  },
  {
    id: "needs-you",
    icon: "notifications",
    title: "Next thread that needs you",
    shortcut: "needs-you",
    keywords: ["approval", "question", "waiting"],
    run: () => void runAppShortcut("needs-you"),
  },
  {
    id: "rename-thread",
    icon: "rename",
    title: "Rename thread",
    shortcut: "rename-thread",
    keywords: ["title", "name"],
    run: () => void runAppShortcut("rename-thread"),
    enabled: (ctx) => ctx.activeKind === "thread",
  },
  {
    id: "pin-thread",
    icon: "pin",
    title: "Pin or unpin thread",
    shortcut: "pin-thread",
    keywords: ["favorite", "top"],
    run: () => void runAppShortcut("pin-thread"),
    enabled: (ctx) => ctx.activeKind === "thread",
  },
  {
    id: "choose-model",
    icon: "model",
    title: "Choose a model",
    shortcut: "choose-model",
    keywords: ["agent", "claude", "codex", "effort"],
    run: () => void runAppShortcut("choose-model"),
    enabled: (ctx) => ctx.activeKind === "thread" || ctx.activeKind === "draft",
  },
  {
    id: "keyboard-shortcuts",
    icon: "keyboard",
    title: "Keyboard shortcuts",
    shortcut: "shortcuts",
    keywords: ["keys", "hotkeys", "help"],
    run: () => void runAppShortcut("shortcuts"),
  },
  {
    id: "add-project",
    icon: "folderAdd",
    title: "Add project",
    shortcut: null,
    keywords: ["folder", "open", "repository"],
    run: () => addLocalProject(),
  },
  {
    id: "new-project-folders",
    icon: "repos",
    title: "New project from several folders",
    shortcut: null,
    keywords: ["repos", "repositories", "multiple"],
    run: () => newProjectFromFolders(),
  },
  // One per theme, last, so the empty query's first rows stay the dock's actions.
  ...THEMES.map(
    (t): SpotlightCommand => ({
      id: `theme-${t.id}`,
      icon: "theme",
      title: `Theme: ${t.label}`,
      shortcut: null,
      keywords: ["theme", "appearance", "colors", "tema"],
      run: () => setTheme(t.id),
      // The theme in use is not offered: every shown theme command changes something.
      enabled: () => getTheme() !== t.id,
    }),
  ),
];

const WHITESPACE = /\s+/g;
/** Score bands: a title that starts with the query, contains it, or holds it as a subsequence. */
const SCORE_PREFIX = 3;
const SCORE_CONTAINS = 2;
const SCORE_SUBSEQUENCE = 1;
const NO_MATCH = 0;

/** Whether every character of `needle` appears in `haystack` in order (both lower case). */
const isSubsequence = (needle: string, haystack: string): boolean => {
  let at = 0;
  for (const ch of haystack) {
    if (ch === needle[at]) at += 1;
    if (at === needle.length) return true;
  }
  return needle.length === 0;
};

/**
 * The local matcher (also used by the bookmarks group): a case-insensitive subsequence of the
 * query's non-space characters over `text`; 0 when it does not match, higher for better matches.
 */
export const matchScore = (query: string, text: string): number => {
  const needle = query.toLowerCase().replace(WHITESPACE, "");
  if (needle === "") return SCORE_PREFIX;
  const hay = text.toLowerCase();
  const compact = hay.replace(WHITESPACE, "");
  if (compact.startsWith(needle)) return SCORE_PREFIX;
  if (compact.includes(needle)) return SCORE_CONTAINS;
  return isSubsequence(needle, compact) ? SCORE_SUBSEQUENCE : NO_MATCH;
};

/** The enabled commands matching `query` over title and keywords, best first, at most `limit`. */
export const matchCommands = (
  query: string,
  ctx: CommandContext,
  limit: number = SEARCH_GROUP_LIMIT,
): SpotlightCommand[] => {
  const enabled = COMMANDS.filter((c) => c.enabled?.(ctx) ?? true);
  if (query.trim() === "") return enabled;
  return enabled
    .map((command, order) => {
      const title = matchScore(query, command.title);
      const keywords = Math.max(NO_MATCH, ...command.keywords.map((k) => matchScore(query, k)));
      // A title match outranks a keyword-only match of the same band.
      return { command, order, score: Math.max(title * 2, keywords * 2 - 1) };
    })
    .filter((m) => m.score > NO_MATCH)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, limit)
    .map((m) => m.command);
};
