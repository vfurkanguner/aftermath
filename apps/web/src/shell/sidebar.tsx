import { isGeneralProject, type Thread } from "@aftermath/contracts";
import {
  Fragment,
  memo,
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
  openPlugins,
  openScheduled,
  openSkills,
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
import { RunIcon, type RunLampState, StatusGlyph, type StatusGlyphState } from "@/components/run-lamp";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import {
  activityLamp,
  activityOf,
  activityText,
  chatHoverText,
  shortAgo,
} from "./sidebar-details";
import {
  AccountButton,
  BoardCard,
  FooterPlaces,
  HeaderGitLine,
  NavRow,
  NEW_CHAT_MENU_TRIGGER,
  NewChatButton,
  PanelSection,
  SidebarIconButton,
  WorkspaceHeader,
  rowTone,
} from "./sidebar-panel";
import { NeedsYouBell } from "./needs-you-bell";
import {
  buildSidebarTree,
  childDeletable,
  childState,
  childSummary,
  collapsedLampOf,
  defaultExpanded,
  rowGlyph,
  rowMark,
  rowRank,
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
  recentChats,
  recentOrder,
  reviewsWaiting,
  runningChats,
  selectedBoardId,
  splitArchivedBoards,
  splitPinned,
} from "./sidebar-panel-words";
import { useScheduledLists } from "./global-lists";
import { scheduledCount } from "./global-list-words";
import { formatShortcut } from "@/dock/shortcuts";
import { useProjectGit } from "@/data/project-git";
import { isDefaultBranch, sidebarGitView } from "./project-git-words";
import {
  PERSONAL_WORKSPACE,
  currentWorkspaceOf,
  projectsInWorkspace,
  selectWorkspace,
  useWorkspaceState,
} from "./workspace-store";
import { openSpotlight } from "@/spotlight/spotlight-host";
import { SPOTLIGHT_SHORTCUT_ID } from "@/spotlight/constants";
import { addLocalProject } from "./add-local-project";
import { ProjectContextMenu } from "./project-git-line";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/segmented-control";
import { parseSidebarTab, setSidebarTab, useSidebarTab } from "./sidebar-tab";
import { endThreadDrag, pinDropHandlers, type PinZone, startThreadDrag, useThreadDrag } from "./sidebar-pin-drag";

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
  busy: "A turn is running in this thread. Stop it first, then delete the thread.",
  card: "This is the thread of a card that is In progress, Review or Test. Move the card to Done (or back to To do) first.",
};

/** The delete confirmation's text: what goes with the chat, and what stays. */
const deleteText = (thread: Thread, hasChildren: boolean): string =>
  `Its messages, attachments and usage history are deleted with it${
    thread.queue === undefined ? "" : `, and its ${thread.queue.length} queued message(s) are never sent`
  }. This cannot be undone.${
    thread.worktree === undefined ? "" : ` Its worktree (${thread.worktree.branch}) stays on disk.`
  }${hasChildren ? " Its card threads leave the sidebar; open them from their cards." : ""}`;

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
      confirmLabel="Delete thread"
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
  readonly expanded: boolean;
  /** The `role="group"` element holding the children. */
  readonly groupId: string;
  /** While collapsed, a child that failed, runs or waits for approval: it may be the row's mark (`rowMark`). */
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
 * A row's right end (SidebarSlack.dc.html `.sl-end`): the state's mark, or the time when it has
 * none. Hovering or focusing the row (or its open menu) shows the time in the mark's place; the
 * mark stays readable to assistive tech then. The time is drawn by `.am-row-time` from
 * `data-time`, so the row's text stays its title, and is hidden from assistive tech: the row's
 * hover line says it in words.
 *
 * A row with card chats (`parent`) keeps this end's width on hover and only hides it under the menu
 * button: its caret sits right after the title, so it must not slide away from the pointer.
 */
function RowEnd({
  state,
  iso,
  menuOpen = false,
  parent = false,
  fromChild = false,
}: {
  state: StatusGlyphState;
  iso: string;
  menuOpen?: boolean;
  parent?: boolean;
  /** The mark is a folded card chat's, not the chat's own. */
  fromChild?: boolean;
}) {
  const text = shortAgo(iso, useMinuteNow());
  const marked = state !== "idle";
  return (
    <span className={cn("flex min-w-3.5 shrink-0 items-center justify-end", parent && "group-hover/thread:opacity-0", parent && menuOpen && "opacity-0")}>
      {marked ? (
        <StatusGlyph
          state={state}
          {...(fromChild ? { "data-testid": "thread-child-running" } : {})}
          className={cn(
            !parent && "group-hover/thread:sr-only group-focus-visible/thread:sr-only group-has-focus-visible/thread:sr-only",
            state === "failed" && "text-status-danger opacity-80",
            !parent && menuOpen && "sr-only",
          )}
        />
      ) : null}
      {text === "" || (parent && marked) ? null : (
        <span
          data-testid="thread-time"
          data-time={text}
          aria-hidden="true"
          className={cn(
            "am-row-time shrink-0 text-ui-xs whitespace-nowrap text-s3-muted tabular-nums opacity-65",
            marked && !menuOpen && "hidden group-hover/thread:inline group-focus-visible/thread:inline group-has-focus-visible/thread:inline",
          )}
        />
      )}
    </span>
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
 * A chat row's right side: what it is (opened by an automation, imported from the terminal, in a
 * worktree), then the row's end (`RowEnd`) with its one mark.
 */
function RowMeta({ thread, parent, menuOpen }: { thread: Thread; parent: ParentProps | undefined; menuOpen: boolean }) {
  const mark = rowMark(rowGlyph(thread), parent?.collapsedLamp ?? null);
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-ui-xs text-s3-muted tabular-nums">
      {thread.scheduledTask !== undefined ? (
        <span
          data-testid="thread-scheduled-glyph"
          title={`Opened by scheduled task “${thread.scheduledTask.title}”${thread.unattended === true ? " (unattended)" : ""}`}
          aria-label="Opened by a scheduled task"
          className="shrink-0"
        >
          <Icon name="alarm" size="sm" aria-hidden="true" />
        </span>
      ) : null}
      {thread.origin === "terminal" ? (
        <span data-testid="thread-terminal-glyph" title="Imported from terminal" aria-label="Imported from terminal" className="shrink-0">
          <Icon name="terminal" size="sm" aria-hidden="true" />
        </span>
      ) : null}
      {thread.worktree !== undefined ? (
        <span
          data-testid="thread-worktree-glyph"
          title={thread.worktree.branch}
          aria-label={`Worktree branch ${thread.worktree.branch}`}
          className="shrink-0"
        >
          {thread.worktree.origin === "chat" ? (
            // Phase 10 T12: a worktree chat (not a card's thread) carries its own marker.
            <Icon name="branch" size="sm" data-testid="sidebar-thread-worktree-icon" aria-hidden="true" />
          ) : (
            <Icon name="branch" size="sm" aria-hidden="true" />
          )}
        </span>
      ) : null}
      <RowEnd state={mark.state} fromChild={mark.fromChild} iso={thread.updatedAt} menuOpen={menuOpen} parent={parent !== undefined} />
    </span>
  );
}

/** The fold caret right after a row's title: down while open, right while folded. */
function FoldCaret({ open, className }: { open: boolean; className?: string }) {
  return (
    <Icon
      name="chevronRight"
      size="auto"
      aria-hidden="true"
      className={cn("size-2.75 shrink-0 text-text-muted transition-[rotate,opacity] duration-(--motion-fast) ease-(--motion-easing)", open && "rotate-90", className)}
    />
  );
}

/** Rows folded under a chat or a project: indented past a hairline that ties them to it. */
const NESTED_GROUP =
  "relative flex flex-col gap-0.5 before:pointer-events-none before:absolute before:inset-y-1 before:left-3.25 before:w-px before:bg-border";
/** A nested row's quieter tone (the open one keeps `rowTone`'s). */
const nestedTone = (active: boolean): string => cn(rowTone(active), !active && "text-text-muted");

const ThreadRow = memo(function ThreadRow({
  thread,
  active,
  open,
  tree,
  parent,
  projectName,
  hold,
}: {
  thread: Thread;
  /** The thread of the single active panel. */
  active: boolean;
  /** Open in some panel. */
  open: boolean;
  tree: TreeItemProps;
  parent?: ParentProps;
  /** Its project's name, on the hover line (Recents mixes every project's chats). */
  projectName?: string;
  hold: HoldRow;
}) {
  const [editing, setEditing] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  useHold(thread.id, menuOpen || editing || confirming, hold);
  /** Set by the menu's Rename: the menu must not take focus back from the input it opens. */
  const renaming = useRef(false);
  const pending = useRef(false);
  /** The row: a closed menu gives focus back here, never to its hidden trigger. */
  const rowRef = useRef<HTMLButtonElement | null>(null);
  const pinned = thread.pinnedAt !== undefined;
  const now = useMinuteNow();
  const hoverText = chatHoverText(thread, now) + (projectName === undefined ? "" : `\n${projectName}`);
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
          "h-8 w-full rounded-md border bg-surface px-2.5 text-ui-base text-text outline-none focus:border-ring",
          invalid ? "border-danger" : "border-border",
        )}
      />
    );
  }
  return (
    <div className="group/thread relative">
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
      // The chat's own state: its mark may be a folded card chat's (`rowMark`).
      data-own-state={rowGlyph(thread)}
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
      // AFT-639: dragged to Pinned it pins, to Chats it unpins (the menu's Pin/Unpin stays the
      // keyboard's way). Card chats move with their parent; rename's input never drags.
      draggable
      onDragStart={(e) => startThreadDrag(e, { id: thread.id, pinned })}
      onDragEnd={endThreadDrag}
      className={cn(
        // The menu's button takes the right edge on hover; the row's end moves in beside it.
        "flex h-8 w-full items-center gap-2 truncate rounded-lg px-2.5 text-left text-ui-row",
        ROW_FOCUS,
        rowTone(active),
        // Not with card chats: `RowEnd` keeps its place there, so the caret stays under the pointer.
        parent === undefined && "group-hover/thread:pr-8",
        parent === undefined && menuOpen && "pr-8",
        menuOpen && !active && "bg-s3-fill text-text",
      )}
    >
      <span className="flex min-w-0 flex-1 items-center">
        <span data-testid="thread-row-title" title={thread.title} className="min-w-0 truncate">
          {thread.title}
        </span>
        {parent === undefined ? null : (
          // The pointer's way to fold: the row's own aria-expanded and arrow keys are everyone else's.
          <span
            data-testid="thread-caret"
            data-thread-id={thread.id}
            aria-hidden="true"
            title={parent.summary}
            onClick={(e) => {
              e.stopPropagation();
              setExpandedChoice(thread.id, !parent.expanded);
            }}
            onDoubleClick={(e) => e.stopPropagation()}
            className="flex h-6 w-5.5 shrink-0 items-center justify-center rounded hover:bg-s3-fill"
          >
            <FoldCaret open={parent.expanded} />
          </span>
        )}
      </span>
      <RowMeta thread={thread} parent={parent} menuOpen={menuOpen} />
    </button>
      {parent === undefined ? null : (
        <span id={`${parent.groupId}-summary`} hidden>
          {parent.summary}
        </span>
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
            aria-label={`Thread options for ${thread.title}`}
            // At the row's right edge on hover; the time sits left of it.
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
          <DropdownMenuItem data-testid="thread-menu-pin" onSelect={() => void setPinned(thread.id, !pinned).then(() => focusMovedRow(thread.id, pinned ? "Recent" : "Pinned"))}>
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
      {confirming ? (
        <DeleteThreadDialog
          thread={thread}
          open
          onClose={() => setConfirming(false)}
          hasChildren={parent !== undefined}
        />
      ) : null}
    </div>
  );
});

/**
 * A card's chat under the chat that made it: indented past a hairline. It tells the board card's
 * story: the title (the card's key is on its hover line), then the board's words and its mark on the right
 * (`Reviewing`, `Test error`, `Queued #2`; the column, quietly, with no badge). No Pin and no Rename; Delete only while the board would accept it (Backlog, To do,
 * Done), so the menu never offers what the server refuses with `ThreadOnActiveCard`.
 */
const ChildRow = memo(function ChildRow({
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
  const key = thread.card?.key;
  /** The row: a closed menu gives focus back here, never to its hidden trigger. */
  const rowRef = useRef<HTMLButtonElement | null>(null);
  return (
    <div className="group/thread relative">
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
        // The whole title (truncated in the row) with the card's key, then the board's words.
        title={`${key === undefined ? "" : `${key} · `}${title}\n${state.tooltip}`}
        tabIndex={tree.tabIndex}
        aria-haspopup={deletable ? "menu" : undefined}
        aria-keyshortcuts={deletable ? MENU_KEYS : undefined}
        onKeyDown={(e) => (opensMenu(e) ? openMenuFromKey(e, setMenuOpen) : tree.onKeyDown(e))}
        onFocus={tree.onFocus}
        onClick={(e) =>
          openThread(thread.id, thread.projectId, e.metaKey ? { split: true } : undefined)
        }
        className={cn(
          "flex h-8 w-full items-center gap-2 rounded-lg pl-6.25 text-left text-ui-row",
          ROW_FOCUS,
          nestedTone(active),
          // The status word holds the menu's place at rest; the menu takes it on hover.
          deletable && state.text === "" ? "pr-8" : "pr-2.5",
          menuOpen && !active && "bg-s3-fill text-text",
        )}
      >
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {state.text === "" ? null : (
          <span
            data-testid="thread-child-status"
            className={cn(
              "min-w-6 shrink-0 text-right text-ui-xs whitespace-nowrap tabular-nums",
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
        {state.done || state.lamp !== "idle" ? (
          <RunIcon
            state={state.done ? "done" : state.lamp}
            aria-hidden="true"
            data-testid={state.done ? "thread-child-done" : undefined}
            className={cn(deletable && "group-hover/thread:invisible", deletable && menuOpen && "invisible")}
          />
        ) : null}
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
                aria-label={`Thread options for ${title}`}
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
          {confirming ? <DeleteThreadDialog thread={thread} open onClose={() => setConfirming(false)} /> : null}
        </>
      ) : null}
    </div>
  );
});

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

/**
 * Pin and Unpin move a chat's row to the other tree (Pinned or Recent), unmounting the row the
 * menu would give focus back to: the keyboard follows it to its new place, for a few frames
 * while the workspace update lands.
 */
const focusMovedRow = (threadId: string, tree: "Pinned" | "Recent", frames = 30): void => {
  const row = document.querySelector<HTMLElement>(
    `#${SIDEBAR_ID} [role="tree"][aria-label="${tree}"] [role="treeitem"][data-tree-id="${CSS.escape(threadId)}"]`,
  );
  if (row !== null) row.focus();
  else if (frames > 0) requestAnimationFrame(() => focusMovedRow(threadId, tree, frames - 1));
};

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

/** One Recent row: a chat with its card chats. */
type RecentEntry = { readonly kind: "chat"; readonly id: string; readonly node: SidebarNode };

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
      recentOrder(entries.map((e) => chatRecentItem(e.node.thread, e.node.children))),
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
 * Recent (owner 2026-12-14: the panel's one list) as a WAI-ARIA tree: failed and waiting chats first,
 * then the running ones, then the rest by their latest activity (`recentOrder`); each card chat
 * under the chat that made it. One row is the tab stop (the last focused, else the active chat, else the first); the arrow keys move
 * and fold as `treeKeyAction` says. A parent follows the owner's last choice, else opens while a
 * child runs or waits for approval.
 */
function RecentTree({
  label = "Recent",
  threads,
  projectNames,
  activeThreadId,
  openThreadIds,
}: {
  /** The tree's name: "Recent", or "Pinned" for the pinned chats' own list above it. */
  label?: string;
  threads: ReadonlyArray<Thread>;
  /** Each row's project name, for its hover line. */
  projectNames: ReadonlyMap<string, string> | null;
  activeThreadId: string | null | undefined;
  openThreadIds: ReadonlySet<string>;
}) {
  const nodes = useMemo(() => buildSidebarTree(threads), [threads]);
  const entries = useMemo<ReadonlyArray<RecentEntry>>(
    () => nodes.map((node): RecentEntry => ({ kind: "chat", id: node.thread.id, node })),
    [nodes],
  );
  const choices = useExpandedChoices();
  const [focusId, setFocusId] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const { ordered, hold } = useRecentOrder(entries, ref);
  const expandedOf = (node: SidebarNode): boolean =>
    node.children.length > 0 && (choices[node.thread.id] ?? defaultExpanded(node.children));
  const items: VisibleItem[] = [];
  for (const entry of ordered) {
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
        const { thread, children } = entry.node;
        const expanded = expandedOf(entry.node);
        const groupId = `thread-children-${thread.id}`;
        const states = children.map(childState);
        const collapsedLamp: RunLampState | null = expanded ? null : collapsedLampOf(states);
        const name = projectNames?.get(thread.projectId);
        const projectName = name === undefined || name === "" ? undefined : name;
        return (
          <div key={thread.id} className="flex flex-col">
            <ThreadRow
              thread={thread}
              active={activeThreadId === thread.id}
              open={openThreadIds.has(thread.id)}
              tree={treeItem(thread.id)}
              hold={hold}
              {...(projectName === undefined ? {} : { projectName })}
              {...(children.length === 0
                ? {}
                : {
                    parent: {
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
              // `min-w-0` on its grid item: a long card title truncates instead of widening the list.
              <div
                id={groupId}
                role="group"
                hidden={!expanded}
                data-state={expanded ? "open" : "closed"}
                className="am-collapse"
              >
                {expanded ? (
                  <div className={cn("am-collapse-inner mt-0.5 min-w-0", NESTED_GROUP)}>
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
                ) : null}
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
      New thread in a worktree
    </DropdownMenuItem>
  );
}

/**
 * The sidebar's one scroller: everything above the footer, up and down only (each row truncates, so
 * nothing is wider than it). Its bottom fades out over the footer, and the padding there lets the
 * last row scroll clear of the fade. Toasts stack over the sidebar column, so while one shows it
 * keeps a static bottom reserve and its last rows scroll clear of them. The toast subscription
 * lives here, not in `Sidebar`: its `children` are the same elements every tick, so a countdown
 * re-renders only this div.
 */
function SidebarScroller({ children }: { children: ReactNode }) {
  const toastShowing = useToasts().shown.length > 0;
  return (
    <div
      data-testid="sidebar-scroller"
      className={cn(
        "no-drag flex min-h-0 flex-1 scroll-pb-9 flex-col overflow-x-hidden overflow-y-auto overscroll-contain [scrollbar-width:none]",
        "mask-t-from-transparent mask-t-from-0 mask-t-to-black mask-t-to-9",
        toastShowing ? TOAST_RESERVE_CLASS : "pb-8",
      )}
    >
      {children}
    </div>
  );
}

/** A list row under the switch: 32 px height, 10 px sides and corners. */
const LIST_ROW = cn(
  "flex h-8 w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 text-left text-ui-row text-s3-muted hover:bg-s3-fill hover:text-text",
  ROW_FOCUS,
);

/** + beside "Projects" while there are none: add a project (the same action as the empty state's button). */
function AddProjectButton() {
  return (
    <Button
      data-testid="add-project"
      variant="ghost"
      size="icon"
      aria-label="Add a project"
      onClick={() => addLocalProject()}
      className="no-drag size-6 text-text-muted"
    >
      <Icon name="add" />
    </Button>
  );
}

/** The last row under Projects: add a project (the same action as the empty state's button). */
function AddProjectRow() {
  return (
    <button type="button" data-testid="add-project" onClick={() => addLocalProject()} className={cn(LIST_ROW, "no-drag")}>
      <span className="min-w-0 flex-1 truncate">Add a project</span>
      <Icon name="add" size="auto" aria-hidden="true" className="size-3 shrink-0" />
    </button>
  );
}

/** A folded project's branch on its row's right, when it is not the default one (read at the folded pace). */
function ProjectBranch({ projectId }: { projectId: string }) {
  const view = sidebarGitView(useProjectGit(projectId, false));
  if (view === null || isDefaultBranch(view.branch)) return null;
  return (
    <span data-testid="sidebar-project-branch" title={view.branch} className="max-w-26 shrink-0 truncate text-ui-xs text-s3-muted">
      {view.branch}
    </span>
  );
}

/**
 * An open project's git line. "main · clean" says nothing, so it waits for the row's hover or focus;
 * another branch, or anything to commit, push or pull, always shows.
 */
function OpenProjectGit({ projectId, name }: { projectId: string; name: string }) {
  const view = sidebarGitView(useProjectGit(projectId, true));
  const quiet = view !== null && isDefaultBranch(view.branch) && view.dirty === 0 && view.ahead === 0 && view.behind === 0;
  return (
    <HeaderGitLine
      projectId={projectId}
      projectName={name}
      className={cn("-mr-1 max-w-28 shrink truncate", quiet && "opacity-0 group-hover/project:opacity-100 group-has-focus-visible/project:opacity-100")}
    />
  );
}

/**
 * One project under Projects (SidebarProjectsTidy.dc.html): a 32 px row, its name with the fold
 * caret, its branch when that is not the default one, then a busy project's mark in the rows' one
 * mark column. Open, the git line (its Source Control entry) takes the branch's place, its chats
 * follow, indented, in the lists' order (`rowRank`), and the mark moves to the chat it is about. Right-click
 * (or Shift+F10) opens the project's menu: Board, New chat, Source Control.
 */
function ProjectAccordion({
  projectId,
  name,
  path,
  threads,
  open,
  shown,
  activeThreadId,
}: {
  projectId: string;
  name: string;
  path: string;
  threads: ReadonlyArray<Thread>;
  open: boolean;
  /** The Projects tab is showing: only then is a folded project's branch read. */
  shown: boolean;
  activeThreadId: string | null | undefined;
}) {
  const activity = activityOf(threads);
  const lamp = activityLamp(activity);
  const chats = useMemo(
    () => buildSidebarTree(threads).map((n) => n.thread).sort((a, b) => rowRank(rowGlyph(a)) - rowRank(rowGlyph(b))),
    [threads],
  );
  const groupId = `sidebar-project-chats-${projectId}`;
  // Open, the busy chat's own row says it; a card chat has no row here, so then the project still does.
  const marked = lamp !== "idle" && lamp !== "queued" && !(open && chats.some((t) => rowGlyph(t) === lamp));
  return (
    <div
      role="group"
      aria-label={name}
      data-testid="sidebar-project"
      data-project-id={projectId}
      data-project-name={name}
      data-open={open ? "true" : "false"}
      className="flex flex-col gap-0.5"
    >
      <ProjectContextMenu projectId={projectId}>
        <div
          data-testid="sidebar-project-header"
          data-project-id={projectId}
          className="group/project flex h-8 min-w-0 items-center gap-1 rounded-lg pr-2.5 text-sidebar-row hover:bg-s3-fill hover:text-text"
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
            className={cn("flex h-full min-w-0 flex-1 items-center gap-2 rounded-lg pl-2.5 text-left text-ui-row", ROW_FOCUS)}
          >
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <span data-testid="sidebar-project-name" className="min-w-0 truncate">
                {name}
              </span>
              <FoldCaret open={open} className={cn(!open && "opacity-50 group-hover/project:opacity-100 group-has-focus-visible/project:opacity-100")} />
            </span>
            {open || !shown ? null : <ProjectBranch projectId={projectId} />}
          </button>
          {open ? <OpenProjectGit projectId={projectId} name={name} /> : null}
          {/* Always there, so branches end on one line whether or not a mark follows. */}
          {open && !marked ? null : (
            <span className="flex w-4 shrink-0 items-center justify-end">
              {marked ? <StatusGlyph data-testid="sidebar-project-activity" data-state={lamp} state={lamp} aria-hidden="true" /> : null}
            </span>
          )}
        </div>
      </ProjectContextMenu>
      {open ? (
        <div id={groupId} role="group" data-testid="sidebar-project-chats" className={NESTED_GROUP}>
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
                "group/thread flex h-8 w-full min-w-0 items-center gap-2 rounded-lg pr-2.5 pl-6.25 text-left text-ui-row",
                nestedTone(activeThreadId === thread.id),
                ROW_FOCUS,
              )}
            >
              <span className="min-w-0 flex-1 truncate">{thread.title}</span>
              <RowEnd state={rowGlyph(thread)} iso={thread.updatedAt} />
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Automations: the scheduled tasks' panel, with how many have a next run. The host owner's only
 * (its RPC is owner-only).
 */
function AutomationsRow({ count, current }: { count: number; current: boolean }) {
  return (
    <NavRow testId="open-scheduled" icon="scheduled" label="Automations" current={current} onClick={openScheduled} {...(count > 0 ? { name: `Automations, ${count}` } : {})}>
      {count > 0 ? (
        <span data-testid="scheduled-count" title={`${count} with a next run`} className="shrink-0 text-ui-xs text-s3-muted tabular-nums">
          {count}
        </span>
      ) : null}
    </NavRow>
  );
}

/**
 * Pinned (UI v3): above the tabs, so it shows under Chats and Projects alike; its heading folds it
 * (a caret shows on hover, and while it is folded). It scrolls with the rest of the sidebar.
 * Pinned chats (with their card chats) leave the Chats list for it.
 */
function PinnedSection({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(true);
  // A chat dropped anywhere on it (its heading too, folded or not) is pinned.
  const [over, drop] = usePinDrop("pinned");
  return (
    <section
      data-testid="sidebar-pinned"
      aria-label="Pinned"
      data-drop-over={over ? "true" : undefined}
      {...drop}
      className={cn("flex shrink-0 flex-col gap-0.5 rounded-lg", over && DROP_OVER)}
    >
      <button
        type="button"
        data-testid="sidebar-pinned-header"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={cn("group/pinned flex h-7 shrink-0 items-center gap-2 rounded-lg px-2.5 text-left text-ui-sm text-s3-muted hover:bg-s3-fill hover:text-text", ROW_FOCUS)}
      >
        <Icon name="pin" size="auto" aria-hidden="true" className="size-3.75 shrink-0" />
        <span className="flex-1">Pinned</span>
        <Icon
          name="chevronDown"
          size="auto"
          aria-hidden="true"
          className={cn(
            "size-3 shrink-0 transition-transform duration-(--motion-fast) ease-(--motion-easing)",
            open ? "opacity-0 group-hover/pinned:opacity-100 group-focus-visible/pinned:opacity-100" : "-rotate-90",
          )}
        />
      </button>
      <div hidden={!open} className="flex flex-col">
        {children}
      </div>
    </section>
  );
}

/** A half of the Chats | Projects switch: 26 px inside the 32 px track, a firmer wash (the content's tone on light themes) when chosen. */
const SWITCH_TAB =
  "h-6.5 min-w-0 rounded-sm px-2 text-ui-sm font-normal data-[state=active]:bg-bg data-[state=active]:font-medium data-[state=active]:shadow-sidebar-row dark:data-[state=active]:bg-s3-fill-2 dark:data-[state=active]:shadow-none";

/** The outline of a section a dragged chat would be dropped on (AFT-639). */
const DROP_OVER = "bg-s3-fill ring-1 ring-ring/60 ring-inset";

/**
 * A section's drop handlers for a dragged chat (AFT-639) and whether one is over it: a drop that
 * changes the chat's pin calls `setPinned`, and the keyboard follows the row to its new tree.
 */
function usePinDrop(zone: PinZone) {
  const [over, setOver] = useState(false);
  const handlers = useMemo(
    () =>
      pinDropHandlers(
        zone,
        (id, pin) => void setPinned(id, pin).then(() => focusMovedRow(id, pin ? "Pinned" : "Recent")),
        setOver,
      ),
    [zone],
  );
  return [over, handlers] as const;
}

/**
 * While a chat from Chats is dragged and nothing is pinned yet (so there is no Pinned section),
 * a Pinned drop zone stands in for it; it goes with the drag.
 */
function PinnedDropZone() {
  const [over, drop] = usePinDrop("pinned");
  return (
    <section
      data-testid="sidebar-pinned-drop"
      aria-label="Pinned"
      data-drop-over={over ? "true" : undefined}
      {...drop}
      className={cn(
        "flex h-9 shrink-0 items-center gap-1.5 rounded-md border border-dashed border-border px-2 text-ui-base font-medium text-s3-muted",
        over && DROP_OVER,
      )}
    >
      <Icon name="pin" size="auto" aria-hidden="true" className="size-3.5" />
      Drop here to pin
    </section>
  );
}

export function Sidebar({ app }: { app: AppInfoState }) {
  const workspace = useWorkspace();
  const dock = useDockState();
  // The signed-in account is the owner's window's only (a grantee sees the selected account).
  const hostOwner = useIsHostOwner();
  // This Mac's own window, its owner in it: what reads the owner's account or ~/.claude shows only there.
  const ownWindow = hostOwner && !isRemoteWindow();
  const error = useSidebarError();
  const { leftOpen } = useSideLayout();
  const allProjects = workspace?.projects;
  // The current workspace's boards, every one of them (Workspaces: Personal and organizations).
  const workspaces = useWorkspaceState();
  const currentWorkspace = currentWorkspaceOf(workspaces);
  const workspaceProjects = useMemo(
    () => projectsInWorkspace(allProjects ?? [], workspaces, currentWorkspace.id),
    [allProjects, workspaces, currentWorkspace.id],
  );
  // Real git projects only (used for Boards, Projects tab, Scheduled tasks, counts).
  // Project-free General chats stay in Personal's Chats & Pinned lists without polluting Projects.
  const projects = useMemo(
    () => workspaceProjects.filter(({ project }) => !isGeneralProject(project)),
    [workspaceProjects],
  );
  const chatSources = useMemo(
    () => (currentWorkspace.organization ? projects : workspaceProjects),
    [currentWorkspace.organization, projects, workspaceProjects],
  );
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
  // The panel is about the active real project (the dock's), else the first real project.
  const activeId = activeProjectId();
  const activeIsGeneral =
    activeId !== null && workspaceProjects.some(({ project }) => project.id === activeId && isGeneralProject(project));
  const current = projects.find(({ project }) => project.id === activeId) ?? projects[0];
  // The Board card's board: the active panel's project, else the panel's own (Sidebar.dc.html).
  // A board revealed from its dock tab names the card until another panel comes to the front.
  // UI v3 P8a: archived boards leave the board lists (their chats stay in the panel).
  const { active: boardProjects, archived: archivedBoards } = splitArchivedBoards(projects);
  const boardId = selectedBoardId(
    boardProjects.map(({ project }) => project.id),
    activeIsGeneral ? null : activeId,
    current?.project.id,
    revealedBoard !== null && revealedBoard.activeAt === activeId ? revealedBoard.projectId : null,
  );
  const runningCount = runningChats(chatSources).length;
  // Pinned chats (with their card chats) get their own list above the tabs (SidebarSlack.dc.html).
  const { pinned, recent } = useMemo(() => splitPinned(recentChats(chatSources)), [chatSources]);
  // Only real projects show a project label on chat rows; general chats stay minimal without one.
  const projectNames = useMemo(() => new Map(projects.map(({ project }) => [project.id, project.name])), [projects]);
  // Every workspace's boards: the workspace menu counts each one's.
  const orgBoards = useMemo(
    () => (allProjects ?? []).filter(({ project }) => project.archivedAt === undefined && !isGeneralProject(project)).map(({ project }) => ({ id: project.id, name: project.name, path: project.path })),
    [allProjects],
  );
  // Automations' count: the tasks with a next run (the host owner's only: its RPC is owner-only).
  const scheduledLists = useScheduledLists(
    projects.map(({ project }) => project.id),
    hostOwner,
  );
  const scheduled = hostOwner ? scheduledCount(scheduledLists) : 0;
  const newChat = (worktree: boolean) => {
    if (worktree) {
      const projectId = current?.project.id;
      if (projectId === undefined) addLocalProject(true);
      else openDraft(projectId, { focusComposer: true, worktree: true });
      return;
    }
    // Plain new chat works even with 0 projects (or from a general chat) without forcing a folder picker.
    const projectId = activeIsGeneral ? null : (current?.project.id ?? null);
    openDraft(projectId, { focusComposer: true });
  };
  const hasAnyChats = pinned.length > 0 || recent.length > 0;
  const dragging = useThreadDrag();
  const [overChats, chatsDrop] = usePinDrop("chats");
  const [overChatsTab, chatsTabDrop] = usePinDrop("chats");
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
        No inner box: the panel lies on the sidebar card's one fill (app.tsx). The traffic lights and
        the sidebar toggle sit in the window's top bar.
      */}
      <div className="flex h-full w-(--sidebar-width) flex-col">
      <div className="drag-region h-(--sidebar-top-row) shrink-0" />
      <section
        data-testid="sidebar-panel"
        data-view="all"
        aria-label={currentWorkspace.name}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
      <SidebarScroller>
      {/* UI v3 (SidebarSlack.dc.html): the workspace with the bell and search, the Board card, then the places. */}
      <div data-testid="sidebar-panel-top" className="no-drag flex shrink-0 flex-col">
        <WorkspaceHeader
          owner={ownWindow}
          projects={projects.length}
          running={runningCount}
          boards={orgBoards}
          actions={
            <>
              <NeedsYouBell />
              <Tooltip>
                <TooltipTrigger asChild>
                  <SidebarIconButton
                    testId="open-spotlight"
                    label={`Search threads, ${formatShortcut(SPOTLIGHT_SHORTCUT_ID)}`}
                    icon="search"
                    onClick={() => openSpotlight()}
                  />
                </TooltipTrigger>
                <TooltipContent side="bottom">{`Search ${formatShortcut(SPOTLIGHT_SHORTCUT_ID)}`}</TooltipContent>
              </Tooltip>
            </>
          }
        />
        <div className="flex flex-col gap-0.5 px-2 pt-1">
          {/* The Board card: the way to every board of the workspace. */}
          {boardId === null ? null : <BoardCard boards={boardProjects} selectedId={boardId} archived={archivedBoards} />}
          <NewChatButton
            onClick={() => newChat(false)}
            shortcut={formatShortcut("new-tab")}
            menu={
              // Non-modal on purpose (the primitive default): see dropdown-menu.tsx.
              <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild>
                  <button type="button" data-testid="new-chat-menu" aria-label="New thread options" className={NEW_CHAT_MENU_TRIGGER}>
                    <Icon name="chevronDown" size="auto" className="size-3" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem data-testid="new-chat-plain" onSelect={() => newChat(false)}>
                    <Icon name="compose" size="auto" />
                    New thread
                  </DropdownMenuItem>
                  <DropdownMenuItem data-testid="new-chat-daily" onSelect={() => openDraft(null, { focusComposer: true })}>
                    <Icon name="chat" size="auto" />
                    New daily thread
                  </DropdownMenuItem>
                  <NewChatWorktreeItem projectId={current?.project.id} onSelect={() => newChat(true)} />
                </DropdownMenuContent>
              </DropdownMenu>
            }
          />
          {hostOwner ? <AutomationsRow count={scheduled} current={dock.activeKind === "scheduled"} /> : null}
          {/* Skills and Plugins read and switch the host owner's ~/.claude: this Mac's own window only. */}
          {ownWindow ? (
            <>
              <NavRow testId="sidebar-skills" icon="skills" label="Skills" current={dock.activeKind === "skills"} onClick={openSkills} />
              <NavRow testId="sidebar-plugins" icon="plugins" label="Plugins" current={dock.activeKind === "plugins"} onClick={openPlugins} />
            </>
          ) : null}
        </div>
      </div>
      {/* One arrow-key walk over Pinned and the tab's rows (hidden ones are skipped). */}
      <div onKeyDown={moveAcrossRows} className="mt-4.5 flex shrink-0 grow flex-col gap-4.5 px-2">
        {error ? (
          <div data-testid="sidebar-error" className="text-xs text-danger">
            {error}
          </div>
        ) : null}
        {projects.length === 0 && currentWorkspace.organization ? (
          <div
            data-testid="projects-empty"
            data-workspace-id={currentWorkspace.id}
            className="no-drag flex flex-col items-start gap-2 px-2"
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
        ) : projects.length === 0 && !hasAnyChats ? (
          <div className="flex flex-col">
            <PanelSection title="Projects">
              <AddProjectButton />
            </PanelSection>
            <div data-testid="projects-empty" className="no-drag flex flex-col items-start gap-2 px-2">
              <div className="flex items-center gap-2 text-sm text-text-muted">
                <Icon name="folder" />
                No projects yet
              </div>
              {/* The empty state says what to do next (manual finding m01): the same action as the + above. */}
              <Button data-testid="projects-empty-add" variant="secondary" onClick={() => addLocalProject()} className="h-8 gap-2 px-3 text-ui-base">
                <Icon name="add" />
                Add a project
              </Button>
            </div>
          </div>
        ) : (
          <>
            {pinned.length === 0 ? (
              dragging !== null && !dragging.pinned ? <PinnedDropZone /> : null
            ) : (
              <PinnedSection>
                <RecentTree
                  label="Pinned"
                  threads={pinned}
                  projectNames={projectNames}
                  activeThreadId={dock.activeThreadId}
                  openThreadIds={dock.openThreadIds}
                />
              </PinnedSection>
            )}
            {/*
              A two-way switch, Chats and Projects, the chosen one remembered. Both panels stay
              mounted (the other one `hidden`), so folds, focus and order survive a switch.
            */}
            <Tabs
              value={tab}
              onValueChange={(v) => setSidebarTab(parseSidebarTab(v))}
              data-testid="sidebar-tabs"
              data-tab={tab}
              className="flex shrink-0 grow flex-col gap-0"
            >
              <TabsList aria-label="Sidebar view" className="grid w-full shrink-0 grid-cols-2 bg-s3-fill p-0.75">
                {/* Under Projects, a pinned chat dropped on the Chats tab is unpinned (AFT-639). */}
                <TabsTrigger
                  value="recents"
                  data-testid="sidebar-tab-recents"
                  data-drop-over={overChatsTab ? "true" : undefined}
                  {...chatsTabDrop}
                  className={cn(SWITCH_TAB, overChatsTab && "bg-s3-fill-2")}
                >
                  <Icon name="chatCircle" aria-hidden="true" />
                  Threads
                </TabsTrigger>
                <TabsTrigger value="projects" data-testid="sidebar-tab-projects" className={SWITCH_TAB}>
                  <Icon name="folder" aria-hidden="true" />
                  Projects
                </TabsTrigger>
              </TabsList>
              <TabsContent
                value="recents"
                forceMount
                hidden={tab !== "recents"}
                data-testid="sidebar-tab-panel-recents"
                data-drop-over={overChats ? "true" : undefined}
                // A pinned chat dropped anywhere on the Chats list is unpinned (AFT-639).
                {...chatsDrop}
                className={cn("mt-0 flex shrink-0 grow flex-col rounded-lg data-[state=inactive]:hidden", overChats && DROP_OVER)}
              >
                <div data-testid="sidebar-list" className="mt-2 flex flex-col">
                  {/* Every project's threads mixed, newest first; each row's hover names its project. */}
                  <section data-testid="sidebar-recent" aria-label="Threads" className="flex flex-col">
                    <RecentTree
                      threads={recent}
                      projectNames={projectNames}
                      activeThreadId={dock.activeThreadId}
                      openThreadIds={dock.openThreadIds}
                    />
                  </section>
                </div>
              </TabsContent>
              <TabsContent
                value="projects"
                forceMount
                hidden={tab !== "projects"}
                data-testid="sidebar-tab-panel-projects"
                className="mt-0 flex shrink-0 grow flex-col data-[state=inactive]:hidden"
              >
                <div data-testid="sidebar-projects-list" className="mt-2 flex flex-col">
                  {/* One accordion per board of the workspace, then Add a project. */}
                  <section data-testid="sidebar-projects" aria-label="Projects" className="flex flex-col gap-0.5">
                    {projects.map(({ project, threads }) => (
                      <ProjectAccordion
                        key={project.id}
                        projectId={project.id}
                        name={project.name}
                        path={project.path}
                        threads={threads}
                        open={accordionOpen(accordions, project.id, current?.project.id)}
                        shown={tab === "projects"}
                        activeThreadId={dock.activeThreadId}
                      />
                    ))}
                    <AddProjectRow />
                  </section>
                </div>
              </TabsContent>
            </Tabs>
          </>
        )}
      </div>
      </SidebarScroller>

      {/* The places over the account picker, always in view. Usage is the status bar's chip. */}
      <div data-testid="sidebar-footer" className="no-drag flex shrink-0 flex-col gap-1 p-2">
        <FooterPlaces owner={hostOwner} remote={isRemoteWindow()} reviews={reviewsWaiting(projects)} activeKind={dock.activeKind} />
        <AccountButton app={app} owner={ownWindow} />
      </div>
      </section>
      </div>
    </aside>
  );
}
