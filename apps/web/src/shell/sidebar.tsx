import { KEEP_AWAKE_MODES, type KeepAwakeMode, type Thread } from "@aftermath/contracts";
import {
  Fragment,
  type KeyboardEvent,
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
  closeThreadPanels,
  openBoard,
  openDraft,
  openThread,
  openFromTerminal,
  useDockState,
} from "@/dock/dock-store";
import { peekProjectHead } from "@/data/project-head";
import type { AppInfoState } from "@/rpc/use-app-info";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { call } from "@/data/connection";
import { KEEP_AWAKE_LABEL, KEEP_AWAKE_LID_NOTE, KEEP_AWAKE_MODE_LABEL } from "@/settings/power-section";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { RunIcon, RunLamp, type RunLampState, threadLampState } from "@/components/run-lamp";
import { TintedIcon } from "@/components/ui/tinted-icon";
import { StatusBadge } from "@/components/ui/status";
import { hueOf, type Hue } from "@/components/ui/hue";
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
  type BoardMember,
  BoardButton,
  FooterIcons,
  NEW_CHAT_MENU_TRIGGER,
  NewChatButton,
  PanelSection,
  ProjectHeader,
  RunningList,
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
import { useOutsideLists } from "./global-lists";
import { outsideCount } from "./global-list-words";
import { Icon, type IconName } from "@/components/ui/icon";
import { useAppSettings } from "@/data/accounts";
import { isRemoteWindow, useIsHostOwner } from "@/remote/remote-config";
import { TOAST_RESERVE_CLASS } from "./toast-layout";
import { SIDEBAR_ID } from "@/side/ids";
import { useSideLayout } from "@/side/side-layout-store";
import { SubagentLines } from "./subagent-lines";
import { revealRailProject, selectRailProject, useRailProject, visibleProjects } from "./rail-store";
import {
  PERSONAL_WORKSPACE,
  currentWorkspaceOf,
  projectsInWorkspace,
  selectWorkspace,
  useWorkspaceState,
} from "./workspace-store";
import { addLocalProject } from "./add-local-project";
import { ProjectContextMenu, ProjectGitLine } from "./project-git-line";

/**
 * The cup beside the server status: Settings › Power's "Keep the Mac awake", changed right here
 * from its menu (owner request 2026-12-05). Lit while the Mac is kept awake, dim while it may
 * sleep. Nothing on a host's window (its settings are the host's).
 */
function KeepAwakeMark() {
  const settings = useAppSettings();
  if (settings === null || isRemoteWindow()) return null;
  const awake = settings.keepingAwake === true;
  const mode = settings.power.keepAwake;
  const hint = !awake
    ? "Not keeping the Mac awake"
    : mode === "always"
      ? "Keeping the Mac awake while Aftermath is open"
      : "Keeping the Mac awake while Claude works";
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button
              data-testid="keep-awake-mark"
              data-awake={awake}
              variant="ghost"
              size="icon"
              aria-label={KEEP_AWAKE_LABEL}
              className={cn("size-8 shrink-0", awake ? "text-text-muted" : "text-text-muted/40")}
            >
              <Icon name="keepAwake" />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="top">{hint}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent side="top" align="start" className="w-72">
        <DropdownMenuLabel>{KEEP_AWAKE_LABEL}</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={mode}
          onValueChange={(v) => void call((c) => c.UpdateSettings({ power: { keepAwake: v as KeepAwakeMode } }))}
        >
          {KEEP_AWAKE_MODES.map((m) => (
            <DropdownMenuRadioItem key={m} value={m} data-testid={`keep-awake-menu-${m}`}>
              {KEEP_AWAKE_MODE_LABEL[m]}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <div className="px-2 py-1.5 text-[11px] text-text-muted">{KEEP_AWAKE_LID_NOTE}</div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The open sidebar's width: the CSS variable the content is laid out with. */
const SIDEBAR_OPEN_WIDTH = "var(--sidebar-width)";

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
/** A dock tab's "Reveal in sidebar" unfolds the project (and a card chat's parent) first. */
const onReveal = (e: Event): void => {
  const t = (e as CustomEvent<SidebarRevealTarget>).detail;
  if (t.kind !== "thread" && t.kind !== "project") return;
  // A rail pick of another project would hide the target: the pick follows it.
  revealRailProject(t.projectId);
  if (collapsed.has(t.projectId)) toggleCollapsed(t.projectId);
  if (t.kind === "thread" && t.parentThreadId !== undefined) setExpandedChoice(t.parentThreadId, true);
};
const useCollapsedProjects = (): ReadonlySet<string> =>
  useSyncExternalStore(
    useCallback((l: () => void) => {
      collapsedListeners.add(l);
      return () => collapsedListeners.delete(l);
    }, []),
    () => collapsed,
  );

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
  const text = shortAgo(iso, useMinuteNow());
  if (text === "") return null;
  return (
    <span
      data-testid="thread-time"
      data-time={text}
      aria-hidden="true"
      className={cn("am-row-time shrink-0 text-ui-xs whitespace-nowrap text-text-muted tabular-nums", className)}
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
          "ml-3 h-8 w-[calc(100%-0.75rem)] rounded-[7px] border bg-surface px-2 text-[13px] text-text outline-none focus:border-ring",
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
        "flex h-8 w-full items-center gap-2 truncate rounded-[7px] pr-8 pl-2 text-left text-[13px] text-text hover:bg-surface",
        ROW_FOCUS,
        // Room for the caret on the left and the count before the menu slot.
        parent !== undefined && "pr-14 pl-6",
        active ? "bg-selected-row hover:bg-transparent" : open && "bg-surface/50",
        menuOpen && !active && "bg-surface",
      )}
    >
      {/* A fixed slot: a quiet chat shows a muted chat glyph, so every title lines up. */}
      <RunIcon state={threadLampState(thread.status)} idleIcon="chat" />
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
      <span className="min-w-0 flex-1 truncate">{thread.title}</span>
      <RowTime iso={thread.updatedAt} />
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
            className="absolute top-1/2 left-0.5 flex size-5 -translate-y-1/2 items-center justify-center rounded text-text-muted hover:text-text"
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
          {/* Left of the pin and menu slot, so pinning or hovering never moves it. */}
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 right-8 flex -translate-y-1/2 items-center gap-1.5 text-[11px] text-text-muted tabular-nums"
          >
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
        </>
      )}
      {/* A pinned chat shows its pin at rest; hovering the row (or the open menu) swaps in the menu. */}
      {pinned ? (
        <Icon
          name="pin"
          size="auto"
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
            // The row opens this menu from the keyboard (`opensMenu`); see there.
            tabIndex={-1}
            aria-hidden="true"
            aria-label={`Chat options for ${thread.title}`}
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
          "flex h-7 w-full items-center gap-2 rounded-[7px] pl-2 text-left text-[13px] text-text-muted hover:bg-surface hover:text-text",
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
      const action = treeKeyAction(items, id, e.key as TreeKey);
      // At the tree's ends Up and Down go on to the projects around it (`moveAcrossRows`).
      if (action === null && (e.key === "ArrowDown" || e.key === "ArrowUp")) return;
      e.preventDefault();
      if (action === null) {
        // Left on a chat with nothing to fold goes up to its project's row.
        if (e.key === "ArrowLeft" && items.find((i) => i.id === id)?.parentId === null) {
          ref.current
            ?.closest('[data-testid="project-group"]')
            ?.querySelector<HTMLElement>('[data-testid="project-row"]')
            ?.focus();
        }
        return;
      }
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
        const states = children.map(childState);
        const collapsedLamp: RunLampState | null = expanded ? null : collapsedLampOf(states);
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
function ThreadListScroller({ children }: { children: ReactNode }) {
  const toastShowing = useToasts().shown.length > 0;
  return (
    <div
      data-testid="sidebar-list"
      onKeyDown={moveAcrossRows}
      className={cn("no-drag mt-2 flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto", toastShowing && TOAST_RESERVE_CLASS)}
    >
      {children}
    </div>
  );
}

/** The global section's rows (Search, Scheduled, Machines, From terminal): one look. */
const GLOBAL_ROW = "h-8 justify-start gap-2 rounded-md px-1 text-ui-base text-text";
/** A row's count on its right, in the same small muted figures everywhere. */
const ROW_COUNT = "ml-auto text-ui-xs text-text-muted tabular-nums";

/**
 * A global row's leading mark, one 24 px slot for every row (UI 10): a destination (Usage,
 * Scheduled, Machines, From terminal) gets its own tinted tile so the eye finds it by colour; an
 * action (Search, New chat) a plain glyph in the same slot, so every label starts at one edge.
 */
function RowMark({ name, hue }: { name: IconName; hue?: Hue }) {
  if (hue !== undefined) return <TintedIcon name={name} hue={hue} size="sm" />;
  return (
    <span aria-hidden="true" className="inline-flex size-6 shrink-0 items-center justify-center text-text-muted">
      <Icon name={name} />
    </span>
  );
}

/**
 * UI 10: what moves right now, beside "Projects": the chats waiting for the owner (a button that
 * opens the next one, every press walks on) and how many run. Nothing while all is quiet.
 */
function ActivitySummary({
  projects,
  activeThreadId,
}: {
  projects: ReadonlyArray<{ readonly threads: ReadonlyArray<Thread> }>;
  activeThreadId: string | null | undefined;
}) {
  const waiting = needsYouChats(projects);
  const { running } = activityOf(projects.flatMap(({ threads }) => threads));
  if (waiting.length === 0 && running === 0) return null;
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
      {running === 0 ? null : (
        <StatusBadge
          data-testid="sidebar-running"
          data-count={running}
          aria-label={`${running} running`}
          tone="running"
          className="tabular-nums"
        >
          <Icon name="running" />
          {running}
        </StatusBadge>
      )}
    </div>
  );
}

/**
 * UI 1: Scheduled tasks and From terminal, every project's, as one entry each under Usage (they
 * were rows under every project). Each opens its dock panel, grouped by project inside, and
 * counts beside its name: the tasks with a next run, the sessions found. The owner's only: their
 * RPCs are owner-only (decisions 2026-12-06).
 */
function GlobalListEntries({ projectIds }: { readonly projectIds: ReadonlyArray<string> }) {
  // Scheduled and Machines moved to the rail (Sidebar rail v2); From terminal stays here.
  const sessions = outsideCount(useOutsideLists(projectIds, true));
  return (
    <>
      <Button data-testid="open-from-terminal" onClick={openFromTerminal} variant="ghost" className={GLOBAL_ROW}>
        <RowMark name="fromTerminal" hue="amber" />
        From terminal
        {sessions > 0 ? (
          <span data-testid="from-terminal-count" aria-label={`${sessions} sessions`} className={ROW_COUNT}>
            {sessions}
          </span>
        ) : null}
      </Button>
    </>
  );
}

/** + beside "Recent": add a project (the same action as the empty state's button). */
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
 * The project's shared-board people: only an organization workspace shares a board, and this
 * build has none yet (Goal 5), so every board is local and the header shows no avatars.
 */
const NO_MEMBERS: ReadonlyArray<BoardMember> = [];

export function Sidebar({ app }: { app: AppInfoState }) {
  const { info } = app;
  const workspace = useWorkspace();
  const dock = useDockState();
  // Scheduled and From terminal are the owner's (their RPCs are owner-only): hidden for a grantee.
  const hostOwner = useIsHostOwner();
  const error = useSidebarError();
  const { leftOpen } = useSideLayout();
  const allProjects = workspace?.projects ?? [];
  // The rail's pick (Sidebar rail v2): All, or one project's chats only.
  const railProject = useRailProject();
  // The current workspace's boards only (Workspaces: Personal and organizations).
  const workspaces = useWorkspaceState();
  const currentWorkspace = currentWorkspaceOf(workspaces);
  const projects = visibleProjects(projectsInWorkspace(allProjects, workspaces, currentWorkspace.id), railProject);
  const collapsedProjects = useCollapsedProjects();
  useEffect(() => {
    window.addEventListener(SIDEBAR_REVEAL_EVENT, onReveal);
    return () => window.removeEventListener(SIDEBAR_REVEAL_EVENT, onReveal);
  }, []);
  const projectIds = useMemo(() => allProjects.map(({ project }) => project.id), [allProjects]);
  // A chat opened in another project (the bell, Spotlight, a dock tab) moves the rail's pick to
  // it, so its row shows. Only when the active chat changes: picking a tile afterwards still holds.
  const activeChatProject = allProjects.find(({ threads }) => threads.some((t) => t.id === dock.activeThreadId))?.project.id;
  useEffect(() => {
    if (activeChatProject !== undefined) revealRailProject(activeChatProject);
  }, [activeChatProject, dock.activeThreadId]);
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
      <div className="flex h-full w-(--sidebar-width) flex-col border-r border-border bg-sidebar">
      <div className="drag-region h-7 shrink-0" />
      {/* UI v2: the project, New chat and its board on top. */}
      <div data-testid="sidebar-panel-top" className="no-drag flex flex-col gap-2.5 px-3 pt-2">
        <ProjectHeader
          project={current?.project}
          members={NO_MEMBERS}
          wrap={current === undefined ? undefined : (row) => <ProjectContextMenu projectId={current.project.id}>{row}</ProjectContextMenu>}
        />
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
        {current === undefined ? null : <BoardButton project={current.project} threads={current.threads} />}
      </div>
      {/* Search, Scheduled, Machines and Settings live in the rail (rail.tsx, Sidebar rail v2). */}
      <div className="no-drag mt-3 flex flex-col gap-0.5 px-2">
        {hostOwner ? <GlobalListEntries projectIds={projectIds} /> : null}
      </div>

      {/* The same 8 px gutter as the rows above, so marks and names line up down the column. */}
      <div className="mt-2 flex min-h-0 flex-1 flex-col px-2">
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
                selectRailProject(null);
              }}
              className="h-8 gap-2 px-3 text-ui-sm"
            >
              Go to Personal
            </Button>
          </div>
        ) : projects.length === 0 ? (
          <div className="flex flex-col">
            <PanelSection title="Recent">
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
          <ThreadListScroller>
            <RunningList
              projects={projects}
              activeThreadId={dock.activeThreadId}
              time={(iso) => <RowTime iso={iso} className="pt-px" />}
            />
            <PanelSection title="Recent" testId="sidebar-recent">
              <ActivitySummary projects={projects} activeThreadId={dock.activeThreadId} />
              <AddProjectButton />
            </PanelSection>
            {projects.map(({ project, threads }) => {
              const open = !collapsedProjects.has(project.id);
              const listId = `project-threads-${project.id}`;
              const hue = hueOf(project.id);
              // Folded, the row still says what moves inside it.
              const activity = open ? null : activityOf(threads);
              const lamp = activity === null ? "idle" : activityLamp(activity);
              return (
                <div key={project.id} data-testid="project-group" data-project-id={project.id} className="flex flex-col">
                  {/* The row folds its chats away; + starts a new chat in it, the board opens on hover. */}
                  <div className="group/project relative flex items-center rounded-[7px] hover:bg-surface">
                    <ProjectContextMenu projectId={project.id}>
                      <button
                        type="button"
                        data-testid="project-row"
                        data-nav-row=""
                        data-project-id={project.id}
                        data-hue={hue}
                        data-open={open ? "true" : "false"}
                        aria-expanded={open}
                        aria-controls={listId}
                        aria-describedby={activity === null || lamp === "idle" ? undefined : `${listId}-activity`}
                        // The full name (truncated in the row) and where it lives.
                        title={`${project.name}\n${project.path}`}
                        onClick={() => toggleCollapsed(project.id)}
                        onKeyDown={(e) => {
                          if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
                          // Right opens the project, then steps into its first chat; Left folds it.
                          if (e.key === "ArrowRight") {
                            e.preventDefault();
                            if (!open) toggleCollapsed(project.id);
                            else document.getElementById(listId)?.querySelector<HTMLElement>(NAV_ROW)?.focus();
                          } else if (e.key === "ArrowLeft" && open) {
                            e.preventDefault();
                            toggleCollapsed(project.id);
                          }
                        }}
                        className={cn(
                          "flex h-8 min-w-0 flex-1 items-center gap-2 rounded-[7px] pr-16 pl-1 text-left text-ui-base font-semibold text-text",
                          ROW_FOCUS,
                        )}
                      >
                        <Icon
                          name="chevronRight"
                          size="sm"
                          aria-hidden="true"
                          className={cn(
                            "shrink-0 text-text-muted transition-transform duration-(--motion-fast) ease-(--motion-easing)",
                            open && "rotate-90",
                          )}
                        />
                        {/* UI 10: the project's own colour (from its id, so a rename keeps it). */}
                        <TintedIcon name="folder" hue={hue} size="sm" data-testid="project-mark" />
                        <span className="min-w-0 truncate">{project.name}</span>
                        {activity === null || lamp === "idle" ? null : (
                          <span
                            id={`${listId}-activity`}
                            data-testid="project-activity"
                            aria-label={activityText(activity)}
                            className="ml-auto flex shrink-0 items-center gap-1 text-ui-xs font-normal text-text-muted tabular-nums"
                          >
                            <RunIcon state={lamp} aria-hidden="true" />
                            {activity.running + activity.needsYou}
                          </span>
                        )}
                      </button>
                    </ProjectContextMenu>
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
                            className="size-6 text-text-muted opacity-0 group-hover/project:opacity-100 focus-visible:opacity-100 data-revealed:opacity-100"
                          >
                            <Icon name="board" />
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
                            <Icon name="add" />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent side="right">New chat</TooltipContent>
                      </Tooltip>
                    </div>
                  </div>
                  <ProjectGitLine projectId={project.id} projectName={project.name} open={open} />
                  {/* Folded with a grid-rows transition, so the list's height animates without measuring. */}
                  <div
                    id={listId}
                    inert={!open}
                    className={cn(
                      // `visibility` transitions with the rows, so a fold animates closed and then
                      // hides its chats (a 0fr row only clips them: they kept their boxes and read
                      // as shown, the fix 988f1136 made for card chats).
                      "grid transition-[grid-template-rows,visibility] duration-(--motion-base) ease-(--motion-easing)",
                      open ? "visible grid-rows-[1fr]" : "invisible grid-rows-[0fr]",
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

      {/* UI v2: the 5-hour bar, then the account with Pull requests and Docs beside it. */}
      <div data-testid="sidebar-footer" className="no-drag flex flex-col gap-3 border-t border-border p-3">
        <UsageBar />
        <div className="flex items-center gap-0.5">
          <AccountButton app={app} owner={hostOwner && !isRemoteWindow()} />
          <span className="flex-1" />
          <FooterIcons project={current?.project} />
          <KeepAwakeMark />
        </div>
      </div>
      </div>
    </aside>
  );
}
