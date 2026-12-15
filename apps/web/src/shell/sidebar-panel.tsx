import { type Account, BOARD_COLUMNS, type Project, type Thread, accountLabel } from "@aftermath/contracts";
import type { ReactNode } from "react";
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
import { Icon } from "@/components/ui/icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { SourceFan } from "@/components/source-logos";
import { openTicketImport } from "@/board/board-ui-store";
import { selectAccount, useAccounts } from "@/data/accounts";
import { useBoard, useBoardSelect } from "@/data/board";
import { useProjectGit } from "@/data/project-git";
import { openBoard, openDocs, openPullRequests, openScm, openUsage } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import type { AppInfoState } from "@/rpc/use-app-info";
import { openSettingsTab } from "@/settings/settings-store";
import { useSignIn } from "@/settings/sign-in-section";
import { planName } from "@/usage/plan-left";
import { useFiveHourWindow } from "@/usage/five-hour";
import { selectedClaudeAccount } from "@/usage/selected-account";
import { sidebarGitView } from "./project-git-words";
import {
  allProjectsText,
  boardCountsText,
  boardMenuRows,
  fiveHourText,
  headerGitText,
  inProgressCount,
  inProgressText,
} from "./sidebar-panel-words";

/*
 * UI v2 sidebar panel (docs/design/ui-v2/Sidebar.dc.html, the panel beside the rail; spec Goal 1
 * card 3): the project header (or All projects'), the Board card and its Boards menu, the blue New chat, the 5-hour bar and the account row with Pull requests and Docs. Theme tokens only, so all
 * 11 themes carry it.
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

/**
 * The panel's header (Sidebar.dc.html): the current workspace's name, then how many projects it
 * holds and how many of their chats run. The panel always shows the whole workspace (owner
 * 2026-12-15: the rail picks no project).
 */
export function AllProjectsHeader({
  name,
  projects,
  running,
}: {
  /** The current workspace's name (Sidebar.dc.html `ws.name`): "Personal", or the organization's. */
  readonly name: string;
  readonly projects: number;
  readonly running: number;
}) {
  return (
    <div data-testid="sidebar-all-header" className="flex flex-col gap-1.5 pt-0.5 pr-0.5 pl-1">
      <h2 data-testid="sidebar-all-name" className="m-0 min-w-0 truncate text-ui-lg font-semibold tracking-tight text-text">
        {name}
      </h2>
      <span data-testid="sidebar-all-count" className="truncate font-mono text-ui-xs text-text-muted">
        {allProjectsText(projects, running)}
      </span>
    </div>
  );
}

/**
 * New chat, full width in Vercel blue (`--new-chat`, the same in every theme), white text, its label
 * centred on the whole button. Its options (a chat in a worktree) open from the small caret laid
 * over its right end, so the caret never pushes the label off-centre.
 */
export function NewChatButton({ onClick, menu }: { readonly onClick: () => void; readonly menu: ReactNode }) {
  return (
    <div className="relative flex h-8 w-full items-stretch overflow-hidden rounded-md bg-new-chat text-new-chat-fg">
      <button
        type="button"
        data-testid="new-chat"
        onClick={onClick}
        className={cn(
          "flex min-w-0 flex-1 items-center justify-center gap-2 px-8 text-ui-base font-medium transition-colors hover:bg-new-chat-hover",
          FOCUS,
          "focus-visible:ring-inset",
        )}
      >
        <Icon name="compose" />
        New chat
      </button>
      {menu}
    </div>
  );
}

/** The class the New chat menu's trigger takes, so it reads as the button's own right end. */
export const NEW_CHAT_MENU_TRIGGER = cn(
  "absolute inset-y-0 right-0 flex w-8 items-center justify-center text-new-chat-fg/80 transition-colors hover:bg-new-chat-hover hover:text-new-chat-fg",
  FOCUS,
  "focus-visible:ring-inset",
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
    <span data-testid="sidebar-board-option-meta" title={text === "" ? undefined : text} className="truncate text-ui-sm text-text-muted tabular-nums">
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
 * Each half of the Board card: its own hover fill and focus ring, inside the card's corners.
 * `outline-solid` matters: `outline-none` sets Tailwind v4's outline style to none, and a bare
 * `outline-2` only sets the width, so without it the keyboard ring never draws.
 */
const BOARD_CARD_PART =
  "flex h-full items-center text-text outline-none transition-colors hover:bg-sidebar-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring";

/**
 * The Board card (Sidebar.dc.html, design sync 2026-12-14; split 2026-12-15, owner-refs
 * 2026-12-15-board-card-split.png), between the header and New chat: 56 px, raised (a soft fill, a
 * top light and a shadow). Two buttons share it. The main part (the three card sources fanned,
 * "Board" and the selected board's name) opens that board in the dock. The caret part opens the
 * Boards menu: one row per project board with its card counts, the selected one ticked, then
 * "Connect a tracker" (the Import dialog). Each part lights on its own on hover; a thin line
 * between them shows only then.
 */
export function BoardCard({ boards, selectedId }: { readonly boards: ReadonlyArray<BoardChoice>; readonly selectedId: string }) {
  const selected = boards.find(({ project }) => project.id === selectedId) ?? boards[0];
  const rows = boardMenuRows(
    boards.map(({ project }) => ({ id: project.id, name: project.name })),
    selected?.project.id ?? null,
  );
  const threadsOf = new Map(boards.map(({ project, threads }) => [project.id, threads]));
  if (selected === undefined) return null;
  const name = selected.project.name;
  const names = boardCardNames(name);
  return (
    <div
      data-testid="sidebar-board"
      data-project-id={selected.project.id}
      className="group/board board-card-raised relative flex h-14 w-full items-stretch rounded-card"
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
            className={cn(BOARD_CARD_PART, "min-w-0 flex-1 cursor-pointer gap-2.5 rounded-l-card pr-2 pl-2.5 text-left")}
          >
            <SourceFan />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-ui-md font-semibold">Board</span>
              <span data-testid="sidebar-board-name" title={name} className="truncate text-ui-sm text-text-muted">
                {name}
              </span>
            </span>
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{names.openTip}</TooltipContent>
      </Tooltip>
      {/* The line between the two parts: on hover only. */}
      <span
        aria-hidden
        data-testid="sidebar-board-divider"
        className="my-3 w-px shrink-0 bg-sidebar-line opacity-0 transition-opacity group-hover/board:opacity-100"
      />
      {/* Non-modal on purpose (the primitive default): see dropdown-menu.tsx. */}
      <DropdownMenu modal={false}>
        <Tooltip disableHoverableContent>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                data-testid="sidebar-board-switch"
                aria-label={names.switch}
                className={cn(BOARD_CARD_PART, "w-9 shrink-0 cursor-pointer justify-center rounded-r-card")}
              >
                <Icon name="chevronUpDown" size="sm" className="shrink-0 text-text-muted" />
              </button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="bottom">{names.switch}</TooltipContent>
        </Tooltip>
        {/* As wide as the whole card (the panel less its 12 px sides), its right edge on the caret's. */}
        <DropdownMenuContent
          data-testid="sidebar-boards-menu"
          aria-label="Boards"
          align="end"
          sideOffset={6}
          className="flex w-[calc(var(--sidebar-width)-1.5rem)] flex-col gap-0.5 rounded-xl border-border bg-surface p-1.5 shadow-board-menu"
        >
          <DropdownMenuLabel className="flex h-6.5 items-center px-2 py-0 text-ui-sm font-normal text-text-muted">Boards</DropdownMenuLabel>
          {rows.map((row) => (
            <DropdownMenuItem
              key={row.projectId}
              role="menuitemradio"
              aria-checked={row.checked}
              data-testid="sidebar-board-option"
              data-project-id={row.projectId}
              data-checked={row.checked ? "true" : "false"}
              onSelect={() => openBoard(row.projectId)}
              className={cn("h-11 gap-2.5 rounded-lg px-2 py-0 text-text", row.checked && "bg-sidebar-current")}
            >
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span title={row.name} className="truncate text-ui-base">{row.name}</span>
                <BoardRowCounts projectId={row.projectId} threads={threadsOf.get(row.projectId) ?? []} />
              </span>
              <Icon name="check" size="sm" className={cn("shrink-0 text-text", !row.checked && "opacity-0")} />
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator className="mx-1.5 my-1 bg-sidebar-line" />
          <DropdownMenuItem
            data-testid="sidebar-board-connect"
            onSelect={() => {
              openBoard(selected.project.id);
              openTicketImport(selected.project.id);
            }}
            className="h-8 gap-2 rounded-lg px-2 py-0 text-text-muted"
          >
            <Icon name="add" size="sm" className="text-text-muted" />
            Connect a tracker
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
          className={cn("-mx-1 flex cursor-default flex-col gap-2 rounded-md px-1.5 py-1 hover:bg-surface", FOCUS)}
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
          className={cn("flex h-9 min-w-0 items-center gap-2 rounded-tile pr-2 pl-1 text-left hover:bg-surface", FOCUS)}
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
          <span className="flex min-w-0 flex-col gap-0.5">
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

/** A 32 px ghost icon button with its tooltip above (the account row's Pull requests and Docs). */
function FooterIcon({
  testId,
  label,
  icon,
  onClick,
  disabled,
}: {
  readonly testId: string;
  readonly label: string;
  readonly icon: "pullRequest" | "docs";
  readonly onClick?: () => void;
  readonly disabled?: boolean;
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
          className={cn("size-8 shrink-0 rounded-tile text-text-muted", disabled === true && "opacity-50")}
        >
          <Icon name={icon} />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * Pull requests (UI v2: every project's, in their own panel) and Docs, at the account row's right
 * end. Pull requests is the host owner's (its RPC is owner-only, like Scheduled). Docs opens the
 * Docs panel: every project's pages (docs/docs-panel.tsx); its Editor* RPCs are owner-only too.
 */
export function FooterIcons({ owner }: { readonly owner: boolean }) {
  return (
    <>
      <FooterIcon
        testId="sidebar-pull-requests"
        label={owner ? "Pull requests" : "Pull requests (the host's owner only)"}
        icon="pullRequest"
        disabled={!owner}
        onClick={openPullRequests}
      />
      <FooterIcon
        testId="sidebar-docs"
        label={owner ? "Docs" : "Docs (the host's owner only)"}
        icon="docs"
        disabled={!owner}
        onClick={openDocs}
      />
    </>
  );
}
