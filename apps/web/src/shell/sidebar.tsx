import {
  ChartColumnIcon,
  ChevronDownIcon,
  FolderIcon,
  GitBranchIcon,
  LayoutDashboardIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  SquarePenIcon,
} from "lucide-react";
import type { Thread } from "@aftermath/contracts";
import { type ReactNode, useRef, useState } from "react";
import { rename, useSidebarError, useWorkspace } from "@/data/store";
import {
  activeProjectId,
  addProjectAndOpen,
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
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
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

function statusText({ status, info }: AppInfoState): string {
  if (status === "connected" && info) return `Connected · v${info.version}`;
  if (status === "connecting") return "Connecting…";
  return "Disconnected";
}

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
  const pending = useRef(false);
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
          "ml-3 h-8 w-[calc(100%-0.75rem)] rounded-md border bg-surface px-2 text-sm text-text outline-none",
          invalid ? "border-danger" : "border-border",
        )}
      />
    );
  }
  return (
    <button
      type="button"
      data-testid="thread-row"
      data-thread-id={thread.id}
      data-status={thread.status}
      aria-current={active ? "true" : undefined}
      data-open={open ? "true" : "false"}
      onClick={(e) =>
        openThread(thread.id, thread.projectId, e.metaKey ? { split: true } : undefined)
      }
      onDoubleClick={() => setEditing(true)}
      className={cn(
        "ml-3 flex h-8 w-[calc(100%-0.75rem)] items-center gap-2 truncate rounded-md px-2 text-left text-sm text-text hover:bg-surface",
        active ? "bg-surface" : open && "bg-surface/50",
      )}
    >
      {thread.status !== "idle" ? (
        <span
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            thread.status === "running" ? "bg-ok" : "bg-accent",
          )}
        />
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
            <GitBranchIcon data-testid="sidebar-thread-worktree-icon" aria-hidden="true" className="size-3.5" />
          ) : (
            <GitBranchIcon aria-hidden="true" className="size-3.5" />
          )}
        </span>
      ) : null}
      <span className="truncate">{thread.title}</span>
    </button>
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

      <div className="mt-5 flex min-h-0 flex-1 flex-col px-4">
        <div className="flex items-center justify-between">
          <div className="text-xs font-medium tracking-wide text-text-muted">Projects</div>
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
          <div data-testid="projects-empty" className="no-drag mt-3 flex flex-col items-start gap-2">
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
            {projects.map(({ project, threads }) => (
              <div key={project.id} className="flex flex-col gap-0.5">
                {/* Each project opens its own board from its row (the old global Board button is gone). */}
                <div className="group/project relative flex items-center rounded-md hover:bg-surface">
                  <button
                    type="button"
                    data-testid="project-row"
                    data-project-id={project.id}
                    title={project.path}
                    onClick={() => openDraft(project.id)}
                    className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 pr-8 text-left text-sm font-medium text-text"
                  >
                    <FolderIcon className="size-4 shrink-0 text-text-muted" />
                    <span className="truncate">{project.name}</span>
                  </button>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        data-testid="project-board"
                        data-project-id={project.id}
                        variant="ghost"
                        size="icon"
                        aria-label={`Open board for ${project.name}`}
                        onClick={() => openBoard(project.id)}
                        className="absolute right-1 size-6 text-text-muted opacity-0 group-hover/project:opacity-100 focus-visible:opacity-100"
                      >
                        <LayoutDashboardIcon className="size-4" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="right">Board</TooltipContent>
                  </Tooltip>
                </div>
                {threads.map((t) => (
                  <ThreadRow
                    key={t.id}
                    thread={t}
                    active={dock.activeThreadId === t.id}
                    open={dock.openThreadIds.has(t.id)}
                  />
                ))}
              </div>
            ))}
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
