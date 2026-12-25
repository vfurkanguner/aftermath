import type { DiffTotals } from "@aftermath/contracts";
import { useSyncExternalStore } from "react";
import { useArtifacts } from "@/data/artifacts";
import { useThreadMeta } from "@/data/store";
import { latestTaskList, type TaskList } from "@/data/task-list";
import { useThreadSelector } from "@/data/use-thread";
import type { ActiveChat } from "@/dock/dock-store";
import { chatBrowserPage, useBrowserStatesVersion } from "../browser/browser-store";
import { deviceOf, subscribeDeviceStates } from "../device/device-store";
import { editorTabSnapshot, subscribeEditorTabs } from "../editor/editor-store";
import { type SideTab, useSideTabs } from "../side-tabs-store";
import type { ToolKind } from "./recent-store";
import {
  artifactsStatus,
  browserStatus,
  changesStatus,
  deviceStatus,
  editorStatus,
  metricsStatus,
  NOTES_STATUS,
  HISTORY_STATUS,
  tasksStatus,
  terminalStatus,
  type ToolStatus,
} from "./tool-status";

/*
 * The live state behind the "Open" page's status lines, read from the stores the tools themselves
 * use: the chat's tab set (terminals), the Device and Editor tabs' states, the browser's pages, the
 * thread's folded view (tasks), its usage totals (metrics) and its diff summary (changes).
 */

export interface ChatTools {
  readonly statuses: Readonly<Record<ToolKind, ToolStatus>>;
  /** The shell the chat's terminals run (`zsh`), when one has opened. */
  readonly shell: string | null;
  /** The chat's current browser page. */
  readonly page: { readonly url: string; readonly title: string } | null;
}

const ofKind = (tabs: readonly SideTab[], kind: ToolKind): readonly SideTab[] => tabs.filter((t) => t.kind === kind);

/** The chat's device as a stable string (a store snapshot must not be a new object each read). */
const deviceKey = (tabs: readonly SideTab[]): string => {
  let shown: string | null = null;
  for (const tab of ofKind(tabs, "device")) {
    const s = deviceOf(tab.id);
    if (s.phase === "picker" || s.phase === "unavailable") continue;
    const key = JSON.stringify({ name: s.device.name, platform: s.device.platform, live: s.phase === "live" });
    // A streaming device wins over one still opening.
    if (s.phase === "live") return key;
    shown ??= key;
  }
  return shown ?? "";
};

const filesOpen = (tabs: readonly SideTab[]): number =>
  ofKind(tabs, "editor").reduce((n, t) => n + (editorTabSnapshot(t.id)?.docs.length ?? 0), 0);

const sameTaskList = (a: TaskList | null, b: TaskList | null): boolean => a?.key === b?.key;

export const useChatTools = (chat: ActiveChat, diff: DiffTotals | null): ChatTools => {
  const { tabs } = useSideTabs(chat.key);
  const device = useSyncExternalStore(subscribeDeviceStates, () => deviceKey(tabs));
  const files = useSyncExternalStore(subscribeEditorTabs, () => filesOpen(tabs));
  useBrowserStatesVersion();
  const browser = chatBrowserPage(chat.key);
  const pageUrl = browser?.url ?? null;
  const pageTitle = browser?.title ?? "";
  const tasks = useThreadSelector(chat.threadId ?? "", latestTaskList, sameTaskList);
  const usage = useThreadMeta(chat.threadId)?.usage;
  const artifacts = useArtifacts(chat.projectId);

  const terminals = ofKind(tabs, "terminal").filter((t) => t.terminalId !== undefined && t.failed !== true);
  const shell = terminals.find((t) => t.shell !== undefined)?.shell ?? null;
  const running = tasks?.tasks.filter((t) => t.status === "in_progress").length ?? 0;
  const taskCounts = tasks === null ? null : { running, done: tasks.done, total: tasks.tasks.length };
  const usageIn = usage === undefined ? null : { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, costUsd: usage.costUsd, partial: usage.unknownCostTurns > 0 };
  const dev = device === "" ? null : (JSON.parse(device) as { name: string; platform: "ios" | "android"; live: boolean });

  const statuses: Record<ToolKind, ToolStatus> = {
    terminal: terminalStatus(terminals.length, shell),
    device: deviceStatus(dev),
    tasks: tasksStatus(taskCounts),
    history: HISTORY_STATUS,
    browser: browserStatus(pageUrl),
    editor: editorStatus(files),
    changes: changesStatus(diff),
    notes: NOTES_STATUS,
    metrics: metricsStatus(usageIn),
    artifacts: artifactsStatus(artifacts.list.length),
  };
  return { statuses, shell, page: pageUrl === null ? null : { url: pageUrl, title: pageTitle } };
};
