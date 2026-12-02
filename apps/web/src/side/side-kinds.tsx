import { ListTodoIcon, SmartphoneIcon, SquareTerminalIcon, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { ActiveChat } from "@/dock/dock-store";
import { DEVICE_KIND_TITLE, DeviceTab } from "./device/device-tab";
import { SideTerminal } from "./side-terminal";
import type { SideTab } from "./side-tabs-store";
import { TASKS_KIND_TITLE, TasksTab } from "./tasks/tasks-tab";

/*
 * What a column tab can be. `new` is the launcher page every tab starts as; the rest are the
 * registry the launcher lists: a future kind (Side chat, Changes, ...) is one more entry here.
 */

export type SideKindId = "new" | "terminal" | "device" | "tasks";

export const NEW_TAB_TITLE = "New tab";
export const WORKTREE_PENDING_NOTE = "Available after the first message";

export interface SideKind {
  readonly id: Exclude<SideKindId, "new">;
  readonly title: string;
  readonly icon: LucideIcon;
  enabled(chat: ActiveChat): boolean;
  readonly disabledNote?: string;
  render(props: { chat: ActiveChat; tab: SideTab }): ReactNode;
}

export const SIDE_KINDS: readonly SideKind[] = [
  {
    id: "terminal",
    title: "Terminal",
    icon: SquareTerminalIcon,
    // A worktree draft has no checkout yet: a shell now would run in the wrong one.
    enabled: (chat) => !chat.worktreePending,
    disabledNote: WORKTREE_PENDING_NOTE,
    render: ({ chat, tab }) => <SideTerminal chat={chat} tab={tab} />,
  },
  {
    id: "device",
    title: DEVICE_KIND_TITLE,
    icon: SmartphoneIcon,
    // A simulator or emulator needs no checkout: any chat, a worktree draft too.
    enabled: () => true,
    render: ({ chat, tab }) => <DeviceTab chat={chat} tab={tab} />,
  },
  {
    id: "tasks",
    title: TASKS_KIND_TITLE,
    icon: ListTodoIcon,
    // Read-only, from the thread's own stream: any chat (a draft shows the empty state).
    enabled: () => true,
    render: ({ chat }) => <TasksTab chat={chat} />,
  },
];

export const kindOf = (id: SideKindId): SideKind | undefined => SIDE_KINDS.find((k) => k.id === id);

export const tabTitle = (kind: SideKindId): string =>
  kind === "new" ? NEW_TAB_TITLE : (kindOf(kind)?.title ?? kind);
