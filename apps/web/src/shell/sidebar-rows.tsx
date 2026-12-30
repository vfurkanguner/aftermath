import { modHeld } from "@/lib/os";
import type { Thread } from "@aftermath/contracts";
import { triageOf } from "@aftermath/contracts";
import {
  Fragment,
  memo,
  type KeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { GuestLinkDialog } from "@/chat/guest-links";
import { RunIcon, type RunLampState, StatusGlyph } from "@/components/run-lamp";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { awaitPlace, deleteThread, placeThread, rename, reportSidebarError, setPinned, setThreadArchived, setThreadTriage } from "@/data/store";
import { openMoveMenu } from "@/chat/machine-picker";
import { closeThreadPanels, openThread } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { useIsHostOwner } from "@/remote/remote-config";
import { SIDEBAR_ID } from "@/side/ids";
import { closeChatTerminals } from "@/side/side-terminal-relief";
import { chatHoverText, shortAgo } from "./sidebar-details";
import { setExpandedChoice, useExpandedChoices } from "./sidebar-expanded";
import { rowTone } from "./sidebar-panel";
import { holdOrder } from "./sidebar-panel-words";
import {
  beforeAt,
  type DropAnswer,
  endThreadDrag,
  landThread,
  orderWith,
  pinDropHandlers,
  type PinZone,
  placeId,
  startThreadDrag,
  type ThreadDrag,
  type ThreadPlace,
  useThreadDrag,
} from "./sidebar-pin-drag";
import { OrderMotion } from "./sidebar-move-motion";
import {
  childDeletable,
  childState,
  childSummary,
  collapsedLampOf,
  defaultExpanded,
  rowGlyph,
  rowMark,
  type SidebarNode,
  type TreeKey,
  treeKeyAction,
  type VisibleItem,
} from "./sidebar-tree";
import { clockText, laterChoices, laterText, orderNodes, setThreadsView, type SortBy, useThreadsView } from "./sidebar-view";
import { currentWorkspaceOf, useWorkspaceState } from "./workspace-store";
import { SubagentLines } from "./subagent-lines";
import { ThreadPlaceIcon, useAwayState } from "./thread-place";

/*
 * The sidebar's thread rows (Threads-by-project.dc.html): a thread and the threads under it as a
 * WAI-ARIA tree, each row's state in one column on the left, its time on the right. `sidebar-threads.tsx`
 * groups them; pure rules live in `sidebar-tree.ts` and `sidebar-view.ts`.
 */

const DELETE_REFUSED: Record<"busy" | "card", string> = {
  busy: "A turn is running in this thread. Stop it first, then delete the thread.",
  card: "This is the thread of a card that is In progress, Review or Test. Move the card to Done (or back to To do) first.",
};

/** The delete confirmation's text: what goes with the thread, what stays, and what the owner may not expect. */
const deleteText = (thread: Thread, hasChildren: boolean): string =>
  [
    "The thread and its history go. Files it changed stay as they are.",
    thread.queue === undefined ? "" : `Its ${thread.queue.length === 1 ? "queued message is" : `${thread.queue.length} queued messages are`} never sent.`,
    thread.worktree === undefined ? "" : `Its worktree (${thread.worktree.branch}) stays on disk.`,
    hasChildren ? "Its card threads leave the sidebar; open them from their cards." : "",
  ]
    .filter((line) => line !== "")
    .join(" ");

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
      confirmLabel="Delete"
      instead={
        thread.archivedAt !== undefined || thread.card !== undefined || thread.parentThreadId !== null
          ? undefined
          : {
              label: "Archive instead",
              onSelect: () =>
                void setThreadArchived(thread.id, true).then((r) => {
                  onClose();
                  if (!r.ok) reportSidebarError(r.message);
                }),
            }
      }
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
  /** Alt+Up and Alt+Down move it in its list. */
  readonly movable: boolean;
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
export const ROW_FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset";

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
export const useMinuteNow = (): number => useSyncExternalStore(subscribeMinute, () => minuteNow);

/** The left column every row's mark sits in, in line with the top rows' icons. */
const MARK_SLOT = "flex size-4.5 shrink-0 items-center justify-center";

/**
 * A row's time on its right, while nothing runs or waits in it (the mark on the left says that). Drawn
 * by `.am-row-time` from `data-time`, so the row's text stays its title; the hover line says it in words.
 */
function RowTime({ text }: { text: string }) {
  return text === "" ? null : (
    <span data-testid="thread-time" data-time={text} aria-hidden="true" className="am-row-time shrink-0 text-ui-xs whitespace-nowrap text-s3-muted tabular-nums opacity-65" />
  );
}

/**
 * Arrow keys across the whole list: project rows and every shown chat, in order. A tree moves
 * within itself first and lets the key through at its ends; this takes it on to the next
 * project (or back to the previous one). Rows in a folded project are inert and skipped.
 */
const NAV_ROW = "[data-nav-row]";
export const moveAcrossRows = (e: KeyboardEvent<HTMLElement>): void => {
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
 * A thread row's right side: what it is (opened by an automation, imported from the terminal, in a
 * worktree, archived), then its time.
 */
function RowMeta({ thread, marked, triage }: { thread: Thread; marked: boolean; triage: boolean }) {
  const now = useMinuteNow();
  const later = triage ? triageOf(thread, now) : null;
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-ui-xs text-s3-muted tabular-nums">
      {thread.scheduledTask !== undefined ? (
        <span
          data-testid="thread-scheduled-glyph"
          title={`Opened by the automation “${thread.scheduledTask.title}”${thread.unattended === true ? " (unattended)" : ""}`}
          aria-label="Opened by an automation"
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
      {thread.archivedAt === undefined ? null : (
        <span data-testid="thread-archived-glyph" title="Archived" aria-label="Archived" className="shrink-0">
          <Icon name="archive" size="sm" aria-hidden="true" />
        </span>
      )}
      {marked ? null : <RowTime text={later?.state === "later" ? laterText(later, now) : shortAgo(thread.updatedAt, now)} />}
      <ThreadPlaceIcon thread={thread} />
    </span>
  );
}

/** The fold caret right after a row's title: down while open, right while folded. */
export function FoldCaret({ open, className }: { open: boolean; className?: string }) {
  return (
    <Icon
      name="chevronRight"
      size="auto"
      aria-hidden="true"
      className={cn("size-2.75 shrink-0 text-text-muted transition-[rotate,opacity] duration-(--motion-fast) ease-(--motion-easing)", open && "rotate-90", className)}
    />
  );
}

/** A row under another one is quieter (the open one keeps `rowTone`'s). */
const nestedTone = (active: boolean): string => cn(rowTone(active), !active && "text-text-muted");

/** What a Status group lets its rows do: put away for later, finish, or bring back. */
export type TriageActions = "inbox" | "marked";

/** The Later menu's items: a few times, or the next change. */
function LaterItems({ threadId }: { threadId: string }) {
  const [choices] = useState(() => laterChoices(new Date()));
  return (
    <>
      {choices.map((c) => (
        <DropdownMenuItem
          key={c.id}
          data-testid={`thread-later-${c.id}`}
          meta={clockText(c.at)}
          onSelect={() => void setThreadTriage(threadId, { state: "later", until: c.at.toISOString() })}
        >
          {c.label}
        </DropdownMenuItem>
      ))}
      <DropdownMenuSeparator />
      <DropdownMenuItem data-testid="thread-later-change" onSelect={() => void setThreadTriage(threadId, { state: "later" })}>
        When something changes
      </DropdownMenuItem>
    </>
  );
}

const TRIAGE_BUTTON =
  "flex size-6 items-center justify-center rounded-md text-text-muted hover:bg-s3-fill-2 hover:text-text data-[state=open]:bg-s3-fill-2 data-[state=open]:text-text";

/**
 * Later and Done over a To read row's right end while the pointer is on it (Idea-inbox.dc.html); a
 * put away or finished row offers the way back. Out of the tree like the options button: the row's
 * own menu has the same actions for the keyboard.
 */
function TriageButtons({ thread, actions, onMenu, menuOpen }: { thread: Thread; actions: TriageActions; menuOpen: boolean; onMenu: (open: boolean) => void }) {
  return (
    <span
      className={cn(
        "absolute inset-y-0 right-1 flex items-center gap-0.5 opacity-0 group-hover/thread:opacity-100",
        menuOpen && "opacity-100",
      )}
    >
      {actions === "inbox" ? (
        <>
          <DropdownMenu modal={false} open={menuOpen} onOpenChange={onMenu}>
            <DropdownMenuTrigger asChild>
              <button type="button" tabIndex={-1} aria-hidden="true" data-testid="thread-later" title="Later" aria-label={`Later: ${thread.title}`} className={TRIAGE_BUTTON}>
                <Icon name="clock" size="sm" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" side="right" sideOffset={30} className="min-w-52">
              <LaterItems threadId={thread.id} />
            </DropdownMenuContent>
          </DropdownMenu>
          <button
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            data-testid="thread-done"
            title="Done"
            aria-label={`Done: ${thread.title}`}
            onClick={() => void setThreadTriage(thread.id, { state: "done" })}
            className={TRIAGE_BUTTON}
          >
            <Icon name="check" size="sm" />
          </button>
        </>
      ) : (
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          data-testid="thread-back"
          title="Back to To read"
          aria-label={`Back to To read: ${thread.title}`}
          onClick={() => void setThreadTriage(thread.id, null)}
          className={TRIAGE_BUTTON}
        >
          <Icon name="undo" size="sm" />
        </button>
      )}
    </span>
  );
}

const ThreadRow = memo(function ThreadRow({
  thread,
  active,
  open,
  tree,
  parent,
  projectName,
  hold,
  triage,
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
  /** Set in the Status groups: what its row can do there. */
  triage?: TriageActions;
}) {
  const [editing, setEditing] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [laterOpen, setLaterOpen] = useState(false);
  useHold(thread.id, menuOpen || laterOpen || editing || confirming || sharing, hold);
  // Guest links are the host owner's; a paired member's call would be refused.
  const hostOwner = useIsHostOwner();
  const archived = thread.archivedAt !== undefined;
  const away = useAwayState(thread);
  // Sent to another machine: what it does there.
  const own = away === "working" ? "running" : away === "asking" ? "needs-you" : away === "failed" ? "failed" : rowGlyph(thread);
  const mark = rowMark(own, parent?.collapsedLamp ?? null);
  const marked = mark.state !== "idle";
  /** Set by the menu's Rename and Move: the menu must not take focus back from what they open. */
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
      data-own-state={own}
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
      aria-keyshortcuts={tree.movable ? `${MENU_KEYS} Alt+ArrowUp Alt+ArrowDown` : MENU_KEYS}
      onKeyDown={(e) => (opensMenu(e) ? openMenuFromKey(e, setMenuOpen) : tree.onKeyDown(e))}
      onFocus={tree.onFocus}
      onClick={(e) =>
        openThread(thread.id, thread.projectId, modHeld(e) ? { split: true } : undefined)
      }
      onDoubleClick={() => setEditing(true)}
      // AFT-639: dragged to Pinned it pins, to Chats it unpins, each at the place it is dropped on
      // (the menu's Pin/Unpin and Alt+Up/Down are the keyboard's way). Card chats move with their parent; rename's input never drags.
      draggable
      onDragStart={(e) => startThreadDrag(e, { id: thread.id, pinned }, thread.title)}
      onDragEnd={endThreadDrag}
      className={cn(
        // The menu's button takes the right edge on hover; the row's end moves in beside it.
        "flex h-8 w-full items-center gap-2.5 truncate rounded-lg px-2.5 text-left text-ui-row",
        ROW_FOCUS,
        rowTone(active),
        triage === undefined ? "group-hover/thread:pr-8" : "group-hover/thread:pr-15",
        menuOpen && "pr-8",
        laterOpen && "pr-15",
        archived && !active && "text-text-muted",
        menuOpen && !active && "bg-s3-fill text-text",
      )}
    >
      <span className={MARK_SLOT}>
        {marked ? (
          <StatusGlyph
            state={mark.state}
            {...(mark.fromChild ? { "data-testid": "thread-child-running" } : {})}
            className={cn(mark.state === "failed" && "text-status-danger", mark.state === "needs-you" && "text-status-waiting")}
          />
        ) : null}
      </span>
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
      <RowMeta thread={thread} marked={marked} triage={triage !== undefined} />
    </button>
      {parent === undefined ? null : (
        <span id={`${parent.groupId}-summary`} hidden>
          {parent.summary}
        </span>
      )}
      {triage === undefined ? null : <TriageButtons thread={thread} actions={triage} menuOpen={laterOpen} onMenu={setLaterOpen} />}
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
              "absolute top-1/2 right-1 size-6 -translate-y-1/2 text-text-muted opacity-0 hover:text-text focus-visible:opacity-100",
              // In the Status groups Later and Done take this place; a right-click opens the menu there.
              triage === undefined ? "group-hover/thread:opacity-100" : "pointer-events-none",
              menuOpen && triage === undefined && "opacity-100",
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
          {archived ? null : (
            <DropdownMenuItem data-testid="thread-menu-pin" onSelect={() => void setPinned(thread.id, !pinned).then(() => focusMovedRow(thread.id, !pinned))}>
              <Icon name={pinned ? "unpin" : "pin"} />
              {pinned ? "Unpin" : "Pin"}
            </DropdownMenuItem>
          )}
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
          {hostOwner && thread.parentThreadId === null && thread.move === undefined && !archived ? (
            <DropdownMenuItem
              data-testid="thread-menu-move"
              onSelect={() => {
                renaming.current = true;
                openThread(thread.id, thread.projectId);
                openMoveMenu(thread.id);
              }}
            >
              <Icon name="move" />
              Move…
            </DropdownMenuItem>
          ) : null}
          <SplitItem thread={thread} />
          {hostOwner ? (
            <DropdownMenuItem data-testid="thread-menu-share" onSelect={() => setSharing(true)}>
              <Icon name="publish" />
              Share
            </DropdownMenuItem>
          ) : null}
          {triage === undefined ? null : (
            <>
              <DropdownMenuSeparator />
              {triage === "marked" ? (
                <DropdownMenuItem data-testid="thread-menu-back" onSelect={() => void setThreadTriage(thread.id, null)}>
                  <Icon name="undo" />
                  Back to To read
                </DropdownMenuItem>
              ) : (
                <>
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger data-testid="thread-menu-later">
                      <Icon name="clock" />
                      Later
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent>
                      <LaterItems threadId={thread.id} />
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                  <DropdownMenuItem data-testid="thread-menu-done" onSelect={() => void setThreadTriage(thread.id, { state: "done" })}>
                    <Icon name="check" />
                    Done
                  </DropdownMenuItem>
                </>
              )}
            </>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            data-testid="thread-menu-archive"
            onSelect={() =>
              void setThreadArchived(thread.id, !archived).then((r) => {
                if (!r.ok) reportSidebarError(r.message);
              })
            }
          >
            <Icon name="archive" />
            {archived ? "Unarchive" : "Archive"}
          </DropdownMenuItem>
          <DropdownMenuItem data-testid="thread-menu-delete" variant="destructive" onSelect={() => setConfirming(true)}>
            <Icon name="delete" />
            Delete…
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
      {sharing ? <GuestLinkDialog threadId={thread.id} open onClose={() => setSharing(false)} /> : null}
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
  const now = useMinuteNow();
  // Its check already says a finished one is done: the right side says when.
  const text = state.done ? shortAgo(thread.updatedAt, now) : state.text;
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
          openThread(thread.id, thread.projectId, modHeld(e) ? { split: true } : undefined)
        }
        className={cn(
          "flex h-8 w-full items-center gap-0.5 rounded-lg pl-9 text-left text-ui-row",
          ROW_FOCUS,
          nestedTone(active),
          // The status word holds the menu's place at rest; the menu takes it on hover.
          deletable && text === "" ? "pr-8" : "pr-2.5",
          menuOpen && !active && "bg-s3-fill text-text",
        )}
      >
        <span className="flex w-5 shrink-0 items-center justify-center">
          {state.done || state.lamp !== "idle" ? (
            <RunIcon
              state={state.done ? "done" : state.lamp}
              aria-hidden="true"
              data-testid={state.done ? "thread-child-done" : undefined}
              className={cn(state.lamp === "running" && "text-text-muted")}
            />
          ) : null}
        </span>
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {text === "" ? null : (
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
            {text}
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
              <SplitItem thread={thread} />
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

/** "Open in a split": what ⌘-click on the row does, for the menu's keyboard users too. */
function SplitItem({ thread }: { thread: Thread }) {
  return (
    <DropdownMenuItem data-testid="thread-menu-split" onSelect={() => openThread(thread.id, thread.projectId, { split: true })}>
      <Icon name="splitRight" />
      Open in a split
      <DropdownMenuShortcut>
        <KbdGroup>
          <Kbd>⌘</Kbd>
          <Kbd>Click</Kbd>
        </KbdGroup>
      </DropdownMenuShortcut>
    </DropdownMenuItem>
  );
}

/**
 * Pin and Unpin move a chat's row to the other tree (Pinned's or a Threads group's), unmounting the row the
 * menu would give focus back to: the keyboard follows it to its new place, for a few frames
 * while the workspace update lands.
 */
const focusMovedRow = (threadId: string, pinned: boolean, frames = 30): void => {
  const row = document.querySelector<HTMLElement>(
    `#${SIDEBAR_ID} [data-testid="${pinned ? "sidebar-pinned" : "sidebar-recent"}"] [role="treeitem"][data-tree-id="${CSS.escape(threadId)}"]`,
  );
  if (row !== null) row.focus();
  else if (frames > 0) requestAnimationFrame(() => focusMovedRow(threadId, pinned, frames - 1));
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

/**
 * Recent's order, held still while the pointer is on the list or a row's menu, rename or delete is
 * open (owner 2026-12-14: no row jumps under the pointer). Native pointer events on purpose: a row's
 * menu is a React portal, and React's enter/leave would count the pointer on the menu as on the list.
 */
function useHeldOrder(nodes: ReadonlyArray<SidebarNode>, sortBy: SortBy, ref: RefObject<HTMLDivElement | null>, landing: boolean) {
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
  const sorted = useMemo(() => orderNodes(nodes, sortBy), [nodes, sortBy]);
  const shown = useRef<ReadonlyArray<string>>(sorted);
  // A thread moved by hand has just landed: the list is sorted anew, the pointer still on it.
  const landed = useRef(false);
  const order = (hovered || held.size > 0) && (landing || !landed.current) ? holdOrder(shown.current, sorted) : sorted;
  useLayoutEffect(() => {
    shown.current = order;
    landed.current = landing;
  });
  return { order, hold };
}

/**
 * One list of threads as a WAI-ARIA tree, in the chosen order (`orderNodes`), each with the threads
 * under it. One row is the tab stop (the last focused, else the active thread, else the first); the
 * arrow keys move and fold as `treeKeyAction` says. A parent follows the owner's last choice, else
 * opens while one under it runs or waits for the owner.
 */
export function ThreadTree({
  label,
  nodes,
  sortBy,
  projectNames,
  activeThreadId,
  openThreadIds,
  triage,
  part,
  onMove,
}: {
  /** The tree's name: "Recent" for the plain list, "Pinned", or its group's heading. */
  label: string;
  nodes: ReadonlyArray<SidebarNode>;
  sortBy: SortBy;
  /** Each row's project name, for its hover line. */
  projectNames: ReadonlyMap<string, string> | null;
  activeThreadId: string | null | undefined;
  openThreadIds: ReadonlySet<string>;
  triage?: TriageActions;
  /** The part of the sidebar it is all of: a thread held over it shows there. */
  part?: PinZone;
  /** A thread moved from the keyboard, ahead of `before` or last. */
  onMove?: (thread: Thread, before: string | null) => void;
}) {
  const choices = useExpandedChoices();
  const workspaceId = currentWorkspaceOf(useWorkspaceState()).id;
  /** What the owner picked this list by: another pick is another list, not rows that moved. */
  const chosen = `${workspaceId} ${JSON.stringify(useThreadsView())}`;
  const [focusId, setFocusId] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const drag = useThreadDrag();
  const place = drag?.place ?? null;
  const here = place !== null && part !== undefined && place.pinned === (part === "pinned");
  const { order, hold } = useHeldOrder(nodes, sortBy, ref, drag?.landing === true);
  const byId = new Map(nodes.map((n) => [n.thread.id, n]));
  const shownOrder = drag !== null && place !== null && here ? placeId(order, drag.id, place.before) : order;
  const ordered = shownOrder.map((id) => byId.get(id)).filter((n) => n !== undefined);
  /** In hand: its row is the slot it goes to, what is under it folded away. */
  const inHand = (id: string): boolean => drag?.id === id && !drag.landing;
  const expandedOf = (node: SidebarNode): boolean =>
    !inHand(node.thread.id) && node.children.length > 0 && (choices[node.thread.id] ?? defaultExpanded(node.children));
  const items: VisibleItem[] = [];
  for (const node of ordered) {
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
    movable: onMove !== undefined,
    onFocus: () => setFocusId(id),
    onKeyDown: (e) => {
      const node = byId.get(id);
      if (onMove !== undefined && node !== undefined && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        e.preventDefault();
        // As shown: the move before may still be landing.
        const i = shownOrder.indexOf(id);
        const up = e.key === "ArrowUp";
        if (up ? i > 0 : i < shownOrder.length - 1) onMove(node.thread, (up ? shownOrder[i - 1] : shownOrder[i + 2]) ?? null);
        return;
      }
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
    <div ref={ref} role="tree" aria-label={label} data-testid="thread-tree" data-part={part} className="relative flex flex-col gap-0.5">
      {part === undefined ? null : <OrderMotion order={shownOrder.join("\n")} by={chosen} />}
      {shownOrder.map((id) => {
        const node = byId.get(id);
        // From the other part: its row comes with the drop.
        if (node === undefined) return drag?.id === id ? <Slot key="slot" title={drag.title} landing={drag.landing} /> : null;
        const { thread, children } = node;
        const expanded = expandedOf(node);
        const groupId = `thread-children-${thread.id}`;
        const states = children.map(childState);
        const collapsedLamp: RunLampState | null = expanded ? null : collapsedLampOf(states);
        const name = projectNames?.get(thread.projectId);
        const projectName = name === undefined || name === "" ? undefined : name;
        return (
          <div
            key={thread.id}
            data-move={part === undefined ? undefined : thread.id}
            data-held={drag?.id !== thread.id ? undefined : drag.landing ? "landing" : "true"}
            // Held over the other part it leaves this one, but stays in the page: its drag ends on it.
            hidden={drag?.id === thread.id && place !== null && place.pinned !== (thread.pinnedAt !== undefined)}
            className={cn("flex flex-col [&[hidden]]:hidden", inHand(thread.id) && "rounded-lg bg-s3-fill [&>*]:opacity-0")}
          >
            <ThreadRow
              thread={thread}
              active={activeThreadId === thread.id}
              open={openThreadIds.has(thread.id)}
              tree={treeItem(thread.id)}
              hold={hold}
              {...(triage === undefined ? {} : { triage })}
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
                  <div className="am-collapse-inner mt-0.5 flex min-w-0 flex-col gap-0.5">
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

/** The outline of a section a dragged chat would be dropped on (AFT-639). */
export const DROP_OVER = "bg-s3-fill ring-1 ring-ring/60 ring-inset";

/** Where a thread from the other part goes: empty while it is in hand, its name once let go. */
function Slot({ title, landing }: { title: string; landing: boolean }) {
  return (
    <div data-testid="thread-slot" data-move="slot" aria-hidden="true" className="flex h-8 shrink-0 items-center gap-2.5 rounded-lg bg-s3-fill px-2.5 text-ui-row text-text">
      <span className={MARK_SLOT} />
      <span className={cn("min-w-0 truncate", !landing && "opacity-0")}>{title}</span>
    </div>
  );
}

/** A part of the sidebar threads are moved in by hand. */
export interface MovePart {
  readonly zone: PinZone;
  /** All its threads, a filter's too. */
  readonly nodes: ReadonlyArray<SidebarNode>;
  readonly sortBy: SortBy;
  /** Its list takes a thread at a place; else it only pins or unpins (a grouped or folded list). */
  readonly placed: boolean;
  /** The place a thread from the other part has in it while the part sorts itself; undefined: the pointer says. */
  readonly sortedBefore?: (id: string) => string | null;
}

const treeOf = (section: Element): HTMLElement | null => {
  const tree = section.querySelector<HTMLElement>('[role="tree"][data-part]');
  // Folded away: no place to point at.
  return tree === null || tree.offsetParent === null ? null : tree;
};

/** The threads of a list as they stand, the one held among them. Their places at rest: rows still sliding do not count. */
const rowsOf = (tree: HTMLElement, held: string) =>
  [...tree.querySelectorAll<HTMLElement>(":scope > [data-move]")]
    .filter((el) => el.offsetParent !== null)
    .map((el) => ({ id: el.dataset["move"] === "slot" ? held : el.dataset["move"]!, top: el.offsetTop, height: el.offsetHeight }));

/** One call at a time: each says how its whole part stands. */
let sent: Promise<unknown> = Promise.resolve();
const inTurn = <T,>(call: () => Promise<T>): Promise<T> => {
  const next = sent.then(call);
  sent = next.catch(() => undefined);
  return next;
};

/** Moves the thread there: shown at once, and back where it was when the host does not take it. */
const moveThread = async (drag: ThreadDrag & { readonly title: string }, place: ThreadPlace, part: MovePart, shown: ReadonlyArray<string>): Promise<void> => {
  // Pinned always keeps the owner's order; Threads does once it is sorted by hand.
  const byHand = place.pinned || part.sortBy === "manual" || !drag.pinned;
  const order = orderWith(orderNodes(part.nodes, part.sortBy), shown, drag.id, place.before);
  const from = document.activeElement;
  const done = landThread(drag, place);
  const placed = byHand ? await inTurn(() => placeThread(drag.id, place.pinned, order)) : null;
  const ok = byHand ? placed !== null : await inTurn(() => setPinned(drag.id, place.pinned));
  if (ok) await awaitPlace(drag.id, place.pinned, placed?.position ?? null);
  done();
  if (!ok) return;
  if (byHand && !place.pinned && part.sortBy !== "manual") setThreadsView({ sortBy: "manual" });
  // The owner may have gone on to a menu or the composer meanwhile: the keyboard stays there.
  const at = document.activeElement;
  if (at === null || at === document.body || at === from) focusMovedRow(drag.id, place.pinned);
};

/**
 * A section's drop handlers for a dragged chat (AFT-639), whether one that only changes its pin is
 * over it, and its list's keyboard moves. The keyboard follows the row to its new place.
 */
export function usePinDrop(part: MovePart) {
  const [over, setOver] = useState(false);
  const latest = useRef(part);
  useLayoutEffect(() => {
    latest.current = part;
  });
  const { zone } = part;
  const handlers = useMemo(() => {
    const pins = zone === "pinned";
    return pinDropHandlers(
      zone,
      (e, drag): DropAnswer => {
        const { placed, sortedBefore } = latest.current;
        const tree = placed ? treeOf(e.currentTarget) : null;
        if (tree === null) return drag.pinned === pins ? null : "pin";
        if (drag.pinned !== pins && sortedBefore !== undefined) return { pinned: pins, before: sortedBefore(drag.id) };
        return { pinned: pins, before: beforeAt(rowsOf(tree, drag.id), drag.id, e.clientY - tree.getBoundingClientRect().top) };
      },
      (drag, answer) => {
        if (answer === "pin") {
          endThreadDrag();
          void setPinned(drag.id, pins).then(() => focusMovedRow(drag.id, pins));
          return;
        }
        // Let go where it was.
        if (drag.pinned === pins && drag.home === answer.before) return endThreadDrag();
        const tree = document.querySelector<HTMLElement>(`#${SIDEBAR_ID} [role="tree"][data-part="${zone}"]`);
        const rows = tree === null ? [] : rowsOf(tree, drag.id).map((r) => r.id);
        void moveThread(drag, answer, latest.current, rows);
      },
      setOver,
    );
  }, [zone]);
  const move = useCallback((thread: Thread, before: string | null) => {
    const tree = document.querySelector<HTMLElement>(`#${SIDEBAR_ID} [role="tree"][data-part="${latest.current.zone}"]`);
    if (tree === null) return;
    const pinned = latest.current.zone === "pinned";
    void moveThread({ id: thread.id, pinned, title: thread.title }, { pinned, before }, latest.current, rowsOf(tree, thread.id).map((r) => r.id));
  }, []);
  return [over, handlers, move] as const;
}
