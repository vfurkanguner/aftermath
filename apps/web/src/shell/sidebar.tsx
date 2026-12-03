import {
  ChartColumnIcon,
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
} from "lucide-react";
import type { Thread } from "@aftermath/contracts";
import { type ReactNode, useCallback, useRef, useState, useSyncExternalStore } from "react";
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { RunLamp, threadLampState } from "@/components/run-lamp";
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
const deleteText = (thread: Thread): string =>
  `Its messages, attachments and usage history are deleted with it${
    thread.queue === undefined ? "" : `, and its ${thread.queue.length} queued message(s) are never sent`
  }. This cannot be undone.${
    thread.worktree === undefined ? "" : ` Its worktree (${thread.worktree.branch}) stays on disk.`
  }`;

function ThreadRow({
  thread,
  active,
  open,
}: {
  thread: Thread;
  /** The thread of the single active panel. */
  active: boolean;
  /** Open in some panel. */
  open: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [refused, setRefused] = useState<"busy" | "card" | null>(null);
  /** Set by the menu's Rename: the menu must not take focus back from the input it opens. */
  const renaming = useRef(false);
  const pending = useRef(false);
  const pinned = thread.pinnedAt !== undefined;
  const confirmDelete = async () => {
    setDeleting(true);
    const result = await deleteThread(thread.id).finally(() => setDeleting(false));
    if (result === "ok") {
      setConfirming(false);
      // Its terminals (column tabs, dock panels and PTYs the server still holds) end with it.
      await closeChatTerminals(thread.id).catch(() => undefined);
      closeThreadPanels(thread.id);
    } else if (result === "error") {
      setConfirming(false);
    } else {
      setRefused(result);
    }
  };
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
          "ml-3 h-9 w-[calc(100%-0.75rem)] rounded-md border bg-surface px-2 text-sm text-text outline-none",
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
      onClick={(e) =>
        openThread(thread.id, thread.projectId, e.metaKey ? { split: true } : undefined)
      }
      onDoubleClick={() => setEditing(true)}
      className={cn(
        "flex h-9 w-full items-center gap-2 truncate rounded-md pr-8 pl-2 text-left text-sm text-text hover:bg-surface",
        active ? "bg-surface" : open && "bg-surface/50",
        menuOpen && "bg-surface",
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
            onSelect={() => {
              setRefused(null);
              setConfirming(true);
            }}
          >
            <Trash2Icon />
            Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <ConfirmDialog
        open={confirming}
        title={`Delete “${thread.title}”?`}
        description={deleteText(thread)}
        confirmLabel="Delete chat"
        danger
        busy={deleting}
        testId="thread-delete-dialog"
        onConfirm={() => void confirmDelete()}
        onCancel={() => setConfirming(false)}
      >
        {refused === null ? null : (
          <div data-testid="thread-delete-refused" className="text-sm text-danger">
            {DELETE_REFUSED[refused]}
          </div>
        )}
      </ConfirmDialog>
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
          className="h-9 justify-start gap-2 px-3 text-text"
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
            className="h-9 flex-1 justify-start gap-2 px-3 text-text"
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
                className="size-9 shrink-0 text-text-muted"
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
              className="h-9 justify-start gap-2 px-3 text-text"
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
          <div className="text-xs font-medium text-text-muted">Projects</div>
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
                  <div className="group/project relative flex items-center rounded-md hover:bg-surface">
                    <button
                      type="button"
                      data-testid="project-row"
                      data-project-id={project.id}
                      data-open={open ? "true" : "false"}
                      aria-expanded={open}
                      aria-controls={listId}
                      title={project.path}
                      onClick={() => toggleCollapsed(project.id)}
                      className="flex h-9 min-w-0 flex-1 items-center gap-1.5 rounded-md pr-16 pl-1 text-left text-sm font-medium text-text"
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
                    <div className="flex min-h-0 flex-col gap-0.5 overflow-hidden pb-1">
                      {threads.map((t) => (
                        <ThreadRow
                          key={t.id}
                          thread={t}
                          active={dock.activeThreadId === t.id}
                          open={dock.openThreadIds.has(t.id)}
                        />
                      ))}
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
