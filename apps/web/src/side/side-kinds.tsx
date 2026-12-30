import { type ComponentType, lazy, type ReactNode, Suspense } from "react";
import { isGeneralProjectId } from "@/data/store";
import type { ActiveChat } from "@/dock/dock-store";
import { atCapNote, browserTabCap, canOpenBrowserTab } from "./browser/browser-store";
import { ChangesBadge } from "./changes/changes-badge";
import type { SideTab } from "./side-tabs-store";
import { ThereGate } from "./there-gate";
import { TASKS_KIND_TITLE, TasksTab } from "./tasks/tasks-tab";
import { type IconName } from "@/components/ui/icon";

/*
 * What a column tab can be. `new` is the launcher page every tab starts as; the rest are the
 * registry the launcher lists: a future kind (Side chat, Changes, ...) is one more entry here.
 */

export type SideKindId = "new" | "terminal" | "device" | "tasks" | "history" | "browser" | "editor" | "changes" | "notes" | "metrics" | "artifacts" | "thread";

export const NEW_TAB_TITLE = "New tab";

/** Terminal (xterm), Device, and Browser load with their first tab, not with the app. */
const SideTerminal = lazy(() => import("./side-terminal").then((m) => ({ default: m.SideTerminal })));
const DEVICE_KIND_TITLE = "Device";
const DeviceTab = lazy(() => import("./device/device-tab").then((m) => ({ default: m.DeviceTab })));
const BROWSER_KIND_TITLE = "Browser";
const BrowserTab = lazy(() => import("./browser/browser-tab").then((m) => ({ default: m.BrowserTab })));

/** The Editor (CodeMirror) loads with its first tab, not with the app. */
const EDITOR_KIND_TITLE = "Editor";
const EditorTab = lazy(() => import("./editor/editor-tab").then((m) => ({ default: m.EditorTab })));
/** Changes (the diff renderer) loads with its first tab, not with the app. */
const CHANGES_KIND_TITLE = "Changes";
const ChangesTab = lazy(() => import("./changes/changes-tab").then((m) => ({ default: m.ChangesTab })));
/** Notes (the markdown editor and preview) load with their first tab, not with the app. */
const NOTES_KIND_TITLE = "Notes";
const NotesTab = lazy(() => import("./notes/notes-tab").then((m) => ({ default: m.NotesTab })));
/** Metrics 2: the board's numbers and daily reports load with their first tab. */
const METRICS_KIND_TITLE = "Metrics";
/** Agent Session History (card 2026-12-14): loads with its first tab. */
const HISTORY_KIND_TITLE = "Agent Session History";
const HistoryTab = lazy(() => import("./history/history-tab").then((m) => ({ default: m.HistoryTab })));
const MetricsTab = lazy(() => import("./metrics/metrics-tab").then((m) => ({ default: m.MetricsTab })));
/** Artifacts (what agents made to look at) load with their first tab. */
const ARTIFACTS_KIND_TITLE = "Artifacts";
const ArtifactsTab = lazy(() => import("./artifacts/artifacts-tab").then((m) => ({ default: m.ArtifactsTab })));
const SideThread = lazy(() => import("./thread/side-thread").then((m) => ({ default: m.SideThread })));
export const WORKTREE_PENDING_NOTE = "Available after the first message";
/** A daily thread has a folder of its own, but no repository and no board. */
export const NO_PROJECT_NOTE = "Available in a project's thread";

export interface SideKind {
  readonly id: Exclude<SideKindId, "new" | "thread">;
  readonly title: string;
  readonly icon: IconName;
  enabled(chat: ActiveChat): boolean;
  /** Why the card is disabled (a function: it depends on the chat). */
  readonly disabledNote?: string | ((chat: ActiveChat) => string);
  /** Of a repository or a board: a daily thread shows the note in its place, whoever opened the tab. */
  readonly needsProject?: true;
  render(props: { chat: ActiveChat; tab: SideTab }): ReactNode;
  /** A count beside the tab's title in the strip (Changes: the changed files). */
  readonly Badge?: ComponentType<{ chatKey: string }>;
}

export const SIDE_KINDS: readonly SideKind[] = [
  {
    id: "terminal",
    title: "Terminal",
    icon: "terminal",
    // A worktree draft has no checkout yet: a shell now would run in the wrong one.
    enabled: (chat) => !chat.worktreePending,
    disabledNote: WORKTREE_PENDING_NOTE,
    render: ({ chat, tab }) => (
      <Suspense fallback={null}>
        <ThereGate threadId={chat.threadId}>
          <SideTerminal chat={chat} tab={tab} />
        </ThereGate>
      </Suspense>
    ),
  },
  {
    id: "device",
    title: DEVICE_KIND_TITLE,
    icon: "phone",
    // A simulator or emulator needs no checkout: any chat, a worktree draft too.
    enabled: () => true,
    render: ({ chat, tab }) => (
      <Suspense fallback={null}>
        <DeviceTab chat={chat} tab={tab} />
      </Suspense>
    ),
  },
  {
    id: "tasks",
    title: TASKS_KIND_TITLE,
    icon: "tasks",
    // Read-only, from the thread's own stream: any chat (a draft shows the empty state).
    enabled: () => true,
    render: ({ chat }) => <TasksTab chat={chat} />,
  },
  {
    id: "history",
    title: HISTORY_KIND_TITLE,
    icon: "history",
    // Every past session, found by what was said in it: any chat, a draft too.
    enabled: () => true,
    render: ({ chat }) => (
      <Suspense fallback={null}>
        <HistoryTab chat={chat} />
      </Suspense>
    ),
  },
  {
    id: "browser",
    title: BROWSER_KIND_TITLE,
    icon: "web",
    // The view is drawn by this Mac's desktop main: a host's window (or a plain browser) has none.
    // Several per chat, up to the cap (Settings › Browser).
    enabled: (chat) => window.aftermathShell?.browser !== undefined && canOpenBrowserTab(chat.key),
    disabledNote: () => (window.aftermathShell?.browser === undefined ? "Available in this Mac's own window" : atCapNote(browserTabCap())),
    render: ({ chat, tab }) => (
      <Suspense fallback={null}>
        <BrowserTab chat={chat} tab={tab} />
      </Suspense>
    ),
  },
  {
    id: "editor",
    title: EDITOR_KIND_TITLE,
    icon: "code",
    // A worktree draft has no checkout yet: its files would be the wrong ones.
    enabled: (chat) => !chat.worktreePending,
    disabledNote: WORKTREE_PENDING_NOTE,
    render: ({ chat, tab }) => (
      <Suspense fallback={null}>
        <ThereGate threadId={chat.threadId}>
          <EditorTab chat={chat} tab={tab} />
        </ThereGate>
      </Suspense>
    ),
  },
  {
    id: "changes",
    title: CHANGES_KIND_TITLE,
    icon: "diff",
    // The diff is read per thread: a draft has none yet (a worktree draft not even a checkout).
    enabled: (chat) => chat.threadId !== null && !chat.worktreePending && !isGeneralProjectId(chat.projectId),
    disabledNote: (chat) => (isGeneralProjectId(chat.projectId) ? NO_PROJECT_NOTE : WORKTREE_PENDING_NOTE),
    needsProject: true,
    render: ({ chat, tab }) => (
      <Suspense fallback={null}>
        <ChangesTab chat={chat} tab={tab} />
      </Suspense>
    ),
    Badge: ChangesBadge,
  },
  {
    id: "notes",
    title: NOTES_KIND_TITLE,
    icon: "note",
    // Kept in Aftermath's database, per project: any chat, a draft too.
    enabled: () => true,
    render: ({ chat, tab }) => (
      <Suspense fallback={null}>
        <NotesTab chat={chat} tab={tab} />
      </Suspense>
    ),
  },
  {
    id: "metrics",
    title: METRICS_KIND_TITLE,
    icon: "activity",
    // The project's board numbers (owner-only): any chat of the project, a draft too.
    enabled: (chat) => !isGeneralProjectId(chat.projectId),
    disabledNote: NO_PROJECT_NOTE,
    needsProject: true,
    render: ({ chat, tab }) => (
      <Suspense fallback={null}>
        <MetricsTab chat={chat} tab={tab} />
      </Suspense>
    ),
  },
  {
    id: "artifacts",
    title: ARTIFACTS_KIND_TITLE,
    icon: "artifact",
    // Kept in Aftermath's data folder, per project: any chat, a draft too.
    enabled: () => true,
    render: ({ chat, tab }) => (
      <Suspense fallback={null}>
        <ArtifactsTab chat={chat} tab={tab} />
      </Suspense>
    ),
  },
];

/** A sub-thread opens from its card in the thread, never from the launcher: it is not in the list. */
const THREAD_KIND: Omit<SideKind, "id"> & { readonly id: "thread" } = {
  id: "thread",
  title: "Thread",
  icon: "chat",
  enabled: () => false,
  render: ({ tab }) =>
    tab.thread === undefined ? null : (
      <Suspense fallback={null}>
        <SideThread thread={tab.thread} />
      </Suspense>
    ),
};

export const kindOf = (id: SideKindId): SideKind | typeof THREAD_KIND | undefined => (id === THREAD_KIND.id ? THREAD_KIND : SIDE_KINDS.find((k) => k.id === id));

/** A disabled kind's note for `chat`, if it has one. */
export const disabledNoteOf = (kind: SideKind, chat: ActiveChat): string | undefined =>
  typeof kind.disabledNote === "function" ? kind.disabledNote(chat) : kind.disabledNote;

export const tabTitle = (kind: SideKindId): string =>
  kind === "new" ? NEW_TAB_TITLE : (kindOf(kind)?.title ?? kind);
