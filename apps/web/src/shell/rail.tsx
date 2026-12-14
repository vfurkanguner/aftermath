import type { Thread } from "@aftermath/contracts";
import { type ReactNode, useMemo, useState } from "react";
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
<<<<<<< HEAD
 * left of the sidebar panel, top to bottom: the Aftermath mark, a picker tile per workspace and
 * the "+" that creates an organization, All, a tile per project, Add project; at the bottom Search, Skills, Plugins, then Scheduled,
 * Machines, the needs-you bell (its popover grows upward from the bell) and Settings. It stays on
 * screen while the panel is folded away.
=======
 * left of the sidebar panel, top to bottom: the Aftermath mark, the workspace tile and its menu,
 * All, a tile per project, Add project; at the bottom Machines, Search, Skills, Plugins, then
 * Scheduled, the needs-you bell (its popover grows upward from the bell), Settings and the
 * self-update tile (design sync 2026-12-14). It stays on screen while the panel is folded away.
>>>>>>> 13340a4bb724aab65ce684a49a67e547f2647e32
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
  iconSize = "lg",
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
  readonly iconSize?: "md" | "lg";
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
          <Icon name={icon} size={iconSize} />
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="right">{hint ?? label}</TooltipContent>
    </Tooltip>
  );
}

/** Switching workspaces starts at All: a project picked in the last workspace is not in this one. */
const switchWorkspace = (id: string): void => {
  selectWorkspace(id);
  selectRailProject(null);
};

/*
 * A workspace's picker tile (Sidebar.dc.html): its letter on the app icon's black-grey for an
 * organization, on a surface for Personal; a faint inner hairline. The current one has a ring
 * (sidebar gap, then the muted text colour) and a bar at the rail's left edge; the others a hairline.
 */
const PICKER_TILE = "relative flex size-9 shrink-0 items-center justify-center rounded-lg p-0 text-ui-md font-semibold";
const PICKER_ON = "shadow-workspace-on";
const PICKER_OFF = "shadow-workspace-off";

function WorkspacePickerTile({
  workspace,
  current,
  personalName,
  detail,
}: {
  readonly workspace: Workspace;
  readonly current: boolean;
  readonly personalName: string | null;
  /** "5 members · 1 shared board", "Only you · local boards": the tooltip's second line. */
  readonly detail: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          data-testid="rail-workspace"
          data-workspace-id={workspace.id}
          data-organization={workspace.organization ? "true" : "false"}
          data-current={current ? "true" : "false"}
          aria-label={workspace.name}
          aria-pressed={current}
          onClick={() => {
            if (!current) switchWorkspace(workspace.id);
          }}
          className={cn(
            PICKER_TILE,
            workspace.organization
              ? "bg-linear-to-b from-workspace-tile-from to-workspace-tile-to text-workspace-tile-fg"
              : "bg-surface-2 text-text",
            current ? PICKER_ON : PICKER_OFF,
            FOCUS,
          )}
        >
          {workspaceLetter(workspace, personalName)}
          <span
            aria-hidden="true"
            data-testid="rail-workspace-bar"
            className={cn(
              "absolute top-2 -left-2.5 h-5 w-1 rounded-r-xs bg-text",
              current ? "opacity-100" : "opacity-0",
            )}
          />
        </button>
      </TooltipTrigger>
      <TooltipContent side="right">
        <div className="font-medium">{workspace.name}</div>
        <div data-testid="rail-workspace-detail" className="text-text-muted">
          {detail}
        </div>
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The workspace picker (Workspaces design sync, Sidebar.dc.html): one tile per organization, then
 * Personal, where local boards live; a click on a tile switches, which changes the panel's
 * projects, Pinned and Recents. Then a small "+" that opens "Create an organization" (its
 * four-step dialog, `CreateOrgDialog`). There is no workspace menu.
 */
function WorkspacePicker({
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
  const [creating, setCreating] = useState(false);
  // The boards that can move into a new organization: the local ones, in Personal.
  const localBoards = useMemo(() => projects.filter((p) => boardWorkspaceOf(state, p.id).id === PERSONAL_WORKSPACE.id), [projects, state]);
  return (
    <>
    <div data-testid="rail-workspaces" role="group" aria-label="Workspaces" className="flex flex-col items-center gap-2">
      {workspaces.map((w) => (
        <WorkspacePickerTile
          key={w.id}
          workspace={w}
          current={w.id === current.id}
          personalName={personalName}
          detail={workspaceDetail(w, counts.get(w.id) ?? 0)}
        />
      ))}
    </div>
    <RailButton
      testId="rail-create-organization"
      label="Create an organization"
      icon="add"
      onClick={() => setCreating(true)}
      iconSize="md"
    />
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

/** The owner's picker: Personal shows the signed-in name's initial (AuthState is the owner's). */
function SignedInWorkspacePicker({ projects }: { readonly projects: ReadonlyArray<OrgBoard> }) {
  const { state } = useSignIn();
  return <WorkspacePicker projects={projects} personalName={state.signedIn ? state.name : null} email={state.signedIn ? state.email : null} />;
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
          className={cn(TILE, "cursor-pointer bg-signal-soft text-tint", FOCUS)}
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
          <SignedInWorkspacePicker projects={boards} />
        ) : (
          <WorkspacePicker projects={boards} personalName={null} />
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
