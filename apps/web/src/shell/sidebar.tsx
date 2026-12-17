import type { ScheduledTask, Thread } from "@aftermath/contracts";
import {
  Fragment,
  type KeyboardEvent,
  type RefObject,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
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
  closeThreadPanels,
  openDraft,
  openScheduled,
  openThread,
  useDockState,
} from "@/dock/dock-store";
import { peekProjectHead } from "@/data/project-head";
import type { AppInfoState } from "@/rpc/use-app-info";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { RunIcon, RunLamp, type RunLampState, StatusGlyph, type StatusGlyphState } from "@/components/run-lamp";
import { StatusBadge } from "@/components/ui/status";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import {
  activityLamp,
  activityOf,
  activityText,
  chatHoverText,
  needsYouChats,
  nextNeedsYou,
  shortAgo,
} from "./sidebar-details";
import {
  AccountButton,
  AllProjectsHeader,
  BoardCard,
  FooterIcons,
  HeaderGitLine,
  NEW_CHAT_MENU_TRIGGER,
  NewChatButton,
  PanelSection,
  UsageBar,
} from "./sidebar-panel";
import {
  buildSidebarTree,
  childDeletable,
  childState,
  childSummary,
  collapsedLampOf,
  defaultExpanded,
  type SidebarNode,
  type TreeKey,
  treeKeyAction,
  type VisibleItem,
} from "./sidebar-tree";
import { pruneExpandedChoices, setExpandedChoice, useExpandedChoices } from "./sidebar-expanded";
import { SIDEBAR_REVEAL_EVENT, type SidebarRevealTarget } from "./sidebar-reveal";
import { useToasts } from "@/board/toast-store";
import { Icon } from "@/components/ui/icon";
import { isRemoteWindow, useIsHostOwner } from "@/remote/remote-config";
import { TOAST_RESERVE_CLASS } from "./toast-layout";
import { SIDEBAR_ID } from "@/side/ids";
import { useSideLayout } from "@/side/side-layout-store";
import { SubagentLines } from "./subagent-lines";
import { accordionOpen, openProjectAccordion, setProjectAccordion, useProjectAccordions } from "./project-accordions";
import {
  chatRecentItem,
  holdOrder,
  pinnedCount,
  recentChats,
  recentOrder,
  runningChats,
  scheduledRecentId,
  scheduledRecentItem,
  selectedBoardId,
  shortUntil,
  splitPinned,
} from "./sidebar-panel-words";
import { useScheduledLists } from "./global-lists";
import {
  PERSONAL_WORKSPACE,
  currentWorkspaceOf,
  projectsInWorkspace,
  selectWorkspace,
  useWorkspaceState,
} from "./workspace-store";
import { addLocalProject } from "./add-local-project";
import { ProjectContextMenu } from "./project-git-line";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/segmented-control";
import { parseSidebarTab, setSidebarTab, useSidebarTab } from "./sidebar-tab";

/** The open sidebar's width: the CSS variable the content is laid out with. */
const SIDEBAR_OPEN_WIDTH = "var(--sidebar-width)";

/**
 * A dock tab's "Reveal in sidebar": a project's (or one of its chats') reveal opens the project's
 * accordion under Projects, and a card chat's parent opens first. The tab follows the target: a
 * project's row is under Projects, a chat's row (the one the reveal focuses) under Recents.
 */
const onReveal = (e: Event): void => {
  const t = (e as CustomEvent<SidebarRevealTarget>).detail;
  if (t.kind !== "thread" && t.kind !== "project") return;
  openProjectAccordion(t.projectId);
  setSidebarTab(t.kind === "project" ? "projects" : "recents");
  if (t.kind === "thread" && t.parentThreadId !== undefined) setExpandedChoice(t.parentThreadId, true);
};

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

/**
 * UI 10: the minute clock the rows' relative times read. One interval for the whole sidebar,
 * started by the first row that reads it and stopped with the last.
 */
const MINUTE_MS = 60_000;
let minuteNow = Date.now();
const minuteListeners = new Set<() => void>();
let minuteTimer: ReturnType<typeof setInterval> | null = null;
const subscribeMinute = (l: () => void): (() => void) => {
  minuteListeners.add(l);
  if (minuteTimer === null) {
    minuteNow = Date.now();
    minuteTimer = setInterval(() => {
      minuteNow = Date.now();
      for (const fn of minuteListeners) fn();
    }, MINUTE_MS);
  }
  return () => {
    minuteListeners.delete(l);
    if (minuteListeners.size === 0 && minuteTimer !== null) {
      clearInterval(minuteTimer);
      minuteTimer = null;
    }
  };
};
const useMinuteNow = (): number => useSyncExternalStore(subscribeMinute, () => minuteNow);

/**
 * A chat row's time on its right (`5m`), drawn by `.am-row-time` from `data-time` so the row's
 * text stays its title. Hidden from assistive tech: the row's hover line says it in words.
 */
function RowTime({ iso, className }: { iso: string; className?: string }) {
  return <MetaTime text={shortAgo(iso, useMinuteNow())} className={className} />;
}

/** A scheduled row's next run on its right ("in 8h"), ticking like `RowTime`. */
function UntilTime({ at }: { at: number }) {
  return <MetaTime text={shortUntil(at, useMinuteNow())} />;
}

function MetaTime({ text, className }: { text: string; className?: string }) {
  if (text === "") return null;
  return (
    <span
      data-testid="thread-time"
      data-time={text}
      aria-hidden="true"
      className={cn("am-row-time shrink-0 font-mono text-ui-xs whitespace-nowrap text-text-muted tabular-nums", className)}
    />
  );
}

/**
 * Arrow keys across the whole list: project rows and every shown chat, in order. A tree moves
 * within itself first and lets the key through at its ends; this takes it on to the next
 * project (or back to the previous one). Rows in a folded project are inert and skipped.
 */
const NAV_ROW = "[data-nav-row]";
const moveAcrossRows = (e: KeyboardEvent<HTMLElement>): void => {
  if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const from = (e.target as HTMLElement).closest<HTMLElement>(NAV_ROW);
  if (from === null) return;
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>(NAV_ROW)].filter(
    (row) => row.closest("[inert],[hidden]") === null,
  );
  const at = rows.indexOf(from);
  const next = rows[e.key === "ArrowDown" ? at + 1 : at - 1];
  if (at < 0 || next === undefined) return;
  e.preventDefault();
  next.focus();
};

/**
 * A Recent row's leading glyph (Sidebar.dc.html `.st`): a spinner while it runs, needs-you while
 * it waits for the owner, a ringed cross when its card's run failed or its last turn ended on an
 * error without a reply (`lastTurnErrored`), else a hollow dot.
 */
const rowGlyph = (thread: Thread): StatusGlyphState =>
  thread.status === "running"
    ? "running"
    : thread.status === "awaiting-approval"
      ? "needs-you"
      : thread.lastTurnErrored === true || (thread.card !== undefined && childState(thread).failed)
        ? "failed"
        : "idle";

/** Tells Recent a row is held (its menu, rename or delete is open): the list keeps its order. */
type HoldRow = (id: string, held: boolean) => void;

const useHold = (id: string, held: boolean, hold: HoldRow): void => {
  useEffect(() => {
    if (!held) return;
    hold(id, true);
    return () => hold(id, false);
  }, [id, held, hold]);
};

/**
 * A row's muted meta on the right (Sidebar.dc.html `.sb-meta`, mono 11 px): a parent's card chat
 * count (and a lamp while one runs, folded), the pin, then the relative time. Hovering the row (or
 * its open menu) hides it and shows the menu in its place.
 */
function RowMeta({ thread, parent, menuOpen }: { thread: Thread; parent: ParentProps | undefined; menuOpen: boolean }) {
  return (
    <span
      className={cn(
        "flex shrink-0 items-center gap-1.5 font-mono text-ui-xs text-text-muted tabular-nums group-hover/thread:opacity-0",
        menuOpen && "opacity-0",
      )}
    >
      {parent === undefined ? null : (
        <span aria-hidden="true" className="flex items-center gap-1.5">
          {parent.collapsedLamp === null ? null : (
            <RunLamp
              state={parent.collapsedLamp}
              data-child-running={parent.collapsedLamp === "running" ? "true" : undefined}
              data-testid="thread-child-running"
            />
          )}
          <span data-testid="thread-child-count" data-thread-id={thread.id}>
            {parent.childCount}
          </span>
        </span>
      )}
      {thread.pinnedAt === undefined ? null : (
        <Icon name="pin" size="auto" data-testid="thread-pinned-icon" aria-label="Pinned" className="size-3.5" />
      )}
      <RowTime iso={thread.updatedAt} />
    </span>
  );
}

/**
 * A scheduled task in Recent (Sidebar.dc.html: "Nightly dependency check · in 8h"): a muted clock,
 * its title and when it runs next. It opens the Scheduled panel, where the task is edited.
 */
function ScheduledRow({ task, tree }: { task: ScheduledTask & { nextRunAt: number }; tree: TreeItemProps }) {
  return (
    <div className="group/thread relative ml-3">
      <button
        type="button"
        data-testid="recent-scheduled-row"
        data-task-id={task.id}
        data-tree-id={scheduledRecentId(task.id)}
        data-nav-row=""
        role="treeitem"
        aria-level={1}
        title={`${task.title}\nScheduled · ${task.words}`}
        tabIndex={tree.tabIndex}
        onKeyDown={tree.onKeyDown}
        onFocus={tree.onFocus}
        onClick={openScheduled}
        className={cn(
          "flex h-8 w-full items-center gap-2 truncate rounded-md pr-2 pl-2 text-left text-ui-base text-text hover:bg-surface",
          ROW_FOCUS,
        )}
      >
        <StatusGlyph state="scheduled" className="size-3.5" />
        <span className="min-w-0 flex-1 truncate">{task.title}</span>
        <UntilTime at={task.nextRunAt} />
      </button>
    </div>
  );
}

function ThreadRow({
  thread,
  active,
  open,
  tree,
  parent,
  subline,
  hold,
}: {
  thread: Thread;
  /** The thread of the single active panel. */
  active: boolean;
  /** Open in some panel. */
  open: boolean;
  tree: TreeItemProps;
  parent?: ParentProps;
  /** The row's second line, muted: its project's name (Recents mixes every project's chats). */
  subline?: string;
  hold: HoldRow;
}) {
  const [editing, setEditing] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  useHold(thread.id, menuOpen || editing || confirming, hold);
  const twoLine = subline !== undefined;
  /** Set by the menu's Rename: the menu must not take focus back from the input it opens. */
  const renaming = useRef(false);
  const pending = useRef(false);
  /** The row: a closed menu gives focus back here, never to its hidden trigger. */
  const rowRef = useRef<HTMLButtonElement | null>(null);
  const pinned = thread.pinnedAt !== undefined;
  const hoverText = chatHoverText(thread, useMinuteNow());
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
          "ml-3 h-8 w-[calc(100%-0.75rem)] rounded-md border bg-surface px-2 text-[13px] text-text outline-none focus:border-ring",
          invalid ? "border-danger" : "border-border",
        )}
      />
    );
  }
  return (
    <div className="group/thread relative ml-3 w-[calc(100%-0.75rem)]">
    <button
      ref={rowRef}
      type="button"
      // On the row itself, not its wrapper: the menu and dialog portals nest in the wrapper and
      // a right-click inside them would bubble up and reopen the menu.
      onContextMenu={(e) => {
        e.preventDefault();
        setMenuOpen(true);
      }}
      data-testid="thread-row"
      data-nav-row=""
      data-thread-id={thread.id}
      data-tree-id={thread.id}
      data-status={thread.status}
      data-pinned={pinned ? "true" : "false"}
      // The full title (truncated in the row), status, agent and last activity on hover.
      title={hoverText}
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
      // The options button beside the row is hidden from the tree (`opensMenu`): the row says
      // it has a menu, and how to open it.
      aria-haspopup="menu"
      aria-keyshortcuts={MENU_KEYS}
      onKeyDown={(e) => (opensMenu(e) ? openMenuFromKey(e, setMenuOpen) : tree.onKeyDown(e))}
      onFocus={tree.onFocus}
      onClick={(e) =>
        openThread(thread.id, thread.projectId, e.metaKey ? { split: true } : undefined)
      }
      onDoubleClick={() => setEditing(true)}
      className={cn(
        // Owner ref 2026-12-15: two lines, the title over its project, 10 px above and below.
        "flex w-full gap-2 truncate rounded-md pr-2 pl-2 text-left text-[13px] text-text hover:bg-surface",
        twoLine ? "items-start py-2.5" : "h-8 items-center",
        ROW_FOCUS,
        // Room for the caret on the left.
        parent !== undefined && "pl-6",
        active ? "bg-selected-row hover:bg-transparent" : open && "bg-surface/50",
        menuOpen && !active && "bg-surface",
      )}
    >
      {/* A fixed slot: spinner, needs-you, failed or a hollow dot, so every title lines up. */}
      <StatusGlyph state={rowGlyph(thread)} className={cn("size-3.5", twoLine && "mt-px")} />
      {thread.scheduledTask !== undefined ? (
        <span
          data-testid="thread-scheduled-glyph"
          title={`Opened by scheduled task “${thread.scheduledTask.title}”${thread.unattended === true ? " (unattended)" : ""}`}
          aria-label="Opened by a scheduled task"
          className="shrink-0 text-text-muted"
        >
          <Icon name="alarm" size="sm" aria-hidden="true" />
        </span>
      ) : null}
      {thread.origin === "terminal" ? (
        <span data-testid="thread-terminal-glyph" title="Imported from terminal" aria-label="Imported from terminal" className="shrink-0 text-text-muted">
          <Icon name="terminal" size="sm" aria-hidden="true" />
        </span>
      ) : null}
      {thread.worktree !== undefined ? (
        <span
          data-testid="thread-worktree-glyph"
          title={thread.worktree.branch}
          aria-label={`Worktree branch ${thread.worktree.branch}`}
          className="shrink-0 text-text-muted"
        >
          {thread.worktree.origin === "chat" ? (
            // Phase 10 T12: a worktree chat (not a card's thread) carries its own marker.
            <Icon name="branch" size="sm" data-testid="sidebar-thread-worktree-icon" aria-hidden="true" />
          ) : (
            <Icon name="branch" size="sm" aria-hidden="true" />
          )}
        </span>
      ) : null}
      {twoLine ? (
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex min-w-0 items-center gap-2">
            <span data-testid="thread-row-title" title={thread.title} className="min-w-0 flex-1 truncate">
              {thread.title}
            </span>
            <RowMeta thread={thread} parent={parent} menuOpen={menuOpen} />
          </span>
          <span data-testid="thread-row-project" className="truncate text-ui-sm text-text-muted">
            {subline}
          </span>
        </span>
      ) : (
        <>
          <span data-testid="thread-row-title" title={thread.title} className="min-w-0 flex-1 truncate">
            {thread.title}
          </span>
          <RowMeta thread={thread} parent={parent} menuOpen={menuOpen} />
        </>
      )}
    </button>
      {parent === undefined ? null : (
        <>
          {/* Out of the tab order: the arrow keys open and close from the row itself. */}
          <button
            type="button"
            data-testid="thread-caret"
            data-thread-id={thread.id}
            tabIndex={-1}
            // The row's own aria-expanded and arrow keys do this; a tree holds only its items.
            aria-hidden="true"
            aria-label={parent.expanded ? "Hide card chats" : "Show card chats"}
            aria-controls={parent.groupId}
            onClick={() => setExpandedChoice(thread.id, !parent.expanded)}
            // On the first line (16 px down), so a two-line running row keeps it beside its title.
            className="absolute top-1.5 left-0.5 flex size-5 items-center justify-center rounded text-text-muted hover:text-text"
          >
            <Icon
              name="chevronRight"
              size="auto"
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
        </>
      )}
      {/* Non-modal on purpose (the primitive default): see dropdown-menu.tsx. */}
      <DropdownMenu modal={false} open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            data-testid="thread-menu"
            data-thread-id={thread.id}
            variant="ghost"
            size="icon"
            // The row opens this menu from the keyboard (`opensMenu`); see there.
            tabIndex={-1}
            aria-hidden="true"
            aria-label={`Chat options for ${thread.title}`}
            // Over the meta, on the first line: hovering swaps the time (and pin) for the menu.
            className={cn(
              "absolute top-1 right-1 size-6 text-text-muted opacity-0 hover:text-text group-hover/thread:opacity-100 focus-visible:opacity-100",
              menuOpen && "opacity-100",
            )}
          >
            <Icon name="more" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          side="right"
          onCloseAutoFocus={(e) => {
            // Never back to the trigger: it is hidden and out of the tree (`opensMenu`), so the
            // arrows would stop moving through the rows. Rename keeps its input's focus.
            e.preventDefault();
            if (renaming.current) {
              renaming.current = false;
              return;
            }
            rowRef.current?.focus();
          }}
        >
          <OpenItems thread={thread} />
          <DropdownMenuSeparator />
          <DropdownMenuItem data-testid="thread-menu-pin" onSelect={() => void setPinned(thread.id, !pinned)}>
            <Icon name={pinned ? "unpin" : "pin"} />
            {pinned ? "Unpin" : "Pin"}
          </DropdownMenuItem>
          <DropdownMenuItem
            data-testid="thread-menu-rename"
            onSelect={() => {
              renaming.current = true;
              setEditing(true);
            }}
          >
            <Icon name="rename" />
            Rename
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            data-testid="thread-menu-delete"
            variant="destructive"
            onSelect={() => setConfirming(true)}
          >
            <Icon name="delete" />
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

/**
 * A card's chat under the chat that made it: indented, smaller and muted. It tells the board
 * card's story: the board's lamp on the left, the title, and the board's words on the right
 * (`Reviewing`, `Test error`, `Queued #2`; the column, quietly, with no badge). No Pin and no Rename; Delete only while the board would accept it (Backlog, To do,
 * Done), so the menu never offers what the server refuses with `ThreadOnActiveCard`.
 */
function ChildRow({
  thread,
  active,
  open,
  tree,
  posInSet,
  setSize,
  hold,
}: {
  thread: Thread;
  active: boolean;
  open: boolean;
  tree: TreeItemProps;
  posInSet: number;
  setSize: number;
  hold: HoldRow;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  useHold(thread.id, menuOpen || confirming, hold);
  const state = childState(thread);
  const deletable = childDeletable(thread);
  const title = thread.card?.title ?? thread.title;
  /** The row: a closed menu gives focus back here, never to its hidden trigger. */
  const rowRef = useRef<HTMLButtonElement | null>(null);
  return (
    <div className="group/thread relative mt-0.5 ml-7 w-[calc(100%-1.75rem)]">
      <button
        ref={rowRef}
        type="button"
        onContextMenu={(e) => {
          e.preventDefault();
          if (deletable) setMenuOpen(true);
        }}
        data-testid="thread-row"
        data-nav-row=""
        data-thread-id={thread.id}
        data-tree-id={thread.id}
        data-parent-id={thread.parentThreadId ?? undefined}
        data-child-status={state.key}
        data-badge={state.badge ?? undefined}
        data-status={thread.status}
        data-pinned="false"
        aria-current={active ? "true" : undefined}
        data-open={open ? "true" : "false"}
        role="treeitem"
        aria-level={2}
        aria-posinset={posInSet}
        aria-setsize={setSize}
        aria-describedby={thread.subagents !== undefined ? `thread-subagents-${thread.id}-summary` : undefined}
        title={state.tooltip}
        tabIndex={tree.tabIndex}
        aria-haspopup={deletable ? "menu" : undefined}
        aria-keyshortcuts={deletable ? MENU_KEYS : undefined}
        onKeyDown={(e) => (opensMenu(e) ? openMenuFromKey(e, setMenuOpen) : tree.onKeyDown(e))}
        onFocus={tree.onFocus}
        onClick={(e) =>
          openThread(thread.id, thread.projectId, e.metaKey ? { split: true } : undefined)
        }
        className={cn(
          "flex h-7.5 w-full items-center gap-2 rounded-md pl-2 text-left text-[13px] text-text-muted hover:bg-surface hover:text-text",
          ROW_FOCUS,
          // The status word holds the menu's place at rest; the menu takes it on hover.
          deletable && state.text === "" ? "pr-8" : "pr-2",
          active ? "bg-selected-row text-text hover:bg-transparent" : open && "bg-surface/50",
          menuOpen && !active && "bg-surface text-text",
        )}
      >
        {/* A fixed slot: a quiet child draws no icon, and its title still lines up. */}
        <span className="flex w-icon-sm shrink-0 justify-center">
          {state.done ? (
            <RunIcon state="done" aria-hidden="true" data-testid="thread-child-done" />
          ) : (
            <RunIcon state={state.lamp} aria-hidden="true" />
          )}
        </span>
        {thread.card?.key !== undefined ? (
          <span data-testid="thread-row-card-key" className="shrink-0 font-mono text-ui-xs text-text-muted">
            {thread.card.key}
          </span>
        ) : null}
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {state.text === "" ? null : (
          <span
            data-testid="thread-child-status"
            className={cn(
              "min-w-6 shrink-0 text-right text-[11px] whitespace-nowrap tabular-nums",
              state.failed ? "text-danger" : "text-text-muted",
              // The menu button takes this place on hover (or while it is open or focused).
              deletable &&
                "group-hover/thread:invisible group-has-[[data-testid=thread-menu]:focus-visible]/thread:invisible",
              deletable && menuOpen && "invisible",
            )}
          >
            {state.text}
          </span>
        )}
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
                // The row opens this menu from the keyboard (`opensMenu`); see there.
                tabIndex={-1}
                aria-hidden="true"
                aria-label={`Chat options for ${title}`}
                className={cn(
                  "absolute top-1/2 right-1 size-6 -translate-y-1/2 text-text-muted opacity-0 hover:text-text group-hover/thread:opacity-100 focus-visible:opacity-100",
                  menuOpen && "opacity-100",
                )}
              >
                <Icon name="more" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              side="right"
              onCloseAutoFocus={(e) => {
                // Never back to the hidden trigger (`opensMenu`): back to the row.
                e.preventDefault();
                rowRef.current?.focus();
              }}
            >
              <OpenItems thread={thread} />
              <DropdownMenuSeparator />
              <DropdownMenuItem
                data-testid="thread-menu-delete"
                variant="destructive"
                onSelect={() => setConfirming(true)}
              >
                <Icon name="delete" />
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

/**
 * The chat menus' first group, as the dock tab menu leads with what the tab does: Open, and Open
 * in a split (what ⌘-click on the row does, its keys on the right like the tab menu's).
 */
function OpenItems({ thread }: { thread: Thread }) {
  return (
    <>
      <DropdownMenuItem data-testid="thread-menu-open" onSelect={() => openThread(thread.id, thread.projectId)}>
        <Icon name="chat" />
        Open
      </DropdownMenuItem>
      <DropdownMenuItem
        data-testid="thread-menu-split"
        onSelect={() => openThread(thread.id, thread.projectId, { split: true })}
      >
        <Icon name="splitRight" />
        Open in a split
        <DropdownMenuShortcut>
          <KbdGroup>
            <Kbd>⌘</Kbd>
            <Kbd>Click</Kbd>
          </KbdGroup>
        </DropdownMenuShortcut>
      </DropdownMenuItem>
    </>
  );
}

/** `aria-keyshortcuts` of a row with a menu: the keys `opensMenu` takes. */
const MENU_KEYS = "Shift+F10 ContextMenu";
/**
 * The context-menu key (or Shift+F10) on a row opens its chat options. The options button beside
 * the row is out of the tab order and hidden from the accessibility tree: a tree's rows may hold
 * only tree items and groups (axe `aria-required-children`, the UI audit), so the row itself is the
 * keyboard's (and a screen reader's) way to the menu, as a right-click is the mouse's.
 */
const opensMenu = (e: { readonly key: string; readonly shiftKey: boolean }): boolean =>
  e.key === "ContextMenu" || (e.shiftKey && e.key === "F10");
const openMenuFromKey = (e: { preventDefault: () => void }, open: (on: boolean) => void): void => {
  e.preventDefault();
  open(true);
};

const TREE_KEYS: ReadonlySet<string> = new Set<TreeKey>(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"]);

/** A scheduled task Recent shows: one with a next run. */
type UpcomingTask = ScheduledTask & { nextRunAt: number };

/** One Recent row: a chat with its card chats, or a scheduled task. */
type RecentEntry =
  | { readonly kind: "chat"; readonly id: string; readonly node: SidebarNode }
  | { readonly kind: "scheduled"; readonly id: string; readonly task: UpcomingTask };

/**
 * Recent's order, held still while the pointer is on the list or a row's menu, rename or delete is
 * open (owner 2026-12-14: no row jumps under the pointer). Native pointer events on purpose: a row's
 * menu is a React portal, and React's enter/leave would count the pointer on the menu as on the list.
 */
function useRecentOrder(entries: ReadonlyArray<RecentEntry>, ref: RefObject<HTMLDivElement | null>) {
  const [hovered, setHovered] = useState(false);
  const [held, setHeld] = useState<ReadonlySet<string>>(() => new Set());
  const hold = useCallback<HoldRow>(
    (id, on) =>
      setHeld((prev) => {
        if (prev.has(id) === on) return prev;
        const next = new Set(prev);
        if (on) next.add(id);
        else next.delete(id);
        return next;
      }),
    [],
  );
  useEffect(() => {
    const el = ref.current;
    if (el === null) return;
    const enter = () => setHovered(true);
    const leave = () => setHovered(false);
    el.addEventListener("pointerenter", enter);
    el.addEventListener("pointerleave", leave);
    return () => {
      el.removeEventListener("pointerenter", enter);
      el.removeEventListener("pointerleave", leave);
    };
  }, [ref]);
  const sorted = useMemo(
    () =>
      recentOrder(
        entries.map((e) => (e.kind === "chat" ? chatRecentItem(e.node.thread, e.node.children) : scheduledRecentItem(e.task))),
      ),
    [entries],
  );
  const shown = useRef<ReadonlyArray<string>>(sorted);
  const order = hovered || held.size > 0 ? holdOrder(shown.current, sorted) : sorted;
  useLayoutEffect(() => {
    shown.current = order;
  });
  const byId = new Map(entries.map((e) => [e.id, e]));
  return { ordered: order.map((id) => byId.get(id)).filter((e) => e !== undefined), hold };
}

/**
 * Recent (owner 2026-12-14: the panel's one list) as a WAI-ARIA tree: running chats first, then
 * pinned ones, then the rest by their latest activity (`recentOrder`), with scheduled tasks that
 * have a next run among them (Sidebar.dc.html); each card chat under the chat that made it. One
 * row is the tab stop (the last focused, else the active chat, else the first); the arrow keys move
 * and fold as `treeKeyAction` says. A parent follows the owner's last choice, else opens while a
 * child runs or waits for approval.
 */
function RecentTree({
  label = "Recent",
  threads,
  scheduled,
  projectNames,
  activeThreadId,
  openThreadIds,
}: {
  /** The tree's name: "Recent", or "Pinned" for the pinned chats' own list above it. */
  label?: string;
  threads: ReadonlyArray<Thread>;
  scheduled: ReadonlyArray<UpcomingTask>;
  /** Each row's second line: its project's name. `null` draws one-line rows. */
  projectNames: ReadonlyMap<string, string> | null;
  activeThreadId: string | null | undefined;
  openThreadIds: ReadonlySet<string>;
}) {
  const nodes = useMemo(() => buildSidebarTree(threads), [threads]);
  const entries = useMemo<ReadonlyArray<RecentEntry>>(
    () => [
      ...nodes.map((node): RecentEntry => ({ kind: "chat", id: node.thread.id, node })),
      ...scheduled.map((task): RecentEntry => ({ kind: "scheduled", id: scheduledRecentId(task.id), task })),
    ],
    [nodes, scheduled],
  );
  const choices = useExpandedChoices();
  const [focusId, setFocusId] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const { ordered, hold } = useRecentOrder(entries, ref);
  const expandedOf = (node: SidebarNode): boolean =>
    node.children.length > 0 && (choices[node.thread.id] ?? defaultExpanded(node.children));
  const items: VisibleItem[] = [];
  for (const entry of ordered) {
    if (entry.kind === "scheduled") {
      items.push({ id: entry.id, parentId: null, expandable: false, expanded: false });
      continue;
    }
    const { node } = entry;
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
      const action = treeKeyAction(items, id, e.key as TreeKey);
      // At the tree's ends Up and Down go on to the projects around it (`moveAcrossRows`).
      if (action === null && (e.key === "ArrowDown" || e.key === "ArrowUp")) return;
      e.preventDefault();
      if (action === null) return;
      if ("toggle" in action) {
        setExpandedChoice(action.toggle, action.expanded);
        return;
      }
      setFocusId(action.focus);
      ref.current
        ?.querySelector<HTMLElement>(`[role="treeitem"][data-tree-id="${CSS.escape(action.focus)}"]`)
        ?.focus();
    },
  });
  return (
    <div ref={ref} role="tree" aria-label={label} data-testid="thread-tree" className="flex flex-col gap-0.5">
      {ordered.map((entry) => {
        if (entry.kind === "scheduled") return <ScheduledRow key={entry.id} task={entry.task} tree={treeItem(entry.id)} />;
        const { thread, children } = entry.node;
        const expanded = expandedOf(entry.node);
        const groupId = `thread-children-${thread.id}`;
        const states = children.map(childState);
        const collapsedLamp: RunLampState | null = expanded ? null : collapsedLampOf(states);
        const projectName = projectNames?.get(thread.projectId);
        const subline = projectName === undefined || projectName === "" ? undefined : projectName;
        return (
          <div key={thread.id} className="flex flex-col">
            <ThreadRow
              thread={thread}
              active={activeThreadId === thread.id}
              open={openThreadIds.has(thread.id)}
              tree={treeItem(thread.id)}
              hold={hold}
              {...(subline === undefined ? {} : { subline })}
              {...(children.length === 0
                ? {}
                : {
                    parent: {
                      childCount: children.length,
                      expanded,
                      groupId,
                      collapsedLamp,
                      summary: childSummary(states),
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
                        hold={hold}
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
      <Icon name="branch" size="auto" />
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
function ThreadListScroller({ children, testId = "sidebar-list" }: { children: ReactNode; testId?: string }) {
  const toastShowing = useToasts().shown.length > 0;
  return (
    <div
      data-testid={testId}
      onKeyDown={moveAcrossRows}
      className={cn("no-drag mt-2 flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto", toastShowing && TOAST_RESERVE_CLASS)}
    >
      {children}
    </div>
  );
}

/**
 * UI 10: the chats waiting for the owner, beside "Recent": a button that opens the next one, every
 * press walks on. Nothing while none waits. (No running count: running chats sit on top of Recent
 * with their spinners, and All projects' header counts them.)
 */
function ActivitySummary({
  projects,
  activeThreadId,
}: {
  projects: ReadonlyArray<{ readonly threads: ReadonlyArray<Thread> }>;
  activeThreadId: string | null | undefined;
}) {
  const waiting = needsYouChats(projects);
  if (waiting.length === 0) return null;
  return (
    <div data-testid="sidebar-activity" className="flex items-center gap-1">
      {waiting.length === 0 ? null : (
        <Tooltip>
          <TooltipTrigger asChild>
            {/* The badge is the button: one target, the shared status look (as the Usage chip). */}
            <button
              type="button"
              data-testid="sidebar-needs-you"
              data-count={waiting.length}
              aria-label={`${waiting.length} waiting for you: open the next`}
              onClick={() => {
                const next = nextNeedsYou(waiting, activeThreadId);
                if (next !== undefined) openThread(next.id, next.projectId);
              }}
              // 24 px tall around the 20 px badge: the hit-target floor (the audit's rule).
              className={cn("flex h-6 items-center rounded-full", ROW_FOCUS)}
            >
              <StatusBadge tone="waiting" className="tabular-nums hover:border-status-waiting">
                <Icon name="warning" weight="fill" />
                {`${waiting.length} Needs you`}
              </StatusBadge>
            </button>
          </TooltipTrigger>
          <TooltipContent side="right">Open the next chat waiting for you</TooltipContent>
        </Tooltip>
      )}
    </div>
  );
}

/** Every shown project's scheduled tasks that have a next run (none for a non-owner). */
const upcomingTasks = (
  lists: ReadonlyMap<string, { readonly items: ReadonlyArray<ScheduledTask> | null }>,
  owner: boolean,
): ReadonlyArray<UpcomingTask> => {
  if (!owner) return [];
  const out: UpcomingTask[] = [];
  for (const { items } of lists.values()) for (const t of items ?? []) if (t.nextRunAt !== null) out.push(t as UpcomingTask);
  return out;
};

const NO_UPCOMING: ReadonlyArray<UpcomingTask> = [];

/** + beside "Projects": add a project (the same action as the empty state's button). */
function AddProjectButton() {
  return (
    <Button
      data-testid="add-project"
      variant="ghost"
      size="icon"
      aria-label="Add project"
      onClick={() => addLocalProject()}
      className="no-drag size-6 text-text-muted"
    >
      <Icon name="add" />
    </Button>
  );
}

/**
 * One project under Projects (Sidebar.dc.html, owner 2026-12-15: projects live only here, the
 * rail has no project tiles). A 34 px row: the caret, the name (500), then, open, the project's git
 * line (its Source Control entry), closed, "N running". A busy project shows its running state on
 * the row (the status icon the rail's tile used to carry). Open, its chats follow as 30 px rows
 * indented to 28 px. Right-click (or Shift+F10) opens the project's menu: Board, New chat,
 * Source Control.
 */
function ProjectAccordion({
  projectId,
  name,
  path,
  threads,
  open,
  activeThreadId,
}: {
  projectId: string;
  name: string;
  path: string;
  threads: ReadonlyArray<Thread>;
  open: boolean;
  activeThreadId: string | null | undefined;
}) {
  const activity = activityOf(threads);
  const lamp = activityLamp(activity);
  const running = threads.filter((t) => !t.hidden && t.status === "running").length;
  const chats = useMemo(() => buildSidebarTree(threads).map((n) => n.thread), [threads]);
  const groupId = `sidebar-project-chats-${projectId}`;
  return (
    <div
      role="group"
      aria-label={name}
      data-testid="sidebar-project"
      data-project-id={projectId}
      data-project-name={name}
      data-open={open ? "true" : "false"}
      className="flex flex-col gap-px"
    >
      <ProjectContextMenu projectId={projectId}>
        <div
          data-testid="sidebar-project-header"
          data-project-id={projectId}
          className="flex h-8.5 min-w-0 items-center gap-1 rounded-md pr-1 hover:bg-surface"
        >
          <button
            type="button"
            data-testid="sidebar-project-toggle"
            data-nav-row=""
            aria-expanded={open}
            aria-controls={groupId}
            aria-label={lamp === "idle" ? name : `${name}, ${activityText(activity)}`}
            title={`${name}\n${path}`}
            onClick={() => setProjectAccordion(projectId, !open)}
            className={cn("flex h-full min-w-0 flex-1 items-center gap-2 rounded-md pl-2 text-left text-ui-base text-text", ROW_FOCUS)}
          >
            <Icon name={open ? "chevronDown" : "chevronRight"} size="sm" className="shrink-0 text-text-muted" />
            <span data-testid="sidebar-project-name" className="min-w-0 flex-1 truncate font-medium">
              {name}
            </span>
            {lamp === "idle" ? null : (
              <RunIcon data-testid="sidebar-project-activity" data-state={lamp} state={lamp} aria-hidden="true" className="shrink-0" />
            )}
            {open || running === 0 ? null : (
              <span data-testid="sidebar-project-running" className="shrink-0 pr-1 font-mono text-ui-xs text-text-muted tabular-nums">
                {`${running} running`}
              </span>
            )}
          </button>
          {open ? <HeaderGitLine projectId={projectId} projectName={name} className="shrink truncate" /> : null}
        </div>
      </ProjectContextMenu>
      {open ? (
        <div id={groupId} role="group" data-testid="sidebar-project-chats" className="flex flex-col gap-px">
          {chats.map((thread) => (
            <button
              key={thread.id}
              type="button"
              data-testid="sidebar-project-chat"
              data-nav-row=""
              data-thread-id={thread.id}
              aria-current={activeThreadId === thread.id ? "true" : undefined}
              title={thread.title}
              onClick={(e) => openThread(thread.id, thread.projectId, e.metaKey ? { split: true } : undefined)}
              className={cn(
                "flex h-7.5 w-full min-w-0 items-center gap-2 rounded-md pr-2 pl-7 text-left text-ui-base text-text hover:bg-surface",
                activeThreadId === thread.id && "bg-selected-row hover:bg-transparent",
                ROW_FOCUS,
              )}
            >
              <StatusGlyph state={rowGlyph(thread)} className="size-3.5" />
              <span className="min-w-0 flex-1 truncate">{thread.title}</span>
              <RowTime iso={thread.updatedAt} className="shrink-0" />
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function Sidebar({ app }: { app: AppInfoState }) {
  const { info } = app;
  const workspace = useWorkspace();
  const dock = useDockState();
  // The signed-in account is the owner's window's only (a grantee sees the selected account).
  const hostOwner = useIsHostOwner();
  const error = useSidebarError();
  const { leftOpen } = useSideLayout();
  const allProjects = workspace?.projects ?? [];
  // The current workspace's boards, every one of them (Workspaces: Personal and organizations).
  // The rail picks no project any more (owner 2026-12-15): projects are the panel's accordions.
  const workspaces = useWorkspaceState();
  const currentWorkspace = currentWorkspaceOf(workspaces);
  const projects = projectsInWorkspace(allProjects, workspaces, currentWorkspace.id);
  const accordions = useProjectAccordions();
  const tab = useSidebarTab();
  useEffect(() => {
    window.addEventListener(SIDEBAR_REVEAL_EVENT, onReveal);
    return () => window.removeEventListener(SIDEBAR_REVEAL_EVENT, onReveal);
  }, []);
  // Reveal in sidebar on a board's tab: the Board card names that board (not the active panel's
  // project) while the same panel stays in front, so the card that lights up is the revealed one.
  const [revealedBoard, setRevealedBoard] = useState<{ readonly projectId: string; readonly activeAt: string | null } | null>(null);
  useEffect(() => {
    const onBoardReveal = (e: Event): void => {
      const t = (e as CustomEvent<SidebarRevealTarget>).detail;
      if (t.kind === "board") setRevealedBoard({ projectId: t.projectId, activeAt: activeProjectId() });
    };
    window.addEventListener(SIDEBAR_REVEAL_EVENT, onBoardReveal);
    return () => window.removeEventListener(SIDEBAR_REVEAL_EVENT, onBoardReveal);
  }, []);
  // Fold choices of deleted parent chats leave storage once the workspace is loaded, and again
  // whenever its thread list changes; never before the first load (an empty list is not "none").
  useEffect(() => {
    if (workspace === null) return;
    pruneExpandedChoices(new Set(workspace.projects.flatMap(({ threads }) => threads.map((thread) => thread.id))));
  }, [workspace]);
  /** A draft in the active (else first) project; `worktree` opens it with the toggle on (T12). */
  // UI v2: the panel is about the active project (the dock's), else the first one.
  const activeId = activeProjectId();
  const current = projects.find(({ project }) => project.id === activeId) ?? projects[0];
  // The Board card's board: the active panel's project, else the panel's own (Sidebar.dc.html).
  // A board revealed from its dock tab names the card until another panel comes to the front.
  const boardId = selectedBoardId(
    projects.map(({ project }) => project.id),
    activeId,
    current?.project.id,
    revealedBoard !== null && revealedBoard.activeAt === activeId ? revealedBoard.projectId : null,
  );
  const runningCount = runningChats(projects).length;
  // Pinned chats (with their card chats) get their own list above Recents (Sidebar.dc.html).
  const { pinned, recent } = useMemo(() => splitPinned(recentChats(projects)), [projects]);
  const projectNames = useMemo(() => new Map(projects.map(({ project }) => [project.id, project.name])), [projects]);
  // Scheduled tasks with a next run sit in Recent too (Sidebar.dc.html); the host owner's only,
  // as the rail's Scheduled entry (its RPC is owner-only).
  const scheduledLists = useScheduledLists(
    projects.map(({ project }) => project.id),
    hostOwner,
  );
  const upcoming = useMemo(() => upcomingTasks(scheduledLists, hostOwner), [scheduledLists, hostOwner]);
  const newChat = (worktree: boolean) => {
    const projectId = current?.project.id;
    if (projectId === undefined) addLocalProject(true);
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
      {/*
        Merged with the rail (Sidebar.dc.html `merged`): no inner box, the panel lies on the sidebar
        card's one fill (app.tsx). The top chrome is the card's top row (--sidebar-top-row), as the
        rail's: the traffic lights and the sidebar toggle sit in it.
      */}
      <div className="flex h-full w-(--sidebar-width) flex-col">
      <div className="drag-region h-(--sidebar-top-row) shrink-0" />
      <section
        data-testid="sidebar-panel"
        data-view="all"
        aria-label={currentWorkspace.name}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
      {/* UI v2: the workspace, the Board card and New chat on top. */}
      <div data-testid="sidebar-panel-top" className="no-drag flex flex-col gap-2.5 px-3 pt-3.5">
        <AllProjectsHeader name={currentWorkspace.name} projects={projects.length} running={runningCount} />
        {/* The Board card: the way to every board of the workspace, in both views. */}
        {boardId === null ? null : <BoardCard boards={projects} selectedId={boardId} />}
        <NewChatButton
          onClick={() => newChat(false)}
          menu={
            // Non-modal on purpose (the primitive default): see dropdown-menu.tsx.
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <button type="button" data-testid="new-chat-menu" aria-label="New chat options" className={NEW_CHAT_MENU_TRIGGER}>
                  <Icon name="chevronDown" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem data-testid="new-chat-plain" onSelect={() => newChat(false)}>
                  <Icon name="compose" size="auto" />
                  New chat
                </DropdownMenuItem>
                <NewChatWorktreeItem projectId={current?.project.id} onSelect={() => newChat(true)} />
              </DropdownMenuContent>
            </DropdownMenu>
          }
        />
      </div>
      {/* The same 8 px gutter as the rows above, so marks and names line up down the column. */}
      {/* With the list's own 8 px: 20 px from New chat to the first row (Sidebar.dc.html). */}
      <div className="mt-3 flex min-h-0 flex-1 flex-col px-2">
        {error ? (
          <div data-testid="sidebar-error" className="mt-2 text-xs text-danger">
            {error}
          </div>
        ) : null}
        {projects.length === 0 && currentWorkspace.organization ? (
          <div
            data-testid="projects-empty"
            data-workspace-id={currentWorkspace.id}
            className="no-drag mt-2 flex flex-col items-start gap-2"
          >
            <div className="text-sm text-text-muted">No shared boards in {currentWorkspace.name} yet</div>
            {/* A local board lives in Personal; sharing one moves it here. */}
            <Button
              data-testid="projects-empty-personal"
              variant="secondary"
              onClick={() => {
                selectWorkspace(PERSONAL_WORKSPACE.id);
              }}
              className="h-8 gap-2 px-3 text-ui-sm"
            >
              Go to Personal
            </Button>
          </div>
        ) : projects.length === 0 ? (
          <div className="flex flex-col">
            <PanelSection title="Projects">
              <AddProjectButton />
            </PanelSection>
            <div data-testid="projects-empty" className="no-drag mt-2 flex flex-col items-start gap-2">
              <div className="flex items-center gap-2 text-sm text-text-muted">
                <Icon name="folder" />
                No projects yet
              </div>
              {/* The empty state says what to do next (manual finding m01): the same action as the + above. */}
              <Button
                data-testid="projects-empty-add"
                variant="secondary"
                onClick={() => addLocalProject()}
                className="h-8 gap-2 px-3 text-[13px]"
              >
                <Icon name="add" />
                Add a project
              </Button>
            </div>
          </div>
        ) : (
          // Owner ref 2026-12-15: two tabs, Recents and Projects, the chosen one remembered. Both
          // panels stay mounted (the other one `hidden`), so folds, focus and order survive a switch.
          <Tabs
            value={tab}
            onValueChange={(v) => setSidebarTab(parseSidebarTab(v))}
            data-testid="sidebar-tabs"
            data-tab={tab}
            className="flex min-h-0 flex-1 flex-col gap-0"
          >
            <TabsList aria-label="Sidebar view" className="h-9 w-full rounded-lg">
              <TabsTrigger value="recents" data-testid="sidebar-tab-recents" className="h-8">
                <Icon name="clock" aria-hidden="true" />
                Recents
              </TabsTrigger>
              <TabsTrigger value="projects" data-testid="sidebar-tab-projects" className="h-8">
                <Icon name="folder" aria-hidden="true" />
                Projects
              </TabsTrigger>
            </TabsList>
            <TabsContent
              value="recents"
              forceMount
              hidden={tab !== "recents"}
              data-testid="sidebar-tab-panel-recents"
              className="mt-0 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden"
            >
              <ThreadListScroller>
                {pinned.length === 0 ? null : (
                  <section data-testid="sidebar-pinned" aria-label="Pinned" className="mb-5 flex flex-col gap-0.5">
                    <PanelSection title="Pinned" count={pinnedCount(pinned)} testId="sidebar-pinned-header" />
                    <RecentTree
                      label="Pinned"
                      threads={pinned}
                      scheduled={NO_UPCOMING}
                      projectNames={projectNames}
                      activeThreadId={dock.activeThreadId}
                      openThreadIds={dock.openThreadIds}
                    />
                  </section>
                )}
                <PanelSection title="Recents" testId="sidebar-recent">
                  <ActivitySummary projects={projects} activeThreadId={dock.activeThreadId} />
                </PanelSection>
                {/* Every project's chats mixed, newest first; each row names its project. */}
                <RecentTree
                  threads={recent}
                  scheduled={upcoming}
                  projectNames={projectNames}
                  activeThreadId={dock.activeThreadId}
                  openThreadIds={dock.openThreadIds}
                />
              </ThreadListScroller>
            </TabsContent>
            <TabsContent
              value="projects"
              forceMount
              hidden={tab !== "projects"}
              data-testid="sidebar-tab-panel-projects"
              className="mt-0 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden"
            >
              <ThreadListScroller testId="sidebar-projects-list">
                {/* One accordion per board of the workspace, "+" adds one. No landmark name of its
                    own: the rail is the "Projects" landmark (axe landmark-unique, AFT-577). */}
                <section data-testid="sidebar-projects" className="flex flex-col gap-0.5">
                  <PanelSection title="Projects" testId="sidebar-projects-header">
                    <AddProjectButton />
                  </PanelSection>
                  {projects.map(({ project, threads }) => (
                    <ProjectAccordion
                      key={project.id}
                      projectId={project.id}
                      name={project.name}
                      path={project.path}
                      threads={threads}
                      open={accordionOpen(accordions, project.id, current?.project.id)}
                      activeThreadId={dock.activeThreadId}
                    />
                  ))}
                </section>
              </ThreadListScroller>
            </TabsContent>
          </Tabs>
        )}
      </div>

      {/* UI v2: the 5-hour bar, then the account with Pull requests and Docs beside it. */}
      <div data-testid="sidebar-footer" className="no-drag flex flex-col gap-3 border-t border-border p-3">
        <UsageBar />
        <div className="flex items-center gap-0.5">
          <AccountButton app={app} owner={hostOwner && !isRemoteWindow()} />
          <span className="flex-1" />
          <FooterIcons owner={hostOwner} />
        </div>
      </div>
      </section>
      </div>
    </aside>
  );
}
