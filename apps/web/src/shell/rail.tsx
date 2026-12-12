import type { Thread } from "@aftermath/contracts";
import { type ReactNode, useMemo, useRef, useState } from "react";
import { useWorkspace } from "@/data/store";
import { openScheduled, openSettings, openThread } from "@/dock/dock-store";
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
import { HUE_TEXT, HUE_TINT, hueOf } from "@/components/ui/hue";
import { RunIcon } from "@/components/run-lamp";
import { cn } from "@/lib/utils";
import { activityLamp, activityOf, activityText, needsYouChats } from "./sidebar-details";
import { useScheduledLists } from "./global-lists";
import { scheduledCount } from "./global-list-words";
import { railProjectOf, selectRailProject, useRailProject, projectMonogram } from "./rail-store";
import { addLocalProject } from "./add-local-project";
import {
  addProjectHint,
  boardCounts,
  currentWorkspaceOf,
  projectsInWorkspace,
  selectWorkspace,
  useWorkspaceState,
  workspaceDetail,
  workspacesOf,
} from "./workspace-store";

/*
 * Sidebar rail v2 (docs/superpowers/specs/2026-12-13-ui-v2-board-cards.md, Goal 1; artboards
 * current-V2HomeWorkspaces and current-V2HomeBell). The narrow column left of the sidebar panel,
 * top to bottom: the Aftermath logo, the workspace tile and its menu, All, a tile per project,
 * Add project; at the bottom Search, Skills, Plugins, Scheduled, Machines, the needs-you bell
 * (its popover opens upward) and Settings. It stays on screen while the panel is folded away.
 */

/** A rail tile: 36 px square, the same size and radius for every entry so the column lines up. */
const TILE = "relative flex size-9 shrink-0 items-center justify-center rounded-lg";
const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring/60";

/** An icon button of the rail with its name in a tooltip to the right. */
function RailButton({
  label,
  hint,
  icon,
  onClick,
  disabled = false,
  active = false,
  testId,
  children,
}: {
  readonly label: string;
  /** The tooltip, when it says more than the label (a shortcut, "coming soon"). */
  readonly hint?: string;
  readonly icon: IconName;
  readonly onClick?: () => void;
  readonly disabled?: boolean;
  readonly active?: boolean;
  readonly testId: string;
  readonly children?: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          data-testid={testId}
          data-active={active ? "true" : undefined}
          variant="ghost"
          size="icon"
          aria-label={label}
          aria-disabled={disabled ? "true" : undefined}
          onClick={disabled ? undefined : onClick}
          className={cn(
            TILE,
            "text-text-muted hover:text-text",
            active && "bg-surface text-text",
            disabled && "opacity-50 hover:bg-transparent hover:text-text-muted",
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

/** A workspace's mark: its initial on the app icon's black-grey (Personal, Acme). */
function WorkspaceMark({ name, className }: { readonly name: string; readonly className: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex shrink-0 items-center justify-center bg-linear-to-b from-workspace-tile-from to-workspace-tile-to font-semibold text-workspace-tile-fg",
        className,
      )}
    >
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}

/** Switching workspaces starts at All: a picked project of the last workspace is not in this one. */
const switchWorkspace = (id: string): void => {
  selectWorkspace(id);
  selectRailProject(null);
};

/**
 * The workspace tile (Workspaces: Personal and organizations): the current workspace's initial on
 * the app icon's black-grey, a caret badge at its corner. Hover or a click opens its menu: Personal
 * (where local boards live) and each organization with its boards, a check on the current one, then
 * "Create an organization" and "Organization settings" (their flows are cards of their own).
 */
function WorkspaceTile({ projectIds }: { readonly projectIds: ReadonlyArray<string> }) {
  const state = useWorkspaceState();
  const workspaces = workspacesOf(state);
  const current = currentWorkspaceOf(state);
  const counts = boardCounts(state, projectIds);
  const [open, setOpen] = useState(false);
  const closeTimer = useRef<number | null>(null);
  const hold = () => {
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    closeTimer.current = null;
  };
  // Leaving the tile for the menu crosses a gap: the close waits a moment so the menu can be reached.
  const leave = () => {
    hold();
    closeTimer.current = window.setTimeout(() => setOpen(false), 150);
  };
  return (
    <DropdownMenu modal={false} open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="rail-workspace"
          data-workspace-id={current.id}
          data-organization={current.organization ? "true" : "false"}
          aria-label={`Workspace: ${current.name}`}
          onPointerEnter={(e) => {
            if (e.pointerType !== "mouse") return;
            hold();
            setOpen(true);
          }}
          onPointerLeave={(e) => {
            if (e.pointerType === "mouse") leave();
          }}
          className={cn(
            TILE,
            "bg-linear-to-b from-workspace-tile-from to-workspace-tile-to text-ui-base font-semibold text-workspace-tile-fg",
            FOCUS,
          )}
        >
          <span aria-hidden="true">{current.name.slice(0, 1).toUpperCase()}</span>
          <span
            aria-hidden="true"
            data-testid="rail-workspace-caret"
            className="absolute -right-1 -bottom-1 flex size-4 items-center justify-center rounded-full border-2 border-sidebar bg-surface-2 text-text"
          >
            <Icon name="chevronDown" size="auto" className="size-2.5" />
          </span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="right"
        align="start"
        data-testid="rail-workspace-menu"
        className="w-64"
        onPointerEnter={hold}
        onPointerLeave={leave}
      >
        <DropdownMenuLabel>Workspaces</DropdownMenuLabel>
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
            >
              <WorkspaceMark name={w.name} className="size-7 rounded-md text-ui-sm" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-ui-sm text-text">{w.name}</span>
                <span data-testid="rail-workspace-detail" className="truncate text-ui-xs text-text-muted">
                  {workspaceDetail(w, counts.get(w.id) ?? 0)}
                </span>
              </span>
              {isCurrent ? <Icon name="check" size="sm" className="shrink-0" /> : null}
            </DropdownMenuItem>
          );
        })}
        <DropdownMenuSeparator />
        <DropdownMenuItem data-testid="rail-create-organization" disabled>
          <Icon name="add" size="auto" />
          Create an organization
        </DropdownMenuItem>
        <DropdownMenuItem data-testid="rail-organization-settings" disabled>
          <Icon name="settings" size="auto" />
          Organization settings
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Picking a project or All also brings the panel back when it was folded away. */
const pick = (projectId: string | null): void => {
  selectRailProject(projectId);
  if (!getSideLayout().leftOpen) toggleLeft();
};

/** A project's tile: two letters of its name in the project's own hue, a lamp while it is busy. */
function ProjectTile({
  id,
  name,
  path,
  threads,
  selected,
}: {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly threads: ReadonlyArray<Thread>;
  readonly selected: boolean;
}) {
  const hue = hueOf(id);
  const activity = activityOf(threads);
  const lamp = activityLamp(activity);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          data-testid="rail-project"
          data-project-id={id}
          data-hue={hue}
          data-selected={selected ? "true" : "false"}
          aria-pressed={selected}
          aria-label={lamp === "idle" ? name : `${name}, ${activityText(activity)}`}
          onClick={() => pick(id)}
          className={cn(
            TILE,
            HUE_TINT[hue],
            HUE_TEXT[hue],
            "text-ui-sm font-semibold",
            selected ? "ring-2 ring-text" : "hover:ring-1 hover:ring-border",
            FOCUS,
          )}
        >
          {projectMonogram(name)}
          {lamp === "idle" ? null : (
            <span
              data-testid="rail-project-activity"
              className="absolute -top-1 -right-1 flex size-4 items-center justify-center rounded-full border-2 border-sidebar bg-sidebar"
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

/** The needs-you bell: a count while chats wait; its popover lists them and opens upward. */
function NeedsYouBell({ waiting }: { readonly waiting: ReadonlyArray<Thread & { projectName: string }> }) {
  const [open, setOpen] = useState(false);
  const n = waiting.length;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button
              data-testid="rail-needs-you"
              data-count={n}
              variant="ghost"
              size="icon"
              aria-label={n === 0 ? "Needs you: nothing waiting" : `Needs you: ${n} waiting`}
              className={cn(TILE, "text-text-muted hover:text-text", open && "bg-surface text-text")}
            >
              <Icon name="notifications" size="lg" weight={n > 0 ? "fill" : undefined} />
              {n === 0 ? null : (
                <span
                  data-testid="rail-needs-you-count"
                  className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-status-waiting px-1 text-ui-xs font-semibold text-bg tabular-nums"
                >
                  {n}
                </span>
              )}
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="right">Needs you</TooltipContent>
      </Tooltip>
      <PopoverContent side="top" align="start" data-testid="rail-needs-you-popover" className="w-72 p-1">
        <div className="px-2 py-1.5 text-ui-xs font-semibold text-text-muted">Needs you</div>
        {n === 0 ? (
          <div data-testid="rail-needs-you-empty" className="px-2 pb-2 text-ui-sm text-text-muted">
            Nothing is waiting for you.
          </div>
        ) : (
          <ul className="flex flex-col">
            {waiting.map((t) => (
              <li key={t.id}>
                <button
                  type="button"
                  data-testid="rail-needs-you-row"
                  data-thread-id={t.id}
                  onClick={() => {
                    setOpen(false);
                    openThread(t.id, t.projectId);
                  }}
                  className={cn("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-surface", FOCUS)}
                >
                  <Icon name="warning" weight="fill" size="sm" className="shrink-0 text-status-waiting" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-ui-sm text-text">{t.title}</span>
                    <span className="block truncate text-ui-xs text-text-muted">{t.projectName}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** Scheduled, with how many tasks have a next run (every project's, as the panel's row counted). */
function ScheduledEntry({ projectIds }: { readonly projectIds: ReadonlyArray<string> }) {
  const scheduled = scheduledCount(useScheduledLists(projectIds, true));
  return (
    <RailButton
      testId="open-scheduled"
      label="Scheduled"
      hint={scheduled > 0 ? `Scheduled · ${scheduled} with a next run` : "Scheduled"}
      icon="scheduled"
      onClick={openScheduled}
    >
      {scheduled > 0 ? (
        <span
          data-testid="scheduled-count"
          aria-label={`${scheduled} with a next run`}
          className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-surface-2 px-1 text-ui-xs font-semibold text-text tabular-nums"
        >
          {scheduled}
        </span>
      ) : null}
    </RailButton>
  );
}

export function Rail() {
  const workspace = useWorkspace();
  const projects = useMemo(() => workspace?.projects ?? [], [workspace]);
  const workspaces = useWorkspaceState();
  // The tiles: the current workspace's boards only (Personal: the local ones).
  const shown = useMemo(
    () => projectsInWorkspace(projects, workspaces, currentWorkspaceOf(workspaces).id),
    [projects, workspaces],
  );
  const stored = useRailProject();
  const projectIds = useMemo(() => projects.map(({ project }) => project.id), [projects]);
  const selected = railProjectOf(
    stored,
    shown.map(({ project }) => project.id),
  );
  // Scheduled is the owner's (its RPCs are owner-only); Machines is this Mac's window only.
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
      aria-label="Workspace"
      className="flex h-full w-(--rail-width) shrink-0 flex-col items-center border-r border-border bg-sidebar"
    >
      {/* Clear of the window's traffic lights; the strip drags the window. */}
      <div className="drag-region h-10 w-full shrink-0" />
      <div className="no-drag flex flex-col items-center gap-3 pb-3">
        <div data-testid="rail-logo" className="flex size-9 items-center justify-center text-text" title="Aftermath">
          <AftermathMark className="w-7" />
        </div>
        <WorkspaceTile projectIds={projectIds} />
      </div>
      <div className="h-px w-8 shrink-0 bg-border" />
      <div className="no-drag flex min-h-0 w-full flex-1 flex-col items-center gap-2 overflow-y-auto py-3">
        <RailButton
          testId="rail-all"
          label="All projects"
          hint="All"
          icon="allProjects"
          active={selected === null}
          onClick={() => pick(null)}
        />
        {shown.map(({ project, threads }) => (
          <ProjectTile
            key={project.id}
            id={project.id}
            name={project.name}
            path={project.path}
            threads={threads}
            selected={selected === project.id}
          />
        ))}
        <RailButton
          testId="rail-add-project"
          label="Add project"
          hint={addProjectHint(currentWorkspaceOf(workspaces).organization)}
          icon="add"
          onClick={addLocalProject}
        />
      </div>
      <div className="no-drag flex flex-col items-center gap-1 border-t border-border py-3">
        <RailButton
          testId="open-spotlight"
          label="Search"
          hint={`Search ${formatShortcut(SPOTLIGHT_SHORTCUT_ID)}`}
          icon="search"
          onClick={() => openSpotlight()}
        />
        <RailButton testId="rail-skills" label="Skills" hint="Skills (coming soon)" icon="skills" disabled />
        <RailButton testId="rail-plugins" label="Plugins" hint="Plugins (coming soon)" icon="plugins" disabled />
        {hostOwner ? <ScheduledEntry projectIds={projectIds} /> : null}
        {isRemoteWindow() ? null : (
          <RailButton testId="open-machines" label="Machines" icon="computer" onClick={() => openSettingsTab("machines")} />
        )}
        <NeedsYouBell waiting={waiting} />
        <RailButton testId="open-settings" label="Settings" hint="Settings ⌘," icon="settings" onClick={openSettings} />
      </div>
    </nav>
  );
}
