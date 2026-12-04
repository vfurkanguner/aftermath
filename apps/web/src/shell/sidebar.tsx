import {
  ChartColumnIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  EllipsisIcon,
  FolderIcon,
  GitBranchIcon,
  LayoutDashboardIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  SquarePenIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import type { Thread } from "@aftermath/contracts";
import {
  Fragment,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { deleteThread, rename, setPinned, useSidebarError, useWorkspace } from "@/data/store";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { closeChatTerminals } from "@/side/side-terminal-relief";
import {
  activeProjectId,
  addProjectAndOpen,
  closeThreadPanels,
  openBoard,
  openDraft,
  openSettings,
  openThread,
  openUsage,
  useDockState,
} from "@/dock/dock-store";
import { formatShortcut } from "@/dock/shortcuts";
import { peekProjectHead } from "@/data/project-head";
import type { AppInfoState } from "@/rpc/use-app-info";
import { openSpotlight } from "@/spotlight/spotlight-host";
import { SPOTLIGHT_SHORTCUT_ID } from "@/spotlight/constants";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { RunLamp, type RunLampState, threadLampState } from "@/components/run-lamp";
import {
  buildSidebarTree,
  CHILD_LAMP,
  CHILD_STATUS_LABEL,
  childDeletable,
  childStatus,
  childSummary,
  defaultExpanded,
  type SidebarNode,
  type TreeKey,
  treeKeyAction,
  type VisibleItem,
} from "./sidebar-tree";
import { pruneExpandedChoices, setExpandedChoice, useExpandedChoices } from "./sidebar-expanded";
import { useToasts } from "@/board/toast-store";
import { TOAST_RESERVE_CLASS } from "./toast-layout";
import { SIDEBAR_ID } from "@/side/ids";
import { useSideLayout } from "@/side/side-layout-store";

/** The open sidebar's width: the CSS variable the content is laid out with. */
const SIDEBAR_OPEN_WIDTH = "var(--sidebar-width)";

const STATUS_DOT: Record<AppInfoState["status"], string> = {
  connected: "bg-ok",
  connecting: "bg-text-muted",
  disconnected: "bg-danger",
};

/** Collapsed projects in the sidebar's list, kept across restarts (every project starts open). */
const COLLAPSED_KEY = "aftermath.sidebar.collapsedProjects";
const readCollapsed = (): ReadonlySet<string> => {
  try {
    const raw = localStorage.getItem(COLLAPSED_KEY);
    const ids: unknown = raw === null ? [] : JSON.parse(raw);
    return new Set(Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
};
let collapsed = readCollapsed();
const collapsedListeners = new Set<() => void>();
const toggleCollapsed = (projectId: string): void => {
  const next = new Set(collapsed);
  if (next.has(projectId)) next.delete(projectId);
  else next.add(projectId);
  collapsed = next;
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
  } catch {
    // Storage full or unavailable: the state still holds for this session.
  }
  for (const l of collapsedListeners) l();
};
const useCollapsedProjects = (): ReadonlySet<string> =>
  useSyncExternalStore(
    useCallback((l: () => void) => {
      collapsedListeners.add(l);
      return () => collapsedListeners.delete(l);
    }, []),
    () => collapsed,
  );

function statusText({ status, info }: AppInfoState): string {
  if (status === "connected" && info) return `Connected · v${info.version}`;
  if (status === "connecting") return "Connecting…";
  return "Disconnected";
}

const DELETE_REFUSED: Record<"busy" | "card", string> = {
  busy: "A turn is running in this chat. Stop it first, then delete the chat.",
  card: "This is the chat of a card that is In progress, Review or Test. Move the card to Done (or back to To do) first.",
};

/** The delete confirmation's text: what goes with the chat, and what stays. */
const deleteText = (thread: Thread, hasChildren: boolean): string =>
  `Its messages, attachments and usage history are deleted with it${
    thread.queue === undefined ? "" : `, and its ${thread.queue.length} queued message(s) are never sent`
  }. This cannot be undone.${
    thread.worktree === undefined ? "" : ` Its worktree (${thread.worktree.branch}) stays on disk.`
  }${hasChildren ? " Its card chats leave the sidebar; open them from their cards." : ""}`;

/**
 * A sidebar chat's delete confirmation, shared by root and child rows. A refusal (a running turn,
 * an active card) shows in the dialog; it clears each time the dialog opens again.
 */
function DeleteThreadDialog({
  thread,
  open,
  onClose,
  hasChildren = false,
}: {
  thread: Thread;
  open: boolean;
  onClose: () => void;
  hasChildren?: boolean;
}) {
  const [deleting, setDeleting] = useState(false);
  const [refused, setRefused] = useState<"busy" | "card" | null>(null);
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (open) setRefused(null);
  }
  const confirmDelete = async () => {
    setDeleting(true);
    const result = await deleteThread(thread.id).finally(() => setDeleting(false));
    if (result === "ok") {
      onClose();
      // Its terminals (column tabs, dock panels and PTYs the server still holds) end with it.
      await closeChatTerminals(thread.id).catch(() => undefined);
      closeThreadPanels(thread.id);
    } else if (result === "error") {
      onClose();
    } else {
      setRefused(result);
    }
  };
  return (
    <ConfirmDialog
      open={open}
      title={`Delete “${thread.card?.title ?? thread.title}”?`}
      description={deleteText(thread, hasChildren)}
      confirmLabel="Delete chat"
      danger
      busy={deleting}
      testId="thread-delete-dialog"
      onConfirm={() => void confirmDelete()}
      onCancel={onClose}
    >
      {refused === null ? null : (
        <div data-testid="thread-delete-refused" className="text-sm text-danger">
          {DELETE_REFUSED[refused]}
        </div>
      )}
    </ConfirmDialog>
  );
}

/** What the tree hands each of its rows: the roving tab stop and the arrow keys. */
interface TreeItemProps {
  readonly tabIndex: 0 | -1;
  readonly onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
  readonly onFocus: () => void;
}

/** A root row's children, when it has any. */
interface ParentProps {
  readonly childCount: number;
  readonly expanded: boolean;
  /** The `role="group"` element holding the children. */
  readonly groupId: string;
  /** Shown beside the count while collapsed: a child that runs or waits for approval. */
  readonly collapsedLamp: RunLampState | null;
  /** The collapsed summary as text for screen readers, e.g. "2 card chats, 1 running". */
  readonly summary: string;
}

/** The focus ring shared by tree rows: inset, so the list's clipping edge never cuts it. */
const ROW_FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset";

function ThreadRow({
  thread,
  active,
  open,
  tree,
  parent,
}: {
  thread: Thread;
  /** The thread of the single active panel. */
  active: boolean;
  /** Open in some panel. */
  open: boolean;
  tree: TreeItemProps;
  parent?: ParentProps;
}) {
  const [editing, setEditing] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  /** Set by the menu's Rename: the menu must not take focus back from the input it opens. */
  const renaming = useRef(false);
  const pending = useRef(false);
  const pinned = thread.pinnedAt !== undefined;
  const stop = () => {
    setEditing(false);
    setInvalid(false);
  };
  if (editing) {
    return (
      <input
        data-testid="thread-rename-input"
        autoFocus
        defaultValue={thread.title}
        onFocus={(e) => e.currentTarget.setSelectionRange(0, e.currentTarget.value.length)}
        onBlur={stop}
        onKeyDown={async (e) => {
          if (e.key === "Escape") return stop();
          if (e.key !== "Enter" || pending.current) return;
          const value = e.currentTarget.value;
          pending.current = true;
          const result = await rename(thread.id, value).finally(() => {
            pending.current = false;
          });
          if (result === "invalid") setInvalid(true);
          else stop();
        }}
        className={cn(
          "ml-3 h-8 w-[calc(100%-0.75rem)] rounded-[7px] border bg-surface px-2 text-[13px] text-text outline-none focus:border-ring",
          invalid ? "border-danger" : "border-border",
        )}
      />
    );
  }
  return (
    <div className="group/thread relative ml-3 w-[calc(100%-0.75rem)]">
    <button
      type="button"
      // On the row itself, not its wrapper: the menu and dialog portals nest in the wrapper and
      // a right-click inside them would bubble up and reopen the menu.
      onContextMenu={(e) => {
        e.preventDefault();
        setMenuOpen(true);
      }}
      data-testid="thread-row"
      data-thread-id={thread.id}
      data-status={thread.status}
      data-pinned={pinned ? "true" : "false"}
      aria-current={active ? "true" : undefined}
      data-open={open ? "true" : "false"}
      role="treeitem"
      aria-level={1}
      aria-expanded={parent === undefined ? undefined : parent.expanded}
      // The children's group is a sibling in the DOM (a button cannot hold it): owned here.
      aria-owns={parent?.groupId}
      aria-describedby={
        [
          parent !== undefined && !parent.expanded ? `${parent.groupId}-summary` : null,
          thread.subagents !== undefined ? `thread-subagents-${thread.id}-summary` : null,
        ]
          .filter((id) => id !== null)
          .join(" ") || undefined
      }
      tabIndex={tree.tabIndex}
      onKeyDown={tree.onKeyDown}
      onFocus={tree.onFocus}
      onClick={(e) =>
        openThread(thread.id, thread.projectId, e.metaKey ? { split: true } : undefined)
      }
      onDoubleClick={() => setEditing(true)}
      className={cn(
        "flex h-8 w-full items-center gap-2 truncate rounded-[7px] pr-8 pl-2 text-left text-[13px] text-text hover:bg-surface",
        ROW_FOCUS,
        // Room for the caret on the left and the count before the menu slot.
        parent !== undefined && "pr-14 pl-6",
        active ? "bg-selection hover:bg-selection" : open && "bg-surface/50",
        menuOpen && !active && "bg-surface",
      )}
    >
      <RunLamp state={threadLampState(thread.status)} />
      {thread.worktree !== undefined ? (
        <span
          data-testid="thread-worktree-glyph"
          title={thread.worktree.branch}
          aria-label={`Worktree branch ${thread.worktree.branch}`}
          className="shrink-0 text-text-muted"
        >
          {thread.worktree.origin === "chat" ? (
            // Phase 10 T12: a worktree chat (not a card's thread) carries its own marker.
            <GitBranchIcon data-testid="sidebar-thread-worktree-icon" aria-hidden="true" className="size-3.5" />
          ) : (
            <GitBranchIcon aria-hidden="true" className="size-3.5" />
          )}
        </span>
      ) : null}
      <span className="truncate">{thread.title}</span>
    </button>
      {parent === undefined ? null : (
        <>
          {/* Out of the tab order: the arrow keys open and close from the row itself. */}
          <button
            type="button"
            data-testid="thread-caret"
            data-thread-id={thread.id}
            tabIndex={-1}
            aria-label={parent.expanded ? "Hide card chats" : "Show card chats"}
            aria-controls={parent.groupId}
            onClick={() => setExpandedChoice(thread.id, !parent.expanded)}
            className="absolute top-1/2 left-0.5 flex size-5 -translate-y-1/2 items-center justify-center rounded text-text-muted hover:text-text"
          >
            <ChevronRightIcon
              aria-hidden="true"
              className={cn(
                "size-3.5 transition-transform duration-(--motion-fast) ease-(--motion-easing)",
                parent.expanded && "rotate-90",
              )}
            />
          </button>
          <span id={`${parent.groupId}-summary`} hidden>
            {parent.summary}
          </span>
          {/* Left of the pin and menu slot, so pinning or hovering never moves it. */}
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 right-8 flex -translate-y-1/2 items-center gap-1.5 text-[11px] text-text-muted tabular-nums"
          >
            {parent.collapsedLamp === null ? null : (
              <RunLamp
                state={parent.collapsedLamp}
                data-child-running="true"
                data-testid="thread-child-running"
              />
            )}
            <span data-testid="thread-child-count" data-thread-id={thread.id}>
              {parent.childCount}
            </span>
          </span>
        </>
      )}
      {/* A pinned chat shows its pin at rest; hovering the row (or the open menu) swaps in the menu. */}
      {pinned ? (
        <PinIcon
          data-testid="thread-pinned-icon"
          aria-label="Pinned"
          className={cn(
            "pointer-events-none absolute top-1/2 right-2 size-3.5 -translate-y-1/2 text-text-muted group-hover/thread:opacity-0 group-focus-within/thread:opacity-0",
            menuOpen && "opacity-0",
          )}
        />
      ) : null}
      {/* Non-modal on purpose (the primitive default): see dropdown-menu.tsx. */}
      <DropdownMenu modal={false} open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            data-testid="thread-menu"
            data-thread-id={thread.id}
            variant="ghost"
            size="icon"
            aria-label={`Chat options for ${thread.title}`}
            className={cn(
              "absolute top-1/2 right-1 size-6 -translate-y-1/2 text-text-muted opacity-0 hover:text-text group-hover/thread:opacity-100 focus-visible:opacity-100",
              menuOpen && "opacity-100",
            )}
          >
            <EllipsisIcon className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          side="right"
          onCloseAutoFocus={(e) => {
            if (!renaming.current) return;
            renaming.current = false;
            e.preventDefault();
          }}
        >
          <DropdownMenuItem data-testid="thread-menu-pin" onSelect={() => void setPinned(thread.id, !pinned)}>
            {pinned ? <PinOffIcon /> : <PinIcon />}
            {pinned ? "Unpin" : "Pin"}
          </DropdownMenuItem>
          <DropdownMenuItem
            data-testid="thread-menu-rename"
            onSelect={() => {
              renaming.current = true;
              setEditing(true);
            }}
          >
            <PencilIcon />
            Rename
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            data-testid="thread-menu-delete"
            variant="destructive"
            onSelect={() => setConfirming(true)}
          >
            <Trash2Icon />
            Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <DeleteThreadDialog
        thread={thread}
        open={confirming}
        onClose={() => setConfirming(false)}
        hasChildren={parent !== undefined}
      />
    </div>
  );
}

/** At most this many subagent lines under a chat; the rest read as "+N more". */
const SUBAGENT_LINES_MAX = 3;

const SUBAGENT_STATE_LABEL = { running: "running", done: "done", failed: "failed" } as const;

/**
 * The running turn's subagents under its chat: one quiet line each (a spinner while it works, a
 * check or a cross once it ended), gone when the turn ends. Not tree items: a click opens the
 * chat, and the row reads them out as its description.
 */
function SubagentLines({ thread, nested = false }: { thread: Thread; nested?: boolean }) {
  const runs = thread.subagents;
  if (runs === undefined || runs.length === 0) return null;
  // The working ones first: they are what the owner is waiting on.
  const ordered = [...runs.filter((r) => r.state === "running"), ...runs.filter((r) => r.state !== "running")];
  const shown = ordered.slice(0, SUBAGENT_LINES_MAX);
  const more = ordered.length - shown.length;
  const running = runs.filter((r) => r.state === "running").length;
  const open = (e: MouseEvent) => openThread(thread.id, thread.projectId, e.metaKey ? { split: true } : undefined);
  return (
    <div data-testid="thread-subagents" data-thread-id={thread.id} className={cn("mt-0.5 flex flex-col", nested ? "ml-11 w-[calc(100%-2.75rem)]" : "ml-7 w-[calc(100%-1.75rem)]")}>
      <span id={`thread-subagents-${thread.id}-summary`} hidden>
        {`${runs.length} ${runs.length === 1 ? "subagent" : "subagents"}, ${running} running`}
      </span>
      {shown.map((run) => (
        <button
          key={run.id}
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          data-testid="thread-subagent"
          data-state={run.state}
          title={`${run.description} (${SUBAGENT_STATE_LABEL[run.state]})`}
          onClick={open}
          className="flex h-6 w-full min-w-0 items-center gap-2 rounded-[6px] pl-2 pr-2 text-left text-[12px] text-text-muted hover:bg-surface hover:text-text"
        >
          <span className="flex w-3 shrink-0 justify-center">
            {run.state === "running" ? (
              <Spinner className="size-3" />
            ) : run.state === "failed" ? (
              <XIcon aria-hidden className="size-3 text-danger" />
            ) : (
              <CheckIcon aria-hidden className="size-3 text-ok" />
            )}
          </span>
          <span className={cn("truncate", run.state !== "running" && "opacity-70")}>{run.description}</span>
        </button>
      ))}
      {more > 0 ? (
        <span data-testid="thread-subagents-more" aria-hidden="true" className="pl-7 text-[11px] leading-5 text-text-muted">
          +{more} more
        </span>
      ) : null}
    </div>
  );
}

/**
 * A card's chat under the chat that made it: indented, smaller and muted, led by the card's
 * status dot. No Pin and no Rename; Delete only while the board would accept it (Backlog, To do,
 * Done), so the menu never offers what the server refuses with `ThreadOnActiveCard`.
 */
function ChildRow({
  thread,
  active,
  open,
  tree,
  posInSet,
  setSize,
}: {
  thread: Thread;
  active: boolean;
  open: boolean;
  tree: TreeItemProps;
  posInSet: number;
  setSize: number;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const status = childStatus(thread);
  const deletable = childDeletable(thread);
  const title = thread.card?.title ?? thread.title;
  return (
    <div className="group/thread relative mt-0.5 ml-7 w-[calc(100%-1.75rem)]">
      <button
        type="button"
        onContextMenu={(e) => {
          e.preventDefault();
          if (deletable) setMenuOpen(true);
        }}
        data-testid="thread-row"
        data-thread-id={thread.id}
        data-parent-id={thread.parentThreadId ?? undefined}
        data-child-status={status}
        data-status={thread.status}
        data-pinned="false"
        aria-current={active ? "true" : undefined}
        data-open={open ? "true" : "false"}
        role="treeitem"
        aria-level={2}
        aria-posinset={posInSet}
        aria-setsize={setSize}
        aria-describedby={thread.subagents !== undefined ? `thread-subagents-${thread.id}-summary` : undefined}
        title={CHILD_STATUS_LABEL[status]}
        tabIndex={tree.tabIndex}
        onKeyDown={tree.onKeyDown}
        onFocus={tree.onFocus}
        onClick={(e) =>
          openThread(thread.id, thread.projectId, e.metaKey ? { split: true } : undefined)
        }
        className={cn(
          "flex h-7 w-full items-center gap-2 truncate rounded-[7px] pl-2 text-left text-[13px] text-text-muted hover:bg-surface hover:text-text",
          ROW_FOCUS,
          deletable ? "pr-8" : "pr-2",
          active ? "bg-selection text-text hover:bg-selection" : open && "bg-surface/50",
          menuOpen && !active && "bg-surface text-text",
        )}
      >
        {/* A fixed slot: a waiting child draws no dot, and its title still lines up. */}
        <span className="flex w-1.5 shrink-0 justify-center">
          <RunLamp state={CHILD_LAMP[status]} label={CHILD_STATUS_LABEL[status]} />
        </span>
        <span className="truncate">{title}</span>
      </button>
      {deletable ? (
        <>
          {/* Non-modal on purpose (the primitive default): see dropdown-menu.tsx. */}
          <DropdownMenu modal={false} open={menuOpen} onOpenChange={setMenuOpen}>
            <DropdownMenuTrigger asChild>
              <Button
                data-testid="thread-menu"
                data-thread-id={thread.id}
                variant="ghost"
                size="icon"
                aria-label={`Chat options for ${title}`}
                className={cn(
                  "absolute top-1/2 right-1 size-6 -translate-y-1/2 text-text-muted opacity-0 hover:text-text group-hover/thread:opacity-100 focus-visible:opacity-100",
                  menuOpen && "opacity-100",
                )}
              >
                <EllipsisIcon className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" side="right">
              <DropdownMenuItem
                data-testid="thread-menu-delete"
                variant="destructive"
                onSelect={() => setConfirming(true)}
              >
                <Trash2Icon />
                Delete
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <DeleteThreadDialog thread={thread} open={confirming} onClose={() => setConfirming(false)} />
        </>
      ) : null}
    </div>
  );
}

const TREE_KEYS: ReadonlySet<string> = new Set<TreeKey>(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"]);

/**
 * One project's chats as a WAI-ARIA tree: roots in the workspace's order (pinned first), each
 * card chat under the chat that made it. One row is the tab stop (the last focused, else the
 * active chat, else the first); the arrow keys move and fold as `treeKeyAction` says. A parent
 * follows the owner's last choice, else opens while a child runs or waits for approval.
 */
function ThreadTree({
  label,
  threads,
  activeThreadId,
  openThreadIds,
}: {
  label: string;
  threads: ReadonlyArray<Thread>;
  activeThreadId: string | null | undefined;
  openThreadIds: ReadonlySet<string>;
}) {
  const nodes = useMemo(() => buildSidebarTree(threads), [threads]);
  const choices = useExpandedChoices();
  const [focusId, setFocusId] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const expandedOf = (node: SidebarNode): boolean =>
    node.children.length > 0 && (choices[node.thread.id] ?? defaultExpanded(node.children));
  const items: VisibleItem[] = [];
  for (const node of nodes) {
    const expanded = expandedOf(node);
    items.push({ id: node.thread.id, parentId: null, expandable: node.children.length > 0, expanded });
    if (expanded) {
      for (const child of node.children) {
        items.push({ id: child.id, parentId: node.thread.id, expandable: false, expanded: false });
      }
    }
  }
  const shown = (id: string | null | undefined): id is string =>
    id != null && items.some((item) => item.id === id);
  const tabStop = shown(focusId) ? focusId : shown(activeThreadId) ? activeThreadId : items[0]?.id;
  const treeItem = (id: string): TreeItemProps => ({
    tabIndex: id === tabStop ? 0 : -1,
    onFocus: () => setFocusId(id),
    onKeyDown: (e) => {
      if (!TREE_KEYS.has(e.key) || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      e.preventDefault();
      const action = treeKeyAction(items, id, e.key as TreeKey);
      if (action === null) return;
      if ("toggle" in action) {
        setExpandedChoice(action.toggle, action.expanded);
        return;
      }
      setFocusId(action.focus);
      ref.current
        ?.querySelector<HTMLElement>(`[role="treeitem"][data-thread-id="${CSS.escape(action.focus)}"]`)
        ?.focus();
    },
  });
  return (
    <div ref={ref} role="tree" aria-label={label} data-testid="thread-tree" className="flex flex-col gap-0.5">
      {nodes.map((node) => {
        const { thread, children } = node;
        const expanded = expandedOf(node);
        const groupId = `thread-children-${thread.id}`;
        const statuses = children.map(childStatus);
        const collapsedLamp: RunLampState | null = expanded
          ? null
          : statuses.includes("needs-approval")
            ? "needs-you"
            : statuses.some((s) => CHILD_LAMP[s] === "running")
              ? "running"
              : null;
        return (
          <div key={thread.id} className="flex flex-col">
            <ThreadRow
              thread={thread}
              active={activeThreadId === thread.id}
              open={openThreadIds.has(thread.id)}
              tree={treeItem(thread.id)}
              {...(children.length === 0
                ? {}
                : {
                    parent: {
                      childCount: children.length,
                      expanded,
                      groupId,
                      collapsedLamp,
                      summary: childSummary(statuses),
                    },
                  })}
            />
            <SubagentLines thread={thread} />
            {children.length === 0 ? null : (
              // The app's collapsible pattern (`.am-collapse`): grows open (instant under reduced
              // motion), closes at once. Closed is `hidden`: out of layout, focus and the a11y tree.
              <div
                id={groupId}
                role="group"
                hidden={!expanded}
                data-state={expanded ? "open" : "closed"}
                className="am-collapse"
              >
                <div className="am-collapse-inner flex flex-col">
                  {children.map((child, i) => (
                    <Fragment key={child.id}>
                      <ChildRow
                        posInSet={i + 1}
                        setSize={children.length}
                        thread={child}
                        active={activeThreadId === child.id}
                        open={openThreadIds.has(child.id)}
                        tree={treeItem(child.id)}
                      />
                      <SubagentLines thread={child} nested />
                    </Fragment>
                  ))}
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * "New chat in a worktree" (phase 10 T12), gated exactly like the ⌘K command: disabled with no
 * project, or when the top bar last read the target project's root as `no-git` / `missing`.
 * Rendered only while the menu is open, so the head is read at open time.
 */
function NewChatWorktreeItem({ projectId, onSelect }: { projectId: string | undefined; onSelect: () => void }) {
  const head = projectId === undefined ? null : peekProjectHead(projectId);
  const usable = projectId !== undefined && head?.state !== "no-git" && head?.state !== "missing";
  return (
    <DropdownMenuItem data-testid="new-chat-worktree" disabled={!usable} onSelect={onSelect}>
      <GitBranchIcon />
      New chat in a worktree
    </DropdownMenuItem>
  );
}

/**
 * The thread list's scroller. Toasts stack over the sidebar column, so while one shows the list
 * keeps a static bottom reserve and its last rows scroll clear of them. The toast subscription
 * lives here, not in `Sidebar`: its `children` are the same elements every tick, so a countdown
 * re-renders only this div.
 */
function ThreadListScroller({ children }: { children: ReactNode }) {
  const toastShowing = useToasts().shown.length > 0;
  return (
    <div className={cn("no-drag mt-2 flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto", toastShowing && TOAST_RESERVE_CLASS)}>
      {children}
    </div>
  );
}

export function Sidebar({ app }: { app: AppInfoState }) {
  const { info } = app;
  const workspace = useWorkspace();
  const dock = useDockState();
  const error = useSidebarError();
  const { leftOpen } = useSideLayout();
  const projects = workspace?.projects ?? [];
  const collapsedProjects = useCollapsedProjects();
  // Fold choices of deleted parent chats leave storage once the workspace is loaded, and again
  // whenever its thread list changes; never before the first load (an empty list is not "none").
  useEffect(() => {
    if (workspace === null) return;
    pruneExpandedChoices(new Set(workspace.projects.flatMap(({ threads }) => threads.map((thread) => thread.id))));
  }, [workspace]);
  /** A draft in the active (else first) project; `worktree` opens it with the toggle on (T12). */
  const newChat = (worktree: boolean) => {
    const projectId = activeProjectId() ?? projects[0]?.project.id;
    if (projectId === undefined) void addProjectAndOpen(true);
    else openDraft(projectId, { focusComposer: true, ...(worktree ? { worktree: true } : {}) });
  };
  return (
    <aside
      id={SIDEBAR_ID}
      data-testid="sidebar"
      data-open={leftOpen ? "true" : "false"}
      inert={!leftOpen}
      style={{ width: leftOpen ? SIDEBAR_OPEN_WIDTH : 0 }}
      className="h-full shrink-0 overflow-hidden transition-[width] duration-(--motion-base) ease-(--motion-easing)"
    >
      {/* Fixed width, so the content slides under the clipping edge instead of reflowing. */}
      <div className="flex h-full w-(--sidebar-width) flex-col border-r border-border bg-sidebar">
      <div className="drag-region h-7 shrink-0" />
      <div className="no-drag flex flex-col gap-1 px-2 pt-1">
        <Button
          data-testid="open-spotlight"
          onClick={() => openSpotlight()}
          variant="ghost"
          className="h-8 justify-start gap-2 rounded-[7px] px-2.5 text-[13px] text-text"
        >
          <SearchIcon className="size-4" />
          Search
          <span className="ml-auto text-xs text-text-muted">{formatShortcut(SPOTLIGHT_SHORTCUT_ID)}</span>
        </Button>
        <div className="flex items-center">
          <Button
            data-testid="new-chat"
            onClick={() => newChat(false)}
            variant="ghost"
            className="h-8 flex-1 justify-start gap-2 rounded-[7px] px-2.5 text-[13px] text-text"
          >
            <SquarePenIcon className="size-4" />
            New chat
          </Button>
          {/* Non-modal on purpose (the primitive default): see dropdown-menu.tsx. */}
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button
                data-testid="new-chat-menu"
                variant="ghost"
                size="icon"
                aria-label="New chat options"
                className="size-8 shrink-0 rounded-[7px] text-text-muted"
              >
                <ChevronDownIcon className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem data-testid="new-chat-plain" onSelect={() => newChat(false)}>
                <SquarePenIcon />
                New chat
              </DropdownMenuItem>
              <NewChatWorktreeItem
                projectId={activeProjectId() ?? projects[0]?.project.id}
                onSelect={() => newChat(true)}
              />
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              data-testid="open-usage"
              onClick={openUsage}
              variant="ghost"
              className="h-8 justify-start gap-2 rounded-[7px] px-2.5 text-[13px] text-text"
            >
              <ChartColumnIcon className="size-4" />
              Usage
            </Button>
          </TooltipTrigger>
          <TooltipContent side="right">Usage ⌘U</TooltipContent>
        </Tooltip>
      </div>

      <div className="mt-6 flex min-h-0 flex-1 flex-col px-4">
        <div className="flex items-center justify-between">
          <div className="text-[11px] font-semibold text-text-muted">Projects</div>
          <Button
            data-testid="add-project"
            variant="ghost"
            size="icon"
            aria-label="Add project"
            onClick={() => void addProjectAndOpen()}
            className="no-drag size-6 text-text-muted"
          >
            <PlusIcon className="size-4" />
          </Button>
        </div>
        {error ? (
          <div data-testid="sidebar-error" className="mt-2 text-xs text-danger">
            {error}
          </div>
        ) : null}
        {projects.length === 0 ? (
          <div data-testid="projects-empty" className="no-drag mt-2 flex flex-col items-start gap-2">
            <div className="flex items-center gap-2 text-sm text-text-muted">
              <FolderIcon className="size-4" />
              No projects yet
            </div>
            {/* The empty state says what to do next (manual finding m01): the same action as the + above. */}
            <Button
              data-testid="projects-empty-add"
              variant="secondary"
              onClick={() => void addProjectAndOpen()}
              className="h-8 gap-2 px-3 text-[13px]"
            >
              <PlusIcon className="size-4" />
              Add a project
            </Button>
          </div>
        ) : (
          <ThreadListScroller>
            {projects.map(({ project, threads }) => {
              const open = !collapsedProjects.has(project.id);
              const listId = `project-threads-${project.id}`;
              return (
                <div key={project.id} data-testid="project-group" data-project-id={project.id} className="flex flex-col">
                  {/* The row folds its chats away; + starts a new chat in it, the board opens on hover. */}
                  <div className="group/project relative flex items-center rounded-[7px] hover:bg-surface">
                    <button
                      type="button"
                      data-testid="project-row"
                      data-project-id={project.id}
                      data-open={open ? "true" : "false"}
                      aria-expanded={open}
                      aria-controls={listId}
                      title={project.path}
                      onClick={() => toggleCollapsed(project.id)}
                      className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-[7px] pr-16 pl-1 text-left text-[13px] font-semibold text-text"
                    >
                      <ChevronRightIcon
                        aria-hidden="true"
                        className={cn(
                          "size-3.5 shrink-0 text-text-muted transition-transform duration-(--motion-fast) ease-(--motion-easing)",
                          open && "rotate-90",
                        )}
                      />
                      <FolderIcon className="size-4 shrink-0 text-text-muted" />
                      <span className="truncate">{project.name}</span>
                    </button>
                    <div className="absolute right-1 flex items-center gap-0.5">
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            data-testid="project-board"
                            data-project-id={project.id}
                            variant="ghost"
                            size="icon"
                            aria-label={`Open board for ${project.name}`}
                            onClick={() => openBoard(project.id)}
                            className="size-6 text-text-muted opacity-0 group-hover/project:opacity-100 focus-visible:opacity-100"
                          >
                            <LayoutDashboardIcon className="size-4" />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent side="right">Board</TooltipContent>
                      </Tooltip>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            data-testid="project-new-chat"
                            data-project-id={project.id}
                            variant="ghost"
                            size="icon"
                            aria-label={`New chat in ${project.name}`}
                            onClick={() => openDraft(project.id, { focusComposer: true })}
                            className="size-6 text-text-muted hover:text-text"
                          >
                            <PlusIcon className="size-4" />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent side="right">New chat</TooltipContent>
                      </Tooltip>
                    </div>
                  </div>
                  {/* Folded with a grid-rows transition, so the list's height animates without measuring. */}
                  <div
                    id={listId}
                    inert={!open}
                    className={cn(
                      "grid transition-[grid-template-rows] duration-(--motion-base) ease-(--motion-easing)",
                      open ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
                    )}
                  >
                    <div className="flex min-h-0 flex-col overflow-hidden pb-1">
                      <ThreadTree
                        label={project.name}
                        threads={threads}
                        activeThreadId={dock.activeThreadId}
                        openThreadIds={dock.openThreadIds}
                      />
                    </div>
                  </div>
                </div>
              );
            })}
          </ThreadListScroller>
        )}
      </div>

      <div className="no-drag flex items-center gap-1 border-t border-border p-3">
        <Tooltip>
          <TooltipTrigger asChild>
            <div
              data-testid="server-status"
              className="flex min-w-0 flex-1 cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-xs text-text-muted hover:bg-surface"
            >
              <span className={cn("size-2 rounded-full", STATUS_DOT[app.status])} />
              {statusText(app)}
            </div>
          </TooltipTrigger>
          {info ? (
            <TooltipContent side="top" align="start">
              <span data-testid="server-status-details">
                {`${info.dataDir} · pid: ${info.pid} · started ${info.serverStartedAt}`}
              </span>
            </TooltipContent>
          ) : null}
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              data-testid="open-settings"
              variant="ghost"
              size="icon"
              aria-label="Settings"
              onClick={openSettings}
              className="size-8 shrink-0 text-text-muted"
            >
              <SettingsIcon className="size-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="top">Settings ⌘,</TooltipContent>
        </Tooltip>
      </div>
      </div>
    </aside>
  );
}
