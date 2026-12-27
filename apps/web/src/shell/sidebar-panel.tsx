import { BOARD_COLUMNS, type Project, type Thread, isBoardIcon } from "@aftermath/contracts";
import { type ComponentProps, type ReactElement, type ReactNode, useEffect, useState } from "react";
import { AftermathMark } from "@/chat/aftermath-mark";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Combobox } from "@/components/ui/combobox";
import { Icon, type IconName } from "@/components/ui/icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { SourceFan } from "@/components/source-logos";
import { useBoard, useBoardSelect } from "@/data/board";
import { useProjectGit } from "@/data/project-git";
import { type DockState, openBoard, openDocs, openPullRequests, openScm, openSettings } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import type { AppInfoState } from "@/rpc/use-app-info";
import { openSettingsTab } from "@/settings/settings-store";
import { startAuth, useSignIn } from "@/settings/sign-in-section";
import type { OrgBoard } from "@/org/create-org-plan";
import { call } from "@/data/connection";
import { remoteHost } from "@/remote/remote-config";
import { sidebarGitView } from "./project-git-words";
import { openNewBoardSheet } from "@/board/board-sheets";
import { askToInvite, openCreateOrganization } from "@/org/org-sheets";
import { refreshOrganizations } from "@/org/org-sync";
import { BoardMark } from "@/board/board-mark";
import { setBoardArchived } from "@/data/board-admin";
import {
  type Workspace,
  boardCounts,
  currentWorkspaceOf,
  selectWorkspace,
  useWorkspaceState,
  workspaceDetail,
  workspaceLetter,
  workspacesOf,
} from "./workspace-store";
import {
  allProjectsText,
  boardCountsText,
  boardMenuRows,
  headerGitText,
  inProgressCount,
  inProgressText,
} from "./sidebar-panel-words";


/*
 * The sidebar panel's parts (UI v3, SidebarSlack.dc.html): the workspace header and its menu, the
 * Board card and its Boards menu, the top rows (New chat, Automations, Skills, Plugins) and the
 * footer: GitHub, Machines, Docs and Settings over the account picker. Theme tokens only, so all 11 themes carry it.
 */

const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring/60";

/** The open row (and the open place in the footer): the content's own tone with a hairline, 10 px corners. */
const CURRENT = "bg-bg text-text shadow-sidebar-row hover:bg-bg";

/** A sidebar row's words and wash: soft at rest, full on hover, `CURRENT` while its page is open. */
export const rowTone = (current: boolean): string =>
  current ? cn(CURRENT, "font-medium") : "text-sidebar-row hover:bg-s3-fill hover:text-text";

/**
 * A 32 px quiet icon button (the header's bell and search, the footer's places). It takes a
 * trigger's props and ref, so a tooltip or a popover can wrap it.
 */
export function SidebarIconButton({
  testId,
  label,
  icon,
  iconClassName = "size-4",
  current = false,
  disabled = false,
  onClick,
  className,
  children,
  ...rest
}: Omit<ComponentProps<typeof Button>, "aria-label" | "disabled"> & {
  readonly testId: string;
  readonly label: string;
  readonly icon: IconName;
  readonly iconClassName?: string;
  /** Its page is the one in front. */
  readonly current?: boolean;
  readonly disabled?: boolean;
}) {
  return (
    <Button
      data-testid={testId}
      variant="ghost"
      size="icon"
      aria-label={label}
      aria-current={current ? "page" : undefined}
      aria-disabled={disabled ? "true" : undefined}
      onClick={disabled ? undefined : onClick}
      className={cn(
        "relative size-8 shrink-0 rounded-lg",
        current ? CURRENT : "text-text-muted hover:bg-s3-fill hover:text-text",
        disabled && "opacity-50",
        className,
      )}
      {...rest}
    >
      <Icon name={icon} size="auto" className={iconClassName} />
      {children}
    </Button>
  );
}

/** A member of the project's shared board: a person, shown by avatar. */
export interface BoardMember {
  readonly id: string;
  readonly name: string;
  readonly avatarUrl?: string | null;
}

/** At most this many avatars; the rest read as "+N". */
const MEMBERS_SHOWN = 3;

/**
 * The shared board's people, overlapping 20 px avatars ringed in the panel colour, then "+N".
 * Only an organization workspace shares a board, so a personal (local) board passes none.
 */
function MemberAvatars({ members }: { readonly members: ReadonlyArray<BoardMember> }) {
  if (members.length === 0) return null;
  const shown = members.slice(0, MEMBERS_SHOWN);
  const more = members.length - shown.length;
  const names = members.map((m) => m.name).join(", ");
  return (
    <span
      data-testid="sidebar-members"
      data-count={members.length}
      role="img"
      aria-label={`Shared with ${members.length} ${members.length === 1 ? "person" : "people"}`}
      title={`Shared with ${names}`}
      className="flex shrink-0 items-center"
    >
      {shown.map((m, i) => (
        <Avatar key={m.id} name={m.name} seed={m.id} src={m.avatarUrl ?? null} size="xs" className={cn("ring-2 ring-sidebar", i > 0 && "-ml-1.5")} />
      ))}
      {more > 0 ? <span className="ml-1 text-ui-xs text-text-muted tabular-nums">{`+${more}`}</span> : null}
    </span>
  );
}

/**
 * The header's mono subline, "main ↑2 · uncommitted": the project's branch, ahead/behind and
 * whether its checkout is clean. It is the project's Source Control entry: a click opens it.
 * The panel shows this project, so it reads as an open one: on window focus and every 30 s, not
 * at the folded 5-minute pace.
 */
export function HeaderGitLine({
  projectId,
  projectName,
  className,
}: {
  readonly projectId: string;
  readonly projectName: string;
  /** Replaces the header's own placement (a Projects accordion row lays it out on its right). */
  readonly className?: string;
}) {
  const view = sidebarGitView(useProjectGit(projectId, true));
  const text = headerGitText(view);
  if (view === null || text === null) return null;
  return (
    <button
      type="button"
      data-testid="project-git"
      data-project-id={projectId}
      data-dirty={view.dirty > 0 ? "true" : "false"}
      aria-label={`Source Control for ${projectName}: ${view.label}`}
      title={`${text} · Source Control`}
      onClick={() => openScm(projectId)}
      // A 24 px hit target (WCAG 2.5.8) around the 14 px mono line: the negative margin keeps the
      // header's layout as it was (-my-1.25: 5 px on the 4 px spacing scale, 14 + 2 × 5 = 24).
      className={cn(
        "flex min-h-6 min-w-0 items-center rounded-md px-1 text-left hover:bg-surface",
        className ?? "-mx-1 -my-1.25 self-start",
        FOCUS,
      )}
    >
      <span data-testid="sidebar-project-git" className="truncate font-mono text-ui-xs text-text-muted">
        <span data-testid="project-git-branch">{view.branch}</span>
        {view.ahead > 0 ? (
          <>
            {" ↑"}
            <span data-testid="project-git-ahead">{view.ahead}</span>
          </>
        ) : null}
        {view.behind > 0 ? (
          <>
            {" ↓"}
            <span data-testid="project-git-behind">{view.behind}</span>
          </>
        ) : null}
        {" · "}
        {view.dirty > 0 ? <span data-testid="project-git-dirty">uncommitted</span> : "clean"}
      </span>
    </button>
  );
}

/**
 * The project the panel is about: its name (15 px, semibold), the shared board's people beside it,
 * and its git line under it. `wrap` puts the project's context menu around the name row.
 */
export function ProjectHeader({
  project,
  members,
  wrap,
}: {
  readonly project: Project | undefined;
  readonly members: ReadonlyArray<BoardMember>;
  readonly wrap?: (row: ReactNode) => ReactNode;
}) {
  const row = (
    <div
      data-testid="sidebar-project-header"
      data-project-id={project?.id}
      title={project === undefined ? undefined : `${project.name}\n${project.path}`}
      className="flex flex-col gap-1.5 pt-0.5 pr-0.5 pl-1"
    >
      <div className="flex min-w-0 items-center gap-2">
        <h2 data-testid="sidebar-project-name" className="m-0 min-w-0 flex-1 truncate text-ui-lg font-semibold tracking-tight text-text">
          {project?.name ?? "No project"}
        </h2>
        <MemberAvatars members={members} />
      </div>
      {project === undefined ? null : <HeaderGitLine projectId={project.id} projectName={project.name} />}
    </div>
  );
  return <>{wrap === undefined || project === undefined ? row : wrap(row)}</>;
}

/** A workspace's letter tile (or logo): an organization's dark tile, Personal's surface. */
function WorkspaceTile({
  workspace,
  personalName,
  size = "md",
}: {
  readonly workspace: Workspace;
  readonly personalName: string | null;
  /** `md` in the workspace menu, `sm` on the header's button. */
  readonly size?: "sm" | "md";
}) {
  const corners = size === "sm" ? "rounded-sm" : "rounded-md";
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex shrink-0 items-center justify-center font-semibold shadow-workspace-tile",
        size === "sm" ? "size-6 text-ui-sm" : "size-7 text-ui-base",
        corners,
        workspace.organization ? "bg-workspace-tile-to text-workspace-tile-fg" : "bg-surface-2 text-text",
      )}
    >
      {workspace.logo === undefined ? (
        workspaceLetter(workspace, personalName)
      ) : (
        <img data-testid="workspace-logo" src={workspace.logo} alt="" draggable={false} className={cn("size-full object-cover", corners)} />
      )}
    </span>
  );
}

/**
 * The panel's header (UI v3, SidebarSlack.dc.html): the current workspace's tile and name with
 * a caret in a 52 px bar, then `actions` (the bell and search). It opens the workspace menu: every workspace (Personal and the
 * organizations, the current one ticked; a pick switches), then Invite
 * people and Organization settings in an organization, and Create an organization. How many
 * projects the workspace holds and how many of their chats run is the button's spoken name.
 */
function WorkspaceHeaderView({
  projects,
  running,
  boards,
  personalName,
  owner,
  actions,
}: {
  readonly projects: number;
  readonly running: number;
  /**
   * Every workspace's boards: the menu counts them, and the new organization's dialog offers the
   * local ones (they can move into it).
   */
  readonly boards: ReadonlyArray<OrgBoard>;
  readonly personalName: string | null;
  /** This Mac's owner: opening the menu reads their organizations again. */
  readonly owner: boolean;
  readonly actions?: ReactNode;
}) {
  const state = useWorkspaceState();
  const current = currentWorkspaceOf(state);
  const workspaces = workspacesOf(state);
  const counts = boardCounts(
    state,
    boards.map((b) => b.id),
  );
  return (
    <div data-testid="sidebar-all-header" className="flex h-13 shrink-0 items-center gap-1 px-2">
      {/* Non-modal on purpose (the primitive default): see dropdown-menu.tsx. */}
      <DropdownMenu modal={false} onOpenChange={(open) => (open && owner ? void refreshOrganizations() : undefined)}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            data-testid="sidebar-workspace-menu"
            data-workspace-id={current.id}
            className={cn(
              "flex h-9 min-w-0 items-center gap-2 rounded-lg pr-2 pl-1.5 text-text hover:bg-s3-fill data-[state=open]:bg-s3-fill-2",
              FOCUS,
            )}
          >
            <WorkspaceTile workspace={current} personalName={personalName} size="sm" />
            <span data-testid="sidebar-all-name" className="truncate text-ui-lg font-semibold">
              {current.name}
            </span>
            <span className="sr-only">, </span>
            <span data-testid="sidebar-all-count" className="sr-only">
              {allProjectsText(projects, running)}
            </span>
            <Icon name="chevronDown" size="auto" className="size-3 shrink-0 text-s3-muted" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          data-testid="sidebar-workspaces-menu"
          aria-label="Workspaces"
          align="start"
          sideOffset={6}
          className="flex w-65 flex-col gap-0.5 rounded-xl p-1.5"
        >
          {workspaces.map((w) => {
            const checked = w.id === current.id;
            return (
              <DropdownMenuItem
                key={w.id}
                role="menuitemradio"
                aria-checked={checked}
                data-testid="sidebar-workspace-option"
                data-workspace-id={w.id}
                onSelect={() => selectWorkspace(w.id)}
                className="h-11 gap-2.5 rounded-lg px-2 py-0 text-text"
              >
                <WorkspaceTile workspace={w} personalName={personalName} />
                <span className="flex min-w-0 flex-1 flex-col gap-px">
                  <span className="truncate font-semibold">{w.name}</span>
                  <span className="truncate text-ui-xs text-text-muted">{workspaceDetail(w, counts.get(w.id) ?? 0)}</span>
                </span>
                <Icon name="check" size="sm" className={cn("shrink-0 text-text", !checked && "opacity-0")} />
              </DropdownMenuItem>
            );
          })}
          <DropdownMenuSeparator />
          {current.organization ? (
            <>
              <DropdownMenuItem
                data-testid="sidebar-workspace-invite"
                icon="accounts"
                onSelect={() => {
                  askToInvite(current.id);
                  openSettingsTab("org");
                }}
              >
                Invite people
              </DropdownMenuItem>
              <DropdownMenuItem data-testid="sidebar-workspace-settings" icon="settings" onSelect={() => openSettingsTab("org")}>
                Organization settings
              </DropdownMenuItem>
            </>
          ) : null}
          <DropdownMenuItem data-testid="sidebar-create-organization" icon="organization" onSelect={openCreateOrganization}>
            Create an organization
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <span className="flex-1" />
      {actions}
    </div>
  );
}

/** The owner's header: Personal's letter and a new organization's "me" are the signed-in person's. */
function SignedInWorkspaceHeader(props: Omit<Parameters<typeof WorkspaceHeaderView>[0], "personalName" | "owner">) {
  const { state } = useSignIn();
  return <WorkspaceHeaderView {...props} personalName={state.signedIn ? state.name : null} owner />;
}

export function WorkspaceHeader({
  owner,
  ...props
}: Omit<Parameters<typeof WorkspaceHeaderView>[0], "personalName" | "owner"> & { readonly owner: boolean }) {
  return owner ? <SignedInWorkspaceHeader {...props} /> : <WorkspaceHeaderView {...props} personalName={null} owner={false} />;
}

/** A row of the panel's top list: 32 px, 10 px corners and sides, a muted icon slot, its label, its meta. */
export const TOP_ROW = cn("flex h-8 w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 text-left text-ui-row", FOCUS, "focus-visible:ring-inset");

/** A top row's leading icon, muted, in a fixed 18 px slot. */
export function RowIcon({ name }: { readonly name: IconName }) {
  return (
    <span aria-hidden="true" className="flex size-4.5 shrink-0 items-center justify-center text-s3-muted">
      <Icon name={name} size="sm" />
    </span>
  );
}

/** A place the top list opens (Automations, Skills, Plugins): lit while its page is in front. */
export function NavRow({
  testId,
  icon,
  label,
  current,
  onClick,
  name,
  children,
}: {
  readonly testId: string;
  readonly icon: IconName;
  readonly label: string;
  readonly current: boolean;
  readonly onClick: () => void;
  /** The spoken name when it says more than the label (a count). */
  readonly name?: string;
  /** Its meta on the right. */
  readonly children?: ReactNode;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-label={name}
      aria-current={current ? "page" : undefined}
      onClick={onClick}
      className={cn(TOP_ROW, rowTone(current))}
    >
      <RowIcon name={icon} />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {children}
    </button>
  );
}

/**
 * New chat (UI v3): the first row, its key on the right. Its options (a chat in a worktree) open
 * from a small caret that takes the key's place on hover.
 */
export function NewChatButton({ onClick, menu, shortcut }: { readonly onClick: () => void; readonly menu: ReactNode; readonly shortcut: string }) {
  return (
    <div className="group/new relative">
      <button type="button" data-testid="new-chat" title={`New thread ${shortcut}`} onClick={onClick} className={cn(TOP_ROW, rowTone(false))}>
        <RowIcon name="compose" />
        <span className="min-w-0 flex-1 truncate">New thread</span>
        <span
          aria-hidden="true"
          className="shrink-0 text-ui-xs text-s3-muted group-hover/new:opacity-0 group-has-[[data-state=open]]/new:opacity-0 group-has-[[data-testid=new-chat-menu]:focus-visible]/new:opacity-0"
        >
          {shortcut}
        </span>
      </button>
      {menu}
    </div>
  );
}

/** The class the New chat menu's trigger takes: over the key, shown on the row's hover. */
export const NEW_CHAT_MENU_TRIGGER = cn(
  "absolute top-1 right-1 flex size-6 items-center justify-center rounded-md text-s3-muted opacity-0 hover:bg-s3-fill hover:text-text group-hover/new:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100",
  FOCUS,
);

/** A project's board, as the Board card and its menu see it. */
export interface BoardChoice {
  readonly project: Project;
  readonly threads: ReadonlyArray<Thread>;
}

/**
 * A Boards menu row's counts ("15 cards · 3 in progress · 2 need you"), live from the project's
 * board. The row is mounted only while the menu is open, so the board is watched only then. Until
 * its first snapshot it reads the In progress count its chats carry.
 */
function BoardRowCounts({ projectId, threads }: { readonly projectId: string; readonly threads: ReadonlyArray<Thread> }) {
  const meta = useBoard(projectId, true);
  const shown = useBoardSelect(projectId, (lists) => BOARD_COLUMNS.reduce((n, column) => n + lists[column].length, 0));
  const inProgress = useBoardSelect(projectId, (lists) => lists.in_progress.length);
  const text =
    meta.state === "ready"
      ? boardCountsText({ cards: shown + meta.followUps.length, inProgress, needsYou: meta.needsYou.length })
      : inProgressText(inProgressCount(threads));
  return (
    // The whole line on hover: a narrow sidebar cuts "· 6 need you" short.
    <span data-testid="sidebar-board-option-meta" title={text === "" ? undefined : text} className="truncate text-ui-xs tabular-nums">
      {text}
    </span>
  );
}

/** The Board card's main part: the selected board, in the dock (the same as picking it in the Boards menu). */
export const openCardBoard = (projectId: string): void => {
  openBoard(projectId);
};

/** The Boards picker's archived rows: their value and section. */
const ARCHIVED_PREFIX = "archived:";
const ARCHIVED_GROUP = "Archived";

/** The Board card's two buttons, named for what they do. */
export const boardCardNames = (boardName: string) =>
  ({ open: `Open ${boardName} board`, openTip: "Open board", switch: "Switch board" }) as const;

/**
 * Each half of the Board card: its own hover wash and focus ring, inside the card's corners.
 * `outline-solid` matters: `outline-none` sets Tailwind v4's outline style to none, and a bare
 * `outline-2` only sets the width, so without it the keyboard ring never draws.
 */
const BOARD_CARD_PART =
  "flex text-text outline-none transition-colors hover:bg-s3-fill focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring";

/**
 * The Board card (UI v3, SidebarSlack.dc.html), under the workspace header: a split control on a
 * soft fill with 10 px corners. The main part (the three card sources fanned and the selected
 * board's name) opens that board in the dock. The caret part, past a hairline, opens the Boards menu: one row per project board
 * with its card counts, the selected one ticked, then New board. Each part lights on its own.
 */
export function BoardCard({
  boards,
  selectedId,
  archived = [],
}: {
  readonly boards: ReadonlyArray<BoardChoice>;
  readonly selectedId: string;
  /** UI v3 P8a: the archived boards, listed under "Archived" with Restore. */
  readonly archived?: ReadonlyArray<BoardChoice>;
}) {
  const selected = boards.find(({ project }) => project.id === selectedId) ?? boards[0];
  const rows = boardMenuRows(
    boards.map(({ project }) => ({ id: project.id, name: project.name })),
    selected?.project.id ?? null,
  );
  const threadsOf = new Map(boards.map(({ project, threads }) => [project.id, threads]));
  const iconOf = new Map(boards.map(({ project }) => [project.id, project.icon]));
  if (selected === undefined) return null;
  const name = selected.project.name;
  const names = boardCardNames(name);
  return (
    <div
      data-testid="sidebar-board"
      data-project-id={selected.project.id}
      className="relative mb-2 flex w-full items-stretch overflow-hidden rounded-lg bg-s3-fill"
    >
      {/*
        The two parts touch: with no hoverable content, leaving one part closes its tooltip at once
        and the other's opens (Radix otherwise holds the first open while the pointer "travels" to it).
      */}
      <Tooltip disableHoverableContent>
        <TooltipTrigger asChild>
          <button
            type="button"
            data-testid="sidebar-board-open"
            aria-label={names.open}
            onClick={() => openCardBoard(selected.project.id)}
            className={cn(BOARD_CARD_PART, "min-w-0 flex-1 cursor-pointer items-center gap-2 px-2.5 py-3 text-left")}
          >
            {isBoardIcon(selected.project.icon) ? <BoardMark icon={selected.project.icon} testId="sidebar-board-mark" /> : <SourceFan />}
            <span data-testid="sidebar-board-name" title={name} className="min-w-0 flex-1 truncate text-ui-row font-medium">
              {name}
            </span>
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{names.openTip}</TooltipContent>
      </Tooltip>
      <span aria-hidden data-testid="sidebar-board-divider" className="my-2.5 w-px shrink-0 bg-sidebar-line" />
      {/* The Boards picker: a searchable list, as wide as the whole card, its right edge on the caret's. */}
      <Tooltip disableHoverableContent>
        <Combobox
          aria-label="Boards"
          reselect
          align="end"
          sideOffset={4}
          contentTestId="sidebar-boards-menu"
          contentClassName="w-(--board-card-width) min-w-(--board-card-width)"
          searchPlaceholder="Find a board…"
          emptyText="No boards match"
          value={selected.project.id}
          onValueChange={(v) => {
            if (v.startsWith(ARCHIVED_PREFIX)) void setBoardArchived(v.slice(ARCHIVED_PREFIX.length), false);
            else openBoard(v);
          }}
          trigger={
            <TooltipTrigger asChild>
              <button
                type="button"
                data-testid="sidebar-board-switch"
                aria-label={names.switch}
                className={cn(BOARD_CARD_PART, "w-9 shrink-0 cursor-pointer items-center justify-center text-text-muted hover:text-text data-[state=open]:bg-s3-fill-2")}
              >
                <Icon name="chevronUpDown" size="sm" className="shrink-0" />
              </button>
            </TooltipTrigger>
          }
          groups={{ [ARCHIVED_GROUP]: { testId: "sidebar-boards-archived" } }}
          options={[
            ...rows.map((row) => ({
              value: row.projectId,
              label: row.name,
              icon: <BoardMark icon={iconOf.get(row.projectId)} testId="sidebar-board-option-mark" />,
              description: <BoardRowCounts projectId={row.projectId} threads={threadsOf.get(row.projectId) ?? []} />,
              testId: "sidebar-board-option",
              data: { "data-project-id": row.projectId, "data-checked": row.checked ? "true" : "false" },
            })),
            ...archived.map(({ project }) => ({
              value: `${ARCHIVED_PREFIX}${project.id}`,
              label: project.name,
              icon: <BoardMark icon={project.icon} />,
              meta: "Restore",
              group: ARCHIVED_GROUP,
              testId: "sidebar-board-archived",
              data: { "data-project-id": project.id },
            })),
          ]}
          actions={[{ id: "new", label: "New board", icon: "add", onSelect: openNewBoardSheet, testId: "sidebar-board-new" }]}
        />
        <TooltipContent side="bottom">{names.switch}</TooltipContent>
      </Tooltip>
    </div>
  );
}

/** A section's heading ("Recent"): muted 12 px, a mono count or actions on its right. */
export function PanelSection({
  title,
  count,
  children,
  testId,
}: {
  readonly title: string;
  readonly count?: number;
  readonly children?: ReactNode;
  readonly testId?: string;
}) {
  return (
    <div className="flex h-6 items-center gap-2 px-2 text-ui-sm text-text-muted" data-testid={testId}>
      <span className="flex-1">{title}</span>
      {count === undefined || count === 0 ? null : <span className="font-mono text-ui-xs tabular-nums">{count}</span>}
      {children}
    </div>
  );
}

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

/**
 * The footer's account row: a mark, two lines, and what a click does. The server's state is in its
 * tooltip; the design shows no mark for it, so a dot on the avatar appears only while the server is
 * not connected (connecting, or lost), the one time it needs the eye.
 */
function AccountRowButton({
  app,
  mark,
  name,
  detail,
  trailing,
  tooltip,
  wrap = (button) => button,
  ...props
}: Omit<ComponentProps<"button">, "children"> & {
  readonly app: AppInfoState;
  readonly mark: ReactNode;
  readonly name: string;
  readonly detail: string;
  readonly trailing: IconName | null;
  /** Said before the server's state. */
  readonly tooltip?: string;
  /** Wraps the button inside the tooltip's trigger (a menu's trigger). */
  readonly wrap?: (button: ReactElement) => ReactElement;
}) {
  const { info } = app;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {wrap(
          <button
            type="button"
            data-testid="sidebar-account"
            className={cn("flex h-12 w-full min-w-0 items-center gap-3 rounded-card px-2.5 text-left hover:bg-s3-fill data-[state=open]:bg-s3-fill-2", FOCUS)}
            {...props}
          >
            <span className="relative shrink-0">
              {mark}
              <span
                data-testid="server-status"
                data-status={app.status}
                className={
                  app.status === "connected"
                    ? "sr-only"
                    : cn("absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-sidebar", STATUS_DOT[app.status])
                }
              >
                <span className="sr-only">{statusText(app)}</span>
              </span>
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span data-testid="sidebar-account-name" className="truncate text-ui-base font-medium text-text">
                {name}
              </span>
              <span data-testid="sidebar-account-detail" className="truncate text-ui-xs text-text-muted">
                {detail}
              </span>
            </span>
            {trailing === null ? null : <Icon name={trailing} size="sm" className="shrink-0 text-text-muted" />}
          </button>,
        )}
      </TooltipTrigger>
      <TooltipContent side="top" align="start">
        <span className="flex flex-col">
          {tooltip === undefined ? null : <span>{tooltip}</span>}
          <span>{statusText(app)}</span>
          {info ? (
            <span data-testid="server-status-details" className="opacity-70">
              {`${info.dataDir} · pid: ${info.pid} · started ${info.serverStartedAt}`}
            </span>
          ) : null}
        </span>
      </TooltipContent>
    </Tooltip>
  );
}

/** The app's mark on a soft disc (the sign-in screens'), where there is no person to show. */
const AftermathDisc = () => (
  <span aria-hidden="true" data-slot="avatar" className="flex size-7.5 items-center justify-center rounded-full bg-s3-fill-2 text-text">
    <AftermathMark className="w-4.5" />
  </span>
);

const openAccounts = (): void => openSettingsTab("accounts");

/**
 * Who is signed in to Aftermath on this Mac, never an agent's login (those are picked in the
 * composer and in Settings › Accounts). Signed out: "Connect Aftermath", which starts the sign-in
 * in the browser, or opens Settings where that sign-in cannot start.
 */
export function AftermathAccountButton({ app }: { readonly app: AppInfoState }) {
  const { state, attempt, loaded } = useSignIn();
  const [starting, setStarting] = useState(false);
  // A passkey signs in on this Mac only: its Aftermath account may still have to be connected.
  const [canLink, setCanLink] = useState(false);
  const byPasskey = state.signedIn && state.method === "passkey";
  useEffect(() => {
    setCanLink(false);
    if (!byPasskey) return;
    let live = true;
    void call((c) => c.GetSignInOptions({})).then((r) => {
      if (live && r.ok) setCanLink(r.value.account && r.value.ownerExists && !r.value.accountLinked);
    });
    return () => {
      live = false;
    };
  }, [byPasskey, attempt]);
  const connect = (purpose: "sign-in" | "link-account"): void => {
    if (starting) return;
    setStarting(true);
    void startAuth("account", purpose)
      .then((failed) => {
        // Settings has the other ways in, and says why this one is not offered.
        if (failed !== null) openAccounts();
      })
      .finally(() => setStarting(false));
  };
  if (!loaded) return <AccountRowButton app={app} mark={<AftermathDisc />} name="Aftermath" detail="" trailing={null} onClick={openAccounts} />;
  if (!state.signedIn) {
    const pending = attempt === "pending";
    // This Mac has another owner: only Settings can say so and offer their passkey.
    const refused = attempt === "refused";
    const detail = pending ? "Continue in your browser…" : refused || attempt === "expired" ? "Sign-in didn't finish" : "Sign in to your account";
    return (
      <AccountRowButton
        app={app}
        data-signed-in="false"
        mark={<AftermathDisc />}
        name="Connect Aftermath"
        detail={detail}
        trailing="arrowRight"
        tooltip="Use your projects on your phone and other Macs"
        disabled={starting}
        // One under way is cancelled in Settings.
        onClick={() => (pending || refused ? openAccounts() : connect("sign-in"))}
      />
    );
  }
  const name = state.name || state.email || "Aftermath account";
  const detail = state.email !== null && state.email !== "" && state.email !== name ? state.email : "Aftermath account";
  return (
    <DropdownMenu modal={false}>
      <AccountRowButton
        app={app}
        data-signed-in="true"
        aria-label={`Aftermath account, ${name}`}
        mark={<Avatar name={name} seed={state.email ?? name} size="sm" className="size-7.5" />}
        name={name}
        detail={detail}
        trailing="chevronUpDown"
        wrap={(button) => <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>}
      />
      <DropdownMenuContent side="top" align="start" className="w-60">
        {canLink ? (
          <DropdownMenuItem data-testid="sidebar-account-connect" onSelect={() => connect("link-account")}>
            <Icon name="account" size="auto" />
            Connect Aftermath account
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem data-testid="sidebar-account-settings" onSelect={openAccounts}>
          <Icon name="settings" size="auto" />
          Account settings
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A host's window cannot read who signed in there, so it names the host. */
export function AccountButton({ app, owner }: { readonly app: AppInfoState; readonly owner: boolean }) {
  return owner ? (
    <AftermathAccountButton app={app} />
  ) : (
    <AccountRowButton app={app} mark={<AftermathDisc />} name={remoteHost()?.hostName ?? "Aftermath"} detail="Connected Mac" trailing={null} onClick={openAccounts} />
  );
}

/** A place in the footer: its icon with a tooltip above; a dot while something waits there. */
function PlaceIcon({ hint, dot = false, ...props }: { readonly hint: string; readonly dot?: boolean } & ComponentProps<typeof SidebarIconButton>) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <SidebarIconButton iconClassName="size-4.5" {...props}>
          {dot ? (
            <span
              aria-hidden="true"
              data-testid={`${props.testId}-dot`}
              className="absolute top-1.5 right-0.5 size-1.75 rounded-full bg-text ring-2 ring-sidebar"
            />
          ) : null}
        </SidebarIconButton>
      </TooltipTrigger>
      <TooltipContent side="top">{hint}</TooltipContent>
    </Tooltip>
  );
}

const OWNER_ONLY = "the host's owner only";

/**
 * The footer's places, spread over its width (SidebarSlack.dc.html): GitHub, Machines, Docs and
 * Settings. GitHub opens the pull requests panel (every project's; its RPC is owner-only), with a
 * dot while cards wait in Review. Machines is this Mac's window only. Docs opens every project's
 * pages (docs/docs-panel.tsx; its Editor* RPCs are owner-only too).
 */
export function FooterPlaces({
  owner,
  remote,
  reviews,
  activeKind,
}: {
  readonly owner: boolean;
  /** A paired host's window: its machines are not this Mac's to list. */
  readonly remote: boolean;
  readonly reviews: number;
  readonly activeKind: DockState["activeKind"];
}) {
  const waiting = reviews > 0 ? `, ${reviews} ${reviews === 1 ? "review" : "reviews"} waiting` : "";
  const github = owner ? "GitHub" : `GitHub (${OWNER_ONLY})`;
  const docs = owner ? "Docs" : `Docs (${OWNER_ONLY})`;
  return (
    <nav aria-label="Places" className="flex justify-between pr-0.75 pl-0.5">
      <PlaceIcon
        testId="sidebar-pull-requests"
        label={owner ? `${github}${waiting}` : github}
        hint={github}
        icon="github"
        current={activeKind === "prs"}
        disabled={!owner}
        dot={owner && reviews > 0}
        onClick={openPullRequests}
      />
      {remote ? null : <PlaceIcon testId="open-machines" label="Machines" hint="Machines" icon="computer" onClick={() => openSettingsTab("machines")} />}
      <PlaceIcon testId="sidebar-docs" label={docs} hint={docs} icon="docs" current={activeKind === "docs"} disabled={!owner} onClick={openDocs} />
      <PlaceIcon testId="open-settings" label="Settings" hint="Settings ⌘," icon="settings" onClick={openSettings} />
    </nav>
  );
}
