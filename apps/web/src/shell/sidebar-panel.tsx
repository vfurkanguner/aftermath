import { type Account, BOARD_COLUMNS, type Project, type Thread, accountLabel, isBoardIcon } from "@aftermath/contracts";
import { type ReactNode, useState } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Icon, type IconName } from "@/components/ui/icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { SourceFan } from "@/components/source-logos";
import { selectAccount, useAccounts } from "@/data/accounts";
import { useBoard, useBoardSelect } from "@/data/board";
import { useProjectGit } from "@/data/project-git";
import { openBoard, openDocs, openPullRequests, openScm, openUsage } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import type { AppInfoState } from "@/rpc/use-app-info";
import { openSettingsTab } from "@/settings/settings-store";
import { useSignIn } from "@/settings/sign-in-section";
import { CreateOrgDialog } from "@/org/create-org-dialog";
import { createOrganization } from "@/org/create-org";
import type { OrgBoard } from "@/org/create-org-plan";
import { planName } from "@/usage/plan-left";
import { useFiveHourWindow } from "@/usage/five-hour";
import { selectedClaudeAccount } from "@/usage/selected-account";
import { sidebarGitView } from "./project-git-words";
import { openNewBoardSheet } from "@/board/board-sheets";
import { BoardMark } from "@/board/board-mark";
import { setBoardArchived } from "@/data/board-admin";
import {
  PERSONAL_WORKSPACE,
  type Workspace,
  boardCounts,
  boardWorkspaceOf,
  currentWorkspaceOf,
  selectWorkspace,
  useWorkspaceState,
  workspaceDetail,
  workspaceLetter,
  workspacesOf,
} from "./workspace-store";
import {
  allProjectsText,
  boardCountsFromThreads,
  boardCountsText,
  boardMenuRows,
  boardSummaryText,
  fiveHourText,
  headerGitText,
  inProgressCount,
  inProgressText,
} from "./sidebar-panel-words";

/*
 * The sidebar panel's parts (UI v3, SidebarSlack.dc.html): the workspace header and its menu, the
 * Board card and its Boards menu, the top rows (New chat), the 5-hour bar and the footer's account
 * picker with Git and Docs. Theme tokens only, so all 11 themes carry it.
 */

const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring/60";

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

/** A workspace's letter tile in the workspace menu: an organization's dark tile, Personal's surface. */
function WorkspaceTile({ workspace, personalName }: { readonly workspace: Workspace; readonly personalName: string | null }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-7 shrink-0 items-center justify-center rounded-md text-ui-base font-semibold",
        workspace.organization ? "bg-workspace-tile-to text-workspace-tile-fg" : "bg-surface-2 text-text",
      )}
    >
      {workspace.logo === undefined ? (
        workspaceLetter(workspace, personalName)
      ) : (
        <img data-testid="workspace-logo" src={workspace.logo} alt="" draggable={false} className="size-full rounded-md object-cover" />
      )}
    </span>
  );
}

/**
 * The panel's header (UI v3, SidebarSlack.dc.html): the current workspace's name with a caret, a
 * 52 px bar over a hairline. It opens the workspace menu: every workspace (Personal and the
 * organizations, the current one ticked; a pick switches, as the rail's tiles do), then Invite
 * people and Organization settings in an organization, and Create an organization. How many
 * projects the workspace holds and how many of their chats run is the button's spoken name.
 */
function WorkspaceHeaderView({
  projects,
  running,
  boards,
  personalName,
  email,
}: {
  readonly projects: number;
  readonly running: number;
  /** The workspace's boards, for the new organization's dialog (the local ones can move into it). */
  readonly boards: ReadonlyArray<OrgBoard>;
  readonly personalName: string | null;
  readonly email: string | null;
}) {
  const state = useWorkspaceState();
  const current = currentWorkspaceOf(state);
  const workspaces = workspacesOf(state);
  const counts = boardCounts(
    state,
    boards.map((b) => b.id),
  );
  const [creating, setCreating] = useState(false);
  const localBoards = boards.filter((b) => boardWorkspaceOf(state, b.id).id === PERSONAL_WORKSPACE.id);
  return (
    <div data-testid="sidebar-all-header" className="flex h-13 shrink-0 items-center gap-1 border-b border-sidebar-line pr-2.5 pl-3.5">
      {/* Non-modal on purpose (the primitive default): see dropdown-menu.tsx. */}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            data-testid="sidebar-workspace-menu"
            className={cn(
              "flex h-8 min-w-0 items-center gap-1 rounded-md px-1.5 text-text hover:bg-s3-fill data-[state=open]:bg-s3-fill-2",
              FOCUS,
            )}
          >
            <span data-testid="sidebar-all-name" className="truncate text-base font-bold">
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
          <DropdownMenuSeparator className="mx-1.5 my-1 bg-sidebar-line" />
          {current.organization ? (
            <>
              <DropdownMenuItem data-testid="sidebar-workspace-invite" onSelect={() => openSettingsTab("org")} className="h-8 gap-2 rounded-lg px-2 py-0">
                <Icon name="accounts" size="sm" className="text-text-muted" />
                Invite people
              </DropdownMenuItem>
              <DropdownMenuItem data-testid="sidebar-workspace-settings" onSelect={() => openSettingsTab("org")} className="h-8 gap-2 rounded-lg px-2 py-0">
                <Icon name="settings" size="sm" className="text-text-muted" />
                Organization settings
              </DropdownMenuItem>
            </>
          ) : null}
          <DropdownMenuItem data-testid="sidebar-create-organization" onSelect={() => setCreating(true)} className="h-8 gap-2 rounded-lg px-2 py-0">
            <Icon name="organization" size="sm" className="text-text-muted" />
            Create an organization
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <span className="flex-1" />
      <CreateOrgDialog
        open={creating}
        onOpenChange={setCreating}
        me={personalName === null ? undefined : { name: personalName, ...(email === null ? {} : { email }) }}
        boards={localBoards}
        onCreate={(plan) => {
          const org = createOrganization(plan);
          selectWorkspace(org.id);
        }}
      />
    </div>
  );
}

/** The owner's header: Personal's letter and a new organization's "me" are the signed-in person's. */
function SignedInWorkspaceHeader(props: Omit<Parameters<typeof WorkspaceHeaderView>[0], "personalName" | "email">) {
  const { state } = useSignIn();
  return <WorkspaceHeaderView {...props} personalName={state.signedIn ? state.name : null} email={state.signedIn ? state.email : null} />;
}

export function WorkspaceHeader({
  owner,
  ...props
}: Omit<Parameters<typeof WorkspaceHeaderView>[0], "personalName" | "email"> & { readonly owner: boolean }) {
  return owner ? <SignedInWorkspaceHeader {...props} /> : <WorkspaceHeaderView {...props} personalName={null} email={null} />;
}

/**
 * A row of the panel's top list (UI v3 `.s3-row`): 32 px, 8 px corners, a muted 18 px icon slot,
 * the label, then its meta on the right; a soft wash on hover, a firmer one while current.
 */
export const TOP_ROW = cn(
  "flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-ui-base text-text hover:bg-s3-fill aria-[current=page]:bg-s3-fill-2",
  FOCUS,
  "focus-visible:ring-inset",
);

/** A top row's leading icon, muted, in a fixed 18 px slot. */
export function RowIcon({ name }: { readonly name: IconName }) {
  return (
    <span aria-hidden="true" className="flex size-4.5 shrink-0 items-center justify-center text-s3-muted">
      <Icon name={name} size="sm" />
    </span>
  );
}

/** A row's count (UI v3 `.s3-count`): a small pill in the text colour. */
export function RowCount({ count, testId, label }: { readonly count: number; readonly testId?: string; readonly label?: string }) {
  return (
    <span
      data-testid={testId}
      aria-label={label}
      className="ml-auto inline-flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full bg-text px-1.25 text-ui-xs font-bold text-bg tabular-nums"
    >
      {count}
    </span>
  );
}

/**
 * New chat (UI v3): the first row, its key on the right. Its options (a chat in a worktree) open
 * from a small caret that takes the key's place on hover.
 */
export function NewChatButton({ onClick, menu, shortcut }: { readonly onClick: () => void; readonly menu: ReactNode; readonly shortcut: string }) {
  return (
    <div className="group/new relative rounded-md">
      <button type="button" data-testid="new-chat" title={`New chat ${shortcut}`} onClick={onClick} className={cn(TOP_ROW, "pr-9")}>
        <RowIcon name="compose" />
        <span className="min-w-0 flex-1 truncate font-semibold">New chat</span>
        <span
          aria-hidden="true"
          className="shrink-0 text-ui-xs text-s3-muted group-hover/new:opacity-0 group-has-[[data-state=open]]/new:opacity-0"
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
    <span data-testid="sidebar-board-option-meta" title={text === "" ? undefined : text} className="truncate text-ui-xs text-text-muted tabular-nums">
      {text}
    </span>
  );
}

/**
 * The Board card's summary line, "12 open · 3 running · 2 need you", live from the selected board.
 * Until its first snapshot it reads the counts the project's chats carry.
 */
function BoardSummary({ projectId, threads }: { readonly projectId: string; readonly threads: ReadonlyArray<Thread> }) {
  const meta = useBoard(projectId, true);
  const open = useBoardSelect(projectId, (lists) =>
    BOARD_COLUMNS.reduce((n, column) => (column === "done" ? n : n + lists[column].length), 0),
  );
  const running = useBoardSelect(projectId, (lists) => lists.in_progress.length);
  // Follow-ups count as open cards, as the Boards menu counts them as cards.
  const text = boardSummaryText(
    meta.state === "ready" ? { open: open + meta.followUps.length, running, needsYou: meta.needsYou.length } : boardCountsFromThreads(threads),
  );
  return (
    <span data-testid="sidebar-board-summary" title={text} className="truncate pl-0.5 text-ui-xs text-text-muted tabular-nums">
      {text}
    </span>
  );
}

/** The Board card's main part: the selected board, in the dock (the same as picking it in the Boards menu). */
export const openCardBoard = (projectId: string): void => {
  openBoard(projectId);
};

/** The Board card's two buttons, named for what they do. */
export const boardCardNames = (boardName: string) =>
  ({ open: `Open ${boardName} board`, openTip: "Open board", switch: "Switch board" }) as const;

/**
 * Each half of the Board card: its own hover wash and focus ring, inside the card's corners.
 * `outline-solid` matters: `outline-none` sets Tailwind v4's outline style to none, and a bare
 * `outline-2` only sets the width, so without it the keyboard ring never draws.
 */
const BOARD_CARD_PART =
  "flex text-text outline-none transition-colors hover:bg-s3-fill focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring";

/**
 * The Board card (UI v3, SidebarSlack.dc.html), under the workspace header: a split control on a
 * soft fill with a hairline ring and 10 px corners. The main part (the three card sources fanned,
 * the selected board's name, and its summary "12 open · 3 running · 2 need you") opens that board
 * in the dock. The caret part, past a hairline, opens the Boards menu: one row per project board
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
      className="relative my-1 flex w-full items-stretch overflow-hidden rounded-lg bg-s3-fill ring-1 ring-sidebar-line ring-inset"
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
            className={cn(BOARD_CARD_PART, "min-w-0 flex-1 cursor-pointer flex-col gap-1 py-2.5 pr-2.5 pl-3 text-left")}
          >
            <span className="flex w-full min-w-0 items-center gap-2">
              {isBoardIcon(selected.project.icon) ? <BoardMark icon={selected.project.icon} testId="sidebar-board-mark" /> : <SourceFan />}
              <span data-testid="sidebar-board-name" title={name} className="min-w-0 flex-1 truncate text-ui-base font-medium">
                {name}
              </span>
            </span>
            <BoardSummary projectId={selected.project.id} threads={selected.threads} />
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{names.openTip}</TooltipContent>
      </Tooltip>
      <span aria-hidden data-testid="sidebar-board-divider" className="my-2.5 w-px shrink-0 bg-sidebar-line" />
      {/* Non-modal on purpose (the primitive default): see dropdown-menu.tsx. */}
      <DropdownMenu modal={false}>
        <Tooltip disableHoverableContent>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                data-testid="sidebar-board-switch"
                aria-label={names.switch}
                className={cn(BOARD_CARD_PART, "w-9 shrink-0 cursor-pointer items-center justify-center text-text-muted hover:text-text data-[state=open]:bg-s3-fill-2")}
              >
                <Icon name="chevronUpDown" size="sm" className="shrink-0" />
              </button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="bottom">{names.switch}</TooltipContent>
        </Tooltip>
        {/* As wide as the whole card (--board-card-width), its right edge on the caret's. */}
        <DropdownMenuContent
          data-testid="sidebar-boards-menu"
          aria-label="Boards"
          align="end"
          sideOffset={4}
          className="flex w-(--board-card-width) flex-col gap-px rounded-xl border-sidebar-line bg-surface p-1 shadow-board-menu"
        >
          {rows.map((row) => (
            <DropdownMenuItem
              key={row.projectId}
              role="menuitemradio"
              aria-checked={row.checked}
              data-testid="sidebar-board-option"
              data-project-id={row.projectId}
              data-checked={row.checked ? "true" : "false"}
              onSelect={() => openBoard(row.projectId)}
              className="items-start gap-2.5 rounded-lg px-2 py-1.5 text-text"
            >
              <BoardMark icon={iconOf.get(row.projectId)} testId="sidebar-board-option-mark" />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span title={row.name} className="truncate text-ui-base">
                  {row.name}
                </span>
                <BoardRowCounts projectId={row.projectId} threads={threadsOf.get(row.projectId) ?? []} />
              </span>
              <Icon name="check" size="auto" className={cn("mt-1 size-3 shrink-0 text-text", !row.checked && "opacity-0")} />
            </DropdownMenuItem>
          ))}
          {archived.length === 0 ? null : (
            <>
              <DropdownMenuSeparator className="mx-1.5 my-1 bg-sidebar-line" />
              <DropdownMenuLabel data-testid="sidebar-boards-archived" className="px-2 py-1 text-ui-sm font-normal text-text-muted">
                Archived
              </DropdownMenuLabel>
              {archived.map(({ project }) => (
                <DropdownMenuItem
                  key={project.id}
                  data-testid="sidebar-board-archived"
                  data-project-id={project.id}
                  onSelect={() => void setBoardArchived(project.id, false)}
                  className="h-8 gap-2.5 rounded-lg px-2 py-0 text-text-muted"
                >
                  <BoardMark icon={project.icon} />
                  <span title={project.name} className="min-w-0 flex-1 truncate text-ui-base">
                    {project.name}
                  </span>
                  <span className="text-ui-sm">Restore</span>
                </DropdownMenuItem>
              ))}
            </>
          )}
          <DropdownMenuSeparator className="mx-1.5 my-1 bg-sidebar-line" />
          <DropdownMenuItem data-testid="sidebar-board-new" onSelect={openNewBoardSheet} className="h-8 gap-2 rounded-lg px-2 py-0 text-text">
            <RowIcon name="add" />
            New board
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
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

/**
 * The 5-hour bar: the selected Claude account's 5-hour window, "5-hour limit" and "42% used" over
 * a 2 px line in the text colour. The whole block opens Usage.
 */
export function UsageBar() {
  const { view } = useFiveHourWindow();
  const left = view?.left ?? null;
  const used = left === null ? 0 : 100 - left;
  const text = fiveHourText(left);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div
          role="button"
          tabIndex={0}
          data-testid="open-usage"
          onClick={openUsage}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              openUsage();
            }
          }}
          aria-label={`Usage: 5-hour limit ${text}`}
          className={cn("flex cursor-default flex-col gap-2 rounded-md px-2 py-1 hover:bg-s3-fill", FOCUS)}
        >
          <div className="flex items-center gap-2 text-ui-sm">
            <span className="flex-1 text-text-muted">5-hour limit</span>
            <span data-testid="usage-five-hour-text" className="font-mono text-ui-xs text-text tabular-nums">
              {text}
            </span>
          </div>
          <div
            role="meter"
            data-testid="usage-five-hour-bar"
            aria-label="5-hour limit"
            aria-valuenow={used}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuetext={view?.reset ?? text}
            className="h-0.5 overflow-hidden rounded-full bg-border"
          >
            <div className="h-full rounded-full bg-text" style={{ width: `${used}%` }} />
          </div>
        </div>
      </TooltipTrigger>
      <TooltipContent side="right">{view?.reset == null ? "Usage ⌘U" : `5-hour limit ${view.reset} · Usage ⌘U`}</TooltipContent>
    </Tooltip>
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

/** The account's subline: its Claude plan ("Claude Max"), else what kind of account it is. */
const accountSubline = (account: Account | undefined): string => {
  if (account === undefined) return "No account";
  const plan = planName(account.identity?.plan);
  return plan === null ? "Claude" : `Claude ${plan}`;
};

/**
 * The account button (avatar, name, plan, ⇅) and its menu: switch the selected Claude account
 * (new chats start on it), or open Settings › Accounts. The server's state is in the button's
 * tooltip; the design shows no mark for it, so a dot on the avatar appears only while the server
 * is not connected (connecting, or lost), the one time it needs the eye.
 */
function AccountButtonView({ app, signedInName }: { readonly app: AppInfoState; readonly signedInName: string | null }) {
  const accounts = useAccounts();
  const account = selectedClaudeAccount(accounts);
  const claude = (accounts ?? []).filter((a) => a.kind === "claude");
  const name = account === undefined ? (signedInName ?? "Account") : accountLabel(account);
  const { info } = app;
  return (
    <DropdownMenu modal={false}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="sidebar-account"
          aria-label={`Switch account, ${name}`}
          className={cn("flex h-10 min-w-0 flex-1 items-center gap-2 rounded-tile pr-2 pl-1 text-left hover:bg-s3-fill data-[state=open]:bg-s3-fill-2", FOCUS)}
        >
          <span className="relative shrink-0">
            <Avatar name={name} seed={account?.id ?? name} size="sm" className="size-6.5" />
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
            <span data-testid="sidebar-account-plan" className="truncate text-ui-xs text-text-muted">
              {accountSubline(account)}
            </span>
          </span>
          <Icon name="chevronUpDown" size="sm" className="shrink-0 text-text-muted" />
        </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="top" align="start">
          <span className="flex flex-col">
            <span>{statusText(app)}</span>
            {info ? (
              <span data-testid="server-status-details" className="opacity-70">
                {`${info.dataDir} · pid: ${info.pid} · started ${info.serverStartedAt}`}
              </span>
            ) : null}
          </span>
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent side="top" align="start" className="w-60">
        {signedInName === null ? null : <DropdownMenuLabel>{signedInName}</DropdownMenuLabel>}
        {claude.length > 1 ? (
          <DropdownMenuRadioGroup value={account?.id ?? ""} onValueChange={selectAccount}>
            {claude.map((a) => (
              <DropdownMenuRadioItem key={a.id} value={a.id} data-testid="sidebar-account-option">
                {accountLabel(a)}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        ) : null}
        {claude.length > 1 || signedInName !== null ? <DropdownMenuSeparator /> : null}
        <DropdownMenuItem data-testid="sidebar-account-settings" onSelect={() => openSettingsTab("accounts")}>
          <Icon name="settings" size="auto" />
          Account settings
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The owner's window knows who signed in; a host's window shows the selected account only. */
function SignedInAccountButton({ app }: { readonly app: AppInfoState }) {
  const { state } = useSignIn();
  return <AccountButtonView app={app} signedInName={state.signedIn ? state.name : null} />;
}

export function AccountButton({ app, owner }: { readonly app: AppInfoState; readonly owner: boolean }) {
  return owner ? <SignedInAccountButton app={app} /> : <AccountButtonView app={app} signedInName={null} />;
}

/** A 32 px quiet icon button with its tooltip above (the footer's Git and Docs). */
function FooterIcon({
  testId,
  label,
  hint,
  icon,
  onClick,
  disabled,
  dot = false,
}: {
  readonly testId: string;
  readonly label: string;
  readonly hint: string;
  readonly icon: "branch" | "docs";
  readonly onClick?: () => void;
  readonly disabled?: boolean;
  /** A small dot on the icon's corner: something waits there. */
  readonly dot?: boolean;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          data-testid={testId}
          variant="ghost"
          size="icon"
          aria-label={label}
          aria-disabled={disabled === true ? "true" : undefined}
          onClick={disabled === true ? undefined : onClick}
          className={cn("relative size-8 shrink-0 rounded-tile text-text-muted hover:bg-s3-fill hover:text-text", disabled === true && "opacity-50")}
        >
          <Icon name={icon} />
          {dot ? (
            <span
              aria-hidden="true"
              data-testid={`${testId}-dot`}
              className="absolute top-1 right-1 size-1.75 rounded-full bg-text ring-2 ring-sidebar"
            />
          ) : null}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">{hint}</TooltipContent>
    </Tooltip>
  );
}

/**
 * Git and Docs, at the account row's right end (UI v3). Git opens the pull requests panel (every
 * project's, the host owner's: its RPC is owner-only, like Scheduled), with a dot while cards wait
 * in Review. Docs opens the Docs panel: every project's pages (docs/docs-panel.tsx); its Editor*
 * RPCs are owner-only too.
 */
export function FooterIcons({ owner, reviews }: { readonly owner: boolean; readonly reviews: number }) {
  const waiting = reviews > 0 ? `, ${reviews} ${reviews === 1 ? "review" : "reviews"} waiting` : "";
  return (
    <>
      <FooterIcon
        testId="sidebar-pull-requests"
        label={owner ? `Git${waiting}` : "Git (the host's owner only)"}
        hint={owner ? "Git" : "Git (the host's owner only)"}
        icon="branch"
        disabled={!owner}
        dot={owner && reviews > 0}
        onClick={openPullRequests}
      />
      <FooterIcon
        testId="sidebar-docs"
        label={owner ? "Docs" : "Docs (the host's owner only)"}
        hint={owner ? "Docs" : "Docs (the host's owner only)"}
        icon="docs"
        disabled={!owner}
        onClick={openDocs}
      />
    </>
  );
}
