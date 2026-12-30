import { isGeneralProject } from "@aftermath/contracts";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useSidebarError, useWorkspace } from "@/data/store";
import { activeProjectId, openArtifacts, openDraft, openScheduled, openSkills, useDockState } from "@/dock/dock-store";
import { peekProjectHead } from "@/data/project-head";
import type { AppInfoState } from "@/rpc/use-app-info";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { openShareProject } from "@/org/org-sheets";
import { cn } from "@/lib/utils";
import {
  AccountButton,
  BoardCard,
  FooterPlaces,
  NavRow,
  NEW_CHAT_MENU_TRIGGER,
  NewChatButton,
  PanelSection,
  SidebarIconButton,
  WorkspaceHeader,
} from "./sidebar-panel";
import { NeedsYouBell } from "./needs-you-bell";
import { buildSidebarTree, type SidebarNode } from "./sidebar-tree";
import { pruneExpandedChoices, setExpandedChoice } from "./sidebar-expanded";
import { SIDEBAR_REVEAL_EVENT, type SidebarRevealTarget } from "./sidebar-reveal";
import { useToasts } from "@/board/toast-store";
import { Icon } from "@/components/ui/icon";
import { isRemoteWindow, useIsHostOwner } from "@/remote/remote-config";
import { TOAST_RESERVE_CLASS } from "./toast-layout";
import { SIDEBAR_ID } from "@/side/ids";
import { useSideLayout } from "@/side/side-layout-store";
import { openProjectAccordion } from "./project-accordions";
import {
  recentChats,
  reviewsWaiting,
  runningChats,
  selectedBoardId,
  splitArchivedBoards,
  splitPinned,
} from "./sidebar-panel-words";
import { useScheduledLists } from "./global-lists";
import { scheduledCount } from "./global-list-words";
import { formatShortcut } from "@/dock/shortcuts";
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
import { useMoveMotion } from "./sidebar-move-motion";
import { useThreadDrag } from "./sidebar-pin-drag";

import { BotsSection } from "@/bots/bot-list";
import { useSidebarList } from "./list-switch";
import { ThreadsSection } from "./sidebar-threads";
import { DROP_OVER, moveAcrossRows, ROW_FOCUS, ThreadTree, usePinDrop } from "./sidebar-rows";
import { clearFilters, setThreadsView, useThreadsView } from "./sidebar-view";
import { ThreadPlaces } from "./thread-place";
import { NightCard } from "@/night/night-card";

/** The open sidebar's width: the CSS variable the content is laid out with. */
const SIDEBAR_OPEN_WIDTH = "var(--sidebar-width)";

/**
 * A dock tab's "Reveal in sidebar": the target's project opens (for the list by project) and a card
 * thread's parent too. A project's own row is only there by project, so its reveal groups so.
 */
const onReveal = (e: Event): void => {
  const t = (e as CustomEvent<SidebarRevealTarget>).detail;
  if (t.kind !== "thread" && t.kind !== "project") return;
  openProjectAccordion(t.projectId);
  if (t.kind === "project") setThreadsView({ groupBy: "project" });
  // Whatever hides the thread's row gives way: the filters, and the folded Later and Done.
  if (t.kind === "thread") {
    clearFilters();
    for (const group of ["later", "done"]) openProjectAccordion(`sidebar-group-${group}`);
  }
  if (t.kind === "thread" && t.parentThreadId !== undefined) setExpandedChoice(t.parentThreadId, true);
};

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
 * Pinned (UI v3): above Threads, whatever its grouping and filters; its heading folds it (a caret
 * shows on hover, and while it is folded). Pinned threads (with their card threads) leave Threads for it.
 */
function PinnedSection({ nodes, ...tree }: { nodes: ReadonlyArray<SidebarNode> } & Pick<Parameters<typeof ThreadTree>[0], "projectNames" | "activeThreadId" | "openThreadIds">) {
  const [open, setOpen] = useState(true);
  // A chat dropped anywhere on it (its heading too, folded or not) is pinned.
  const [over, drop, move] = usePinDrop({ zone: "pinned", nodes, sortBy: "activity", placed: true });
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
        className={cn("group/pinned flex h-7 shrink-0 items-center gap-2.5 rounded-lg px-2.5 text-left text-ui-sm text-s3-muted hover:bg-s3-fill hover:text-text", ROW_FOCUS)}
      >
        <span aria-hidden="true" className="flex size-4.5 shrink-0 items-center justify-center">
          <Icon name="pin" size="sm" />
        </span>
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
      <div hidden={!open} className="flex flex-col [&[hidden]]:hidden">
        <ThreadTree label="Pinned" nodes={nodes} sortBy="activity" part="pinned" onMove={move} {...tree} />
      </div>
    </section>
  );
}

/**
 * While a chat from Chats is dragged and nothing is pinned yet (so there is no Pinned section),
 * a Pinned drop zone stands in for it; it goes with the drag.
 */
function PinnedDropZone() {
  const [over, drop] = usePinDrop({ zone: "pinned", nodes: [], sortBy: "activity", placed: false });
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
  const { archived: showArchived } = useThreadsView();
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
  // Pinned threads (with their card threads) get their own list above Threads.
  const { pinned, recent } = useMemo(() => {
    // A bot's conversation is in the other list.
    const split = splitPinned(recentChats(chatSources).filter((t) => t.bot === undefined));
    return { pinned: buildSidebarTree(split.pinned), recent: buildSidebarTree(split.recent, showArchived) };
  }, [chatSources, showArchived]);
  const sourceProjects = useMemo(() => chatSources.map(({ project }) => project), [chatSources]);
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
  const shownList = useSidebarList();
  const botProjects = useMemo(() => new Set(projects.map(({ project }) => project.id)), [projects]);
  const lists = useRef<HTMLDivElement>(null);
  useMoveMotion(lists);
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
          {/* Artifacts show only in the window of the Mac that holds them. */}
          {ownWindow ? <NavRow testId="sidebar-artifacts" icon="artifact" label="Artifacts" current={dock.activeKind === "artifacts"} onClick={openArtifacts} /> : null}
          {/* Skills and Plugins read and switch the host owner's ~/.claude: this Mac's own window only. */}
          {ownWindow ? (
            <NavRow
              testId="sidebar-skills"
              icon="skills"
              label="Skills and plugins"
              current={dock.activeKind === "skills" || dock.activeKind === "plugins"}
              onClick={openSkills}
            />
          ) : null}
        </div>
      </div>
      {/* One arrow-key walk over Pinned and Threads (hidden rows are skipped). */}
      <ThreadPlaces>
      <div ref={lists} onKeyDown={moveAcrossRows} className="relative mt-7 flex shrink-0 grow flex-col gap-4.5 px-2">
        {error ? (
          <div data-testid="sidebar-error" className="text-xs text-danger">
            {error}
          </div>
        ) : null}
        {projects.length === 0 && currentWorkspace.organization ? (
          <div
            data-testid="projects-empty"
            data-workspace-id={currentWorkspace.id}
            className="no-drag flex flex-col gap-2 px-2"
          >
            <div className="pb-1 text-ui-md text-text-muted">No projects in {currentWorkspace.name} yet</div>
            {/* A local project lives in Personal; sharing one moves it here. */}
            <Button data-testid="projects-empty-share" variant="primary" className="w-full" onClick={() => openShareProject({ orgId: currentWorkspace.id })}>
              <Icon name="add" size="sm" />
              Share a project
            </Button>
            <Button
              data-testid="projects-empty-personal"
              variant="secondary"
              onClick={() => {
                selectWorkspace(PERSONAL_WORKSPACE.id);
              }}
              className="w-full"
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
              <PinnedSection nodes={pinned} projectNames={projectNames} activeThreadId={dock.activeThreadId} openThreadIds={dock.openThreadIds} />
            )}
            {shownList === "bots" ? (
              <BotsSection projectIds={botProjects} projectId={current?.project.id ?? null} activeThreadId={dock.activeThreadId} />
            ) : (
            <ThreadsSection
              nodes={recent}
              pinned={pinned}
              projects={sourceProjects}
              currentProjectId={activeIsGeneral ? (activeId ?? undefined) : current?.project.id}
              canAddProject={!currentWorkspace.organization}
              projectNames={projectNames}
              activeThreadId={dock.activeThreadId}
              openThreadIds={dock.openThreadIds}
            />
            )}
          </>
        )}
      </div>
      </ThreadPlaces>
      </SidebarScroller>

      <NightCard />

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
