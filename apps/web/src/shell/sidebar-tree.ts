import type { Thread } from "@aftermath/contracts";
import type { RunLampState } from "@/components/run-lamp";

/*
 * The sidebar's tree: a chat with the card sub-chats nested under it, the status of each child,
 * and the WAI-ARIA tree keyboard rules. Pure logic; `sidebar.tsx` renders it.
 */

export type ChildStatus =
  | "running"
  | "needs-approval"
  | "in-review"
  | "testing"
  | "waiting"
  | "failed";

const FAILED_ATTENTIONS: ReadonlyArray<string> = [
  "failed",
  "tests-failed",
  "test-error",
  "review-error",
];

/** A child's status, first match wins; `interrupted` and the rest wait for the owner. */
export const childStatus = (thread: Thread): ChildStatus => {
  if (thread.status === "awaiting-approval") return "needs-approval";
  if (thread.status === "running") return "running";
  const card = thread.card;
  if (card !== undefined) {
    if (card.attention !== null && FAILED_ATTENTIONS.includes(card.attention)) return "failed";
    if (card.column === "review") return "in-review";
    if (card.column === "test") return "testing";
  }
  return "waiting";
};

/** The board badge's lamp for each status. */
export const CHILD_LAMP: Readonly<Record<ChildStatus, RunLampState>> = {
  running: "running",
  "needs-approval": "needs-you",
  "in-review": "queued",
  testing: "running",
  waiting: "idle",
  failed: "failed",
};

export const CHILD_STATUS_LABEL: Readonly<Record<ChildStatus, string>> = {
  running: "Running",
  "needs-approval": "Needs approval",
  "in-review": "In review",
  testing: "Testing",
  waiting: "Waiting",
  failed: "Failed",
};

const ACTIVE_COLUMNS: ReadonlyArray<string> = ["in_progress", "review", "test"];

/** Deletable unless its card is in a column the board still runs (`ThreadOnActiveCard`). */
export const childDeletable = (thread: Thread): boolean =>
  thread.card === undefined || !ACTIVE_COLUMNS.includes(thread.card.column);

export interface SidebarNode {
  readonly thread: Thread;
  readonly children: ReadonlyArray<Thread>;
}

/**
 * Roots in input order (the workspace's: pinned first, then `updatedAt` descending), each with its
 * children by `createdAt` ascending. Hidden threads are dropped; a thread whose parent is not a
 * visible thread of the list is a root. A child's own pin is ignored.
 */
export const buildSidebarTree = (threads: ReadonlyArray<Thread>): ReadonlyArray<SidebarNode> => {
  const visible = threads.filter((th) => !th.hidden);
  const ids = new Set(visible.map((th) => th.id));
  const isChild = (th: Thread): boolean =>
    th.parentThreadId !== null && th.parentThreadId !== th.id && ids.has(th.parentThreadId);
  const byParent = new Map<string, Thread[]>();
  for (const th of visible) {
    if (!isChild(th)) continue;
    const parentId = th.parentThreadId as string;
    const list = byParent.get(parentId);
    if (list === undefined) byParent.set(parentId, [th]);
    else list.push(th);
  }
  return visible
    .filter((th) => !isChild(th))
    .map((thread) => ({
      thread,
      children: [...(byParent.get(thread.id) ?? [])].sort((a, b) =>
        a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0,
      ),
    }));
};

/** Open by default while a child is running or waiting for approval. */
export const defaultExpanded = (children: ReadonlyArray<Thread>): boolean =>
  children.some((c) => {
    const s = childStatus(c);
    return s === "running" || s === "needs-approval";
  });

export interface VisibleItem {
  readonly id: string;
  readonly parentId: string | null;
  readonly expandable: boolean;
  readonly expanded: boolean;
}

export type TreeKey = "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight" | "Home" | "End";

export type TreeKeyAction =
  | { readonly focus: string }
  | { readonly toggle: string; readonly expanded: boolean }
  | null;

/** What a key does on the focused item of the visible tree (WAI-ARIA tree pattern). */
export const treeKeyAction = (
  items: ReadonlyArray<VisibleItem>,
  currentId: string,
  key: TreeKey,
): TreeKeyAction => {
  const index = items.findIndex((i) => i.id === currentId);
  const current = items[index];
  if (current === undefined) return null;
  const focusAt = (i: number): TreeKeyAction => {
    const target = items[i];
    return target === undefined ? null : { focus: target.id };
  };
  switch (key) {
    case "ArrowDown":
      return focusAt(index + 1);
    case "ArrowUp":
      return focusAt(index - 1);
    case "Home":
      return focusAt(0);
    case "End":
      return focusAt(items.length - 1);
    case "ArrowRight":
      if (!current.expandable) return null;
      if (!current.expanded) return { toggle: current.id, expanded: true };
      return focusAt(items.findIndex((i) => i.parentId === current.id));
    case "ArrowLeft":
      if (current.expandable && current.expanded) return { toggle: current.id, expanded: false };
      return current.parentId === null ? null : { focus: current.parentId };
    default:
      return null;
  }
};

/** "2 card chats, 1 running, 1 needs you": what a collapsed parent's count and lamp show. */
export function childSummary(statuses: readonly ChildStatus[]): string {
  const running = statuses.filter((s) => CHILD_LAMP[s] === "running").length;
  const waiting = statuses.filter((s) => s === "needs-approval").length;
  const parts = [`${statuses.length} card ${statuses.length === 1 ? "chat" : "chats"}`];
  if (running > 0) parts.push(`${running} running`);
  if (waiting > 0) parts.push(`${waiting} ${waiting === 1 ? "needs" : "need"} you`);
  return parts.join(", ");
}
