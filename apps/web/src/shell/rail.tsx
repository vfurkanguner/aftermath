import type { Thread } from "@aftermath/contracts";
import { type ReactNode, useMemo, useRef, useState } from "react";
import { useWorkspace } from "@/data/store";
import { openFromTerminal, openPlugins, openScheduled, openSettings, openSkills, openThread } from "@/dock/dock-store";
import { formatShortcut } from "@/dock/shortcuts";
import { openSpotlight } from "@/spotlight/spotlight-host";
import { SPOTLIGHT_SHORTCUT_ID } from "@/spotlight/constants";
import { openSettingsTab } from "@/settings/settings-store";
import { isRemoteWindow, useIsHostOwner } from "@/remote/remote-config";
import { getSideLayout, toggleLeft } from "@/side/side-layout-store";
import { AftermathMark } from "@/chat/aftermath-mark";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Icon, type IconName } from "@/components/ui/icon";
import { RunIcon } from "@/components/run-lamp";
import { cn } from "@/lib/utils";
import { activityLamp, activityOf, activityText, needsYouChats, shortAgo } from "./sidebar-details";
import { useOutsideLists, useScheduledLists } from "./global-lists";
import { outsideCount, scheduledCount } from "./global-list-words";
import { projectMonograms, railProjectOf, selectRailProject, useRailProject } from "./rail-store";
import { addLocalProject } from "./add-local-project";
import { CreateOrgDialog } from "@/org/create-org-dialog";
import { createOrganization } from "@/org/create-org";
import type { OrgBoard } from "@/org/create-org-plan";
import {
  type Workspace,
  PERSONAL_WORKSPACE,
  addProjectHint,
  boardCounts,
  boardWorkspaceOf,
  currentWorkspaceOf,
  projectsInWorkspace,
  selectWorkspace,
  useWorkspaceState,
  workspaceDetail,
  workspaceLetter,
  workspacesOf,
} from "./workspace-store";
import { useSignIn } from "@/settings/sign-in-section";
import { useAppSettings } from "@/data/accounts";
import { UPDATE_HINT, UPDATE_LABEL, idleHint, updateAvailable } from "./rail-update";

/*
 * Sidebar rail v2 (docs/superpowers/specs/2026-12-13-ui-v2-board-cards.md, Goal 1; design
 * docs/design/ui-v2/Sidebar.dc.html, shown by V2HomeWorkspaces and V2HomeBell). The 56 px column
 * left of the sidebar panel, top to bottom: the Aftermath mark, the workspace tile and its menu,
 * All, a tile per project, Add project; at the bottom Machines, Search, Skills, Plugins, then
 * Scheduled, the needs-you bell (its popover grows upward from the bell), Settings and the
 * self-update tile (design sync 2026-12-14). It stays on screen while the panel is folded away.
 */

/** Every rail entry: a 36 px square with the same radius, so the column lines up. */
const TILE = "relative flex size-9 shrink-0 items-center justify-center rounded-lg p-0";
const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring/60";
/** A tile that is not picked: a quiet fill with a hairline. Picked: the text colour, inverted. */
const TILE_OFF = "bg-surface text-text ring-1 ring-border ring-inset hover:bg-surface-2";
const TILE_ON = "bg-text text-bg";
/** The 20 px rule between groups of the rail. */
const RULE = <span aria-hidden="true" className="my-0.5 h-px w-5 shrink-0 bg-border" />;

/** An icon button of the rail, its name in a tooltip to the right. */
function RailButton({
  label,
  hint,
  icon,
  onClick,
  disabled = false,
  testId,
  className,
  children,
}: {
  readonly label: string;
  /** The tooltip, when it says more than the label (a shortcut, "coming soon"). */
  readonly hint?: string;
  readonly icon: IconName;
  readonly onClick?: () => void;
  readonly disabled?: boolean;
  readonly testId: string;
  readonly className?: string;
  readonly children?: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          data-testid={testId}
          variant="ghost"
          aria-label={label}
          aria-disabled={disabled ? "true" : undefined}
          onClick={disabled ? undefined : onClick}
          className={cn(
            TILE,
            "text-text-muted hover:text-text",
            disabled && "opacity-50 hover:bg-transparent hover:text-text-muted",
            className,
          )}
        >
          <Icon name={icon} size="lg" />
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="right">{hint ?? label}</TooltipContent>
    </Tooltip>
  );
}

/** A workspace's letter tile: an organization on the app icon's black-grey, Personal on a surface. */
function WorkspaceMark({
  workspace,
  personalName,
  className,
}: {
  readonly workspace: Workspace;
  readonly personalName: string | null;
  readonly className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex shrink-0 items-center justify-center font-semibold",
        workspace.organization
          ? "bg-linear-to-b from-workspace-tile-from to-workspace-tile-to text-workspace-tile-fg"
          : "bg-surface-2 text-text",
        className,
      )}
    >
      {workspaceLetter(workspace, personalName)}
    </span>
  );
}

/** Switching workspaces starts at All: a project picked in the last workspace is not in this one. */
const switchWorkspace = (id: string): void => {
  selectWorkspace(id);
  selectRailProject(null);
};

/**
 * The workspace tile (Workspaces: Personal and organizations; design V2HomeWorkspaces), a caret
 * badge at its corner. Hover or a click opens its menu to the right: each organization with its
 * members and shared boards, then Personal, where local boards live; a check on the current one,
 * and picking one switches. Then "Create an organization" (its four-step dialog, `CreateOrgDialog`)
 * and "Organization settings", a card of its own (shown disabled until it lands).
 */
function WorkspaceTile({
  projects,
  personalName,
  email = null,
}: {
  readonly projects: ReadonlyArray<OrgBoard>;
  /** Who is signed in, for Personal's letter (`null`: signed out, or not this Mac's owner). */
  readonly personalName: string | null;
  /** The signed-in email, for "Join by email domain" when creating an organization. */
  readonly email?: string | null;
}) {
  const state = useWorkspaceState();
  const workspaces = workspacesOf(state);
  const current = currentWorkspaceOf(state);
  const projectIds = useMemo(() => projects.map((p) => p.id), [projects]);
  const counts = boardCounts(state, projectIds);
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  // The boards that can move into a new organization: the local ones, in Personal.
  const localBoards = useMemo(() => projects.filter((p) => boardWorkspaceOf(state, p.id).id === PERSONAL_WORKSPACE.id), [projects, state]);
  const closeTimer = useRef<number | null>(null);
  /*
   * The menu was opened by the pointer passing over the tile: it leaves the focus where it was
   * (someone typing in the composer keeps typing there) and closes when the pointer leaves. A
   * click on the tile then keeps it open; a click or a key that opens it works as any menu.
   */
  const byHover = useRef(false);
  const tileRef = useRef<HTMLButtonElement>(null);
  const hold = () => {
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    closeTimer.current = null;
  };
  // Leaving the tile for the menu crosses a gap: the close waits a moment so the menu can be reached.
  const leave = () => {
    hold();
    if (byHover.current) closeTimer.current = window.setTimeout(() => setOpen(false), 150);
  };
  return (
    <>
    <DropdownMenu
      modal={false}
      open={open}
      onOpenChange={(next) => {
        // Radix opens it only from a click or a key: not a hover menu.
        if (next) byHover.current = false;
        setOpen(next);
      }}
    >
      <DropdownMenuTrigger asChild>
        <button
          ref={tileRef}
          type="button"
          data-testid="rail-workspace"
          data-workspace-id={current.id}
          data-organization={current.organization ? "true" : "false"}
          aria-label={`Workspace: ${current.name}`}
          onPointerEnter={(e) => {
            if (e.pointerType !== "mouse") return;
            hold();
            if (open) return;
            byHover.current = true;
            setOpen(true);
          }}
          onPointerDown={(e) => {
            // The hover opened it: the click that follows keeps it open (Radix would toggle it shut).
            if (e.button !== 0 || !open || !byHover.current) return;
            e.preventDefault();
            byHover.current = false;
            hold();
          }}
          onPointerLeave={(e) => {
            if (e.pointerType === "mouse") leave();
          }}
          className={cn(TILE, "ring-1 ring-border", FOCUS)}
        >
          <WorkspaceMark workspace={current} personalName={personalName} className="size-9 rounded-lg text-ui-md" />
          <span
            aria-hidden="true"
            data-testid="rail-workspace-caret"
            className="absolute -right-1 -bottom-1 flex size-3.5 items-center justify-center rounded-sm bg-sidebar text-text-muted ring-1 ring-border"
          >
            <Icon name="chevronUpDown" size="auto" className="size-2.5" />
          </span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="right"
        align="start"
        sideOffset={10}
        data-testid="rail-workspace-menu"
        className="w-70 rounded-xl p-1.5"
        onPointerEnter={hold}
        onPointerLeave={leave}
        // A press on the tile is the tile's own (it toggles, or keeps a hover menu open), not a dismiss.
        onInteractOutside={(e) => {
          if (e.target instanceof Node && tileRef.current?.contains(e.target)) e.preventDefault();
        }}
        // A hover menu takes no focus on open and gives none back on close.
        onCloseAutoFocus={(e) => {
          if (byHover.current) e.preventDefault();
          byHover.current = false;
        }}
        // Radix's MenuContent takes `onOpenAutoFocus` (it reaches the FocusScope) but leaves it out of its type.
        {...({ onOpenAutoFocus: (e: Event) => byHover.current && e.preventDefault() } as object)}
      >
        <DropdownMenuLabel className="text-ui-sm font-medium text-text">Workspaces</DropdownMenuLabel>
        {workspaces.map((w) => {
          const isCurrent = w.id === current.id;
          return (
            <DropdownMenuItem
              key={w.id}
              data-testid="rail-workspace-item"
              data-workspace-id={w.id}
              data-current={isCurrent ? "true" : "false"}
              aria-current={isCurrent ? "true" : undefined}
              onSelect={() => switchWorkspace(w.id)}
              className={cn("gap-2.5 py-1.5", isCurrent && "bg-surface-2")}
            >
              <WorkspaceMark workspace={w} personalName={personalName} className="size-7 rounded-md text-ui-sm" />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate text-ui-base text-text">{w.name}</span>
                <span data-testid="rail-workspace-detail" className="truncate text-ui-sm text-text-muted">
                  {workspaceDetail(w, counts.get(w.id) ?? 0)}
                </span>
              </span>
              <Icon name="check" size="sm" className={isCurrent ? "" : "invisible"} />
            </DropdownMenuItem>
          );
        })}
        <DropdownMenuSeparator />
        <DropdownMenuItem data-testid="rail-create-organization" onSelect={() => setCreating(true)} className="gap-2.5">
          <span className="flex w-7 justify-center text-text-muted">
            <Icon name="organization" size="sm" />
          </span>
          Create an organization
        </DropdownMenuItem>
        <DropdownMenuItem data-testid="rail-organization-settings" disabled className="gap-2.5 text-text-muted">
          <span className="flex w-7 justify-center">
            <Icon name="settings" size="sm" />
          </span>
          Organization settings
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    <CreateOrgDialog
      open={creating}
      onOpenChange={setCreating}
      me={personalName === null ? undefined : { name: personalName, ...(email === null ? {} : { email }) }}
      boards={localBoards}
      onCreate={(plan) => {
        const org = createOrganization(plan);
        switchWorkspace(org.id);
      }}
    />
    </>
  );
}

/** The owner's tile: Personal shows the signed-in name's initial (AuthState is the owner's). */
function SignedInWorkspaceTile({ projects }: { readonly projects: ReadonlyArray<OrgBoard> }) {
  const { state } = useSignIn();
  return <WorkspaceTile projects={projects} personalName={state.signedIn ? state.name : null} email={state.signedIn ? state.email : null} />;
}

/** Picking a project or All also brings the panel back when it was folded away. */
const pick = (projectId: string | null): void => {
  selectRailProject(projectId);
  if (!getSideLayout().leftOpen) toggleLeft();
};

/** A project's tile: one letter of its name, a status badge at its corner while a chat is busy. */
function ProjectTile({
  id,
  name,
  path,
  mark,
  threads,
  selected,
}: {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly mark: string;
  readonly threads: ReadonlyArray<Thread>;
  readonly selected: boolean;
}) {
  const activity = activityOf(threads);
  const lamp = activityLamp(activity);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          data-testid="rail-project"
          data-project-id={id}
          data-project-name={name}
          data-selected={selected ? "true" : "false"}
          aria-pressed={selected}
          aria-label={lamp === "idle" ? name : `${name}, ${activityText(activity)}`}
          onClick={() => pick(id)}
          className={cn(TILE, "text-ui-md font-semibold", selected ? TILE_ON : TILE_OFF, FOCUS)}
        >
          {mark}
          {lamp === "idle" ? null : (
            <span
              data-testid="rail-project-activity"
              className="absolute -right-1 -bottom-1 flex rounded-full bg-sidebar p-0.5"
            >
              <RunIcon state={lamp} aria-hidden="true" />
            </span>
          )}
        </button>
      </TooltipTrigger>
      <TooltipContent side="right">
        <div className="font-medium">{name}</div>
        <div className="text-text-muted">{path}</div>
      </TooltipContent>
    </Tooltip>
  );
}

type WaitingChat = Thread & { readonly projectName: string };

/** The needs-you bell: a count while chats wait; its popover opens to the right, growing upward. */
function NeedsYouBell({ waiting }: { readonly waiting: ReadonlyArray<WaitingChat> }) {
  const [open, setOpen] = useState(false);
  const n = waiting.length;
  const now = Date.now();
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button
              data-testid="rail-needs-you"
              data-count={n}
              variant="ghost"
              aria-label={n === 0 ? "Needs you: nothing waiting" : `Needs you, ${n}`}
              className={cn(TILE, n > 0 ? "text-text" : "text-text-muted hover:text-text", open && "bg-surface-2")}
            >
              <Icon name="notifications" size="lg" />
              {n === 0 ? null : (
                <span
                  data-testid="rail-needs-you-count"
                  aria-hidden="true"
                  className="absolute top-1 right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-text px-1 text-ui-xs font-semibold text-bg tabular-nums ring-2 ring-sidebar"
                >
                  {n}
                </span>
              )}
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="right">Needs you</TooltipContent>
      </Tooltip>
      <PopoverContent
        side="right"
        align="end"
        sideOffset={10}
        data-testid="rail-needs-you-popover"
        aria-label="Needs you"
        className="flex w-75 flex-col gap-0.5 rounded-xl p-1.5"
      >
        <div className="flex h-7 items-center px-2 text-ui-sm font-medium text-text">
          <span className="flex-1">Needs you</span>
          <span className="font-mono text-ui-xs font-normal text-text-muted tabular-nums">{n}</span>
        </div>
        {n === 0 ? (
          <div data-testid="rail-needs-you-empty" className="px-2 pb-2 text-ui-sm text-text-muted">
            Nothing is waiting for you.
          </div>
        ) : (
          waiting.map((t) => (
            <button
              key={t.id}
              type="button"
              data-testid="rail-needs-you-row"
              data-thread-id={t.id}
              onClick={() => {
                setOpen(false);
                openThread(t.id, t.projectId);
              }}
              className={cn("flex w-full items-start gap-2 rounded-md p-2 text-left hover:bg-surface-2", FOCUS)}
            >
              <RunIcon state="needs-you" aria-hidden="true" className="mt-px" />
              <span className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="flex gap-2">
                  <span className="min-w-0 flex-1 truncate text-ui-base text-text">{t.title}</span>
                  <span className="shrink-0 font-mono text-ui-xs text-text-muted">{shortAgo(t.updatedAt, now)}</span>
                </span>
                <span className="truncate text-ui-sm text-text-muted">{`${t.projectName} · Waiting for approval`}</span>
              </span>
            </button>
          ))
        )}
      </PopoverContent>
    </Popover>
  );
}

/** Scheduled, with how many tasks have a next run (every project's). */
function ScheduledEntry({ projectIds }: { readonly projectIds: ReadonlyArray<string> }) {
  const scheduled = scheduledCount(useScheduledLists(projectIds, true));
  return (
    <RailButton
      testId="open-scheduled"
      label={scheduled > 0 ? `Scheduled, ${scheduled}` : "Scheduled"}
      hint={scheduled > 0 ? `Scheduled · ${scheduled} with a next run` : "Scheduled"}
      icon="scheduled"
      onClick={openScheduled}
    >
      {scheduled > 0 ? (
        <span
          data-testid="scheduled-count"
          aria-label={`${scheduled} with a next run`}
          className="absolute top-1 right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-surface-2 px-1 text-ui-xs font-semibold text-text tabular-nums ring-2 ring-sidebar"
        >
          {scheduled}
        </span>
      ) : null}
    </RailButton>
  );
}

/**
 * From terminal (Claude sessions started outside Aftermath), with how many were found (every
 * project's). It left the sidebar panel with Sidebar panel v2: the rail holds the global lists.
 */
function FromTerminalEntry({ projectIds }: { readonly projectIds: ReadonlyArray<string> }) {
  const sessions = outsideCount(useOutsideLists(projectIds, true));
  return (
    <RailButton
      testId="open-from-terminal"
      label={sessions > 0 ? `From terminal, ${sessions}` : "From terminal"}
      hint={sessions > 0 ? `From terminal · ${sessions} ${sessions === 1 ? "session" : "sessions"}` : "From terminal"}
      icon="fromTerminal"
      onClick={openFromTerminal}
    >
      {sessions > 0 ? (
        <span
          data-testid="from-terminal-count"
          aria-label={`${sessions} sessions`}
          className="absolute top-1 right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-surface-2 px-1 text-ui-xs font-semibold text-text tabular-nums ring-2 ring-sidebar"
        >
          {sessions}
        </span>
      ) : null}
    </RailButton>
  );
}

/**
 * Self-update, under Settings: a download icon on the signal's light tile, a dot while a new build
 * on main is on its way (the self-update loop's own status line, `updateAvailable`). A click opens
 * Settings › General, where the self-update section shows that state and its source repo; the
 * loop itself rebuilds and restarts once the board is idle (it is not changed from here).
 */
function SelfUpdateTile() {
  const settings = useAppSettings();
  const repoPath = settings?.selfUpdate.repoPath;
  const status = settings?.selfUpdateStatus;
  const available = updateAvailable(repoPath, status);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          data-testid="rail-self-update"
          data-update={available ? "true" : "false"}
          aria-label={available ? UPDATE_LABEL : "Self-update"}
          onClick={() => openSettingsTab("general")}
          className={cn(TILE, "cursor-pointer bg-[color-mix(in_srgb,var(--signal)_16%,transparent)] text-tint", FOCUS)}
        >
          <Icon name="download" size="lg" />
          {available ? (
            <span
              data-testid="rail-self-update-dot"
              aria-hidden="true"
              className="absolute top-1.5 right-1.5 size-2 rounded-full bg-tint ring-2 ring-sidebar"
            />
          ) : null}
        </button>
      </TooltipTrigger>
      <TooltipContent side="right">{available ? UPDATE_HINT : idleHint(repoPath, status)}</TooltipContent>
    </Tooltip>
  );
}

export function Rail() {
  const workspace = useWorkspace();
  const projects = useMemo(() => workspace?.projects ?? [], [workspace]);
  const workspaces = useWorkspaceState();
  const inOrganization = currentWorkspaceOf(workspaces).organization;
  // The tiles: the current workspace's boards only (Personal: the local ones).
  const shown = useMemo(
    () => projectsInWorkspace(projects, workspaces, currentWorkspaceOf(workspaces).id),
    [projects, workspaces],
  );
  const stored = useRailProject();
  const projectIds = useMemo(() => projects.map(({ project }) => project.id), [projects]);
  const boards = useMemo(() => projects.map(({ project }) => ({ id: project.id, name: project.name, path: project.path })), [projects]);
  const marks = useMemo(() => projectMonograms(shown.map(({ project }) => project.name)), [shown]);
  const selected = railProjectOf(
    stored,
    shown.map(({ project }) => project.id),
  );
  // Scheduled and From terminal are the owner's (their RPCs are owner-only); Machines is this Mac's window only.
  const hostOwner = useIsHostOwner();
  const waiting = useMemo(
    () =>
      projects.flatMap(({ project, threads }) =>
        needsYouChats([{ threads }]).map((t) => ({ ...t, projectName: project.name })),
      ),
    [projects],
  );
  return (
    <nav
      data-testid="rail"
      aria-label="Projects"
      className="flex h-full w-(--rail-width) shrink-0 flex-col items-center bg-sidebar"
    >
      {/* Clear of the window's traffic lights; the strip drags the window. */}
      <div className="drag-region h-10 w-full shrink-0" />
      <div className="no-drag flex min-h-0 w-full flex-1 flex-col items-center gap-2 overflow-y-auto pt-2 pb-3">
        <span
          role="img"
          aria-label="Aftermath"
          data-testid="rail-logo"
          className="mb-1 flex h-7 w-9 shrink-0 items-center justify-center text-text"
        >
          <AftermathMark className="w-6.5" />
        </span>
        {hostOwner && !isRemoteWindow() ? (
          <SignedInWorkspaceTile projects={boards} />
        ) : (
          <WorkspaceTile projects={boards} personalName={null} />
        )}
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              data-testid="rail-all"
              aria-label="All projects"
              aria-pressed={selected === null}
              onClick={() => pick(null)}
              className={cn(TILE, selected === null ? TILE_ON : TILE_OFF, FOCUS)}
            >
              <Icon name="allProjects" size="md" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="right">All projects</TooltipContent>
        </Tooltip>
        {RULE}
        {shown.map(({ project, threads }, i) => (
          <ProjectTile
            key={project.id}
            id={project.id}
            name={project.name}
            path={project.path}
            mark={marks[i] ?? "?"}
            threads={threads}
            selected={selected === project.id}
          />
        ))}
        <RailButton
          testId="rail-add-project"
          label="Add project"
          hint={addProjectHint(inOrganization)}
          icon="add"
          onClick={() => addLocalProject()}
          className="border border-border text-text-muted"
        />
        <span className="flex-1" />
        {/* Machines heads the bottom group (design sync 2026-12-14): above Search. */}
        {isRemoteWindow() ? null : (
          <RailButton testId="open-machines" label="Machines" icon="computer" onClick={() => openSettingsTab("machines")} />
        )}
        <RailButton
          testId="open-spotlight"
          label={`Search chats, ${formatShortcut(SPOTLIGHT_SHORTCUT_ID)}`}
          hint={`Search ${formatShortcut(SPOTLIGHT_SHORTCUT_ID)}`}
          icon="search"
          onClick={() => openSpotlight()}
        />
        {/* Skills and Plugins read and switch the host owner's ~/.claude: this Mac's own window only. */}
        {hostOwner && !isRemoteWindow() ? (
          <>
            <RailButton testId="rail-skills" label="Skills" icon="skills" onClick={openSkills} />
            <RailButton testId="rail-plugins" label="Plugins" icon="plugins" onClick={openPlugins} />
          </>
        ) : null}
        {RULE}
        {hostOwner ? <ScheduledEntry projectIds={projectIds} /> : null}
        {hostOwner ? <FromTerminalEntry projectIds={projectIds} /> : null}
        <NeedsYouBell waiting={waiting} />
        <RailButton testId="open-settings" label="Settings" hint="Settings ⌘," icon="settings" onClick={openSettings} />
        {/* This Mac's own app: a host's window does not update the host (as in Settings › General). */}
        {isRemoteWindow() ? null : <SelfUpdateTile />}
      </div>
    </nav>
  );
}
