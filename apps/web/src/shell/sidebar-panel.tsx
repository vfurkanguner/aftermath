import { type Account, type Project, type Thread, accountLabel } from "@aftermath/contracts";
import { type ReactNode, useEffect, useMemo, useState } from "react";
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
import { RunIcon, threadLampState } from "@/components/run-lamp";
import { SourceFan } from "@/components/source-logos";
import { selectAccount, useAccounts } from "@/data/accounts";
import { useProjectGit } from "@/data/project-git";
import { usePlanLimits } from "@/data/usage";
import { openBoard, openDocs, openPullRequests, openScm, openThread, openUsage } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import type { AppInfoState } from "@/rpc/use-app-info";
import { openSettingsTab } from "@/settings/settings-store";
import { useSignIn } from "@/settings/sign-in-section";
import { planName } from "@/usage/plan-left";
import { nextReset, windowView } from "@/usage/plan-math";
import { selectedClaudeAccount } from "@/usage/selected-account";
import { sidebarGitView } from "./project-git-words";
import {
  allProjectsText,
  fiveHourText,
  headerGitText,
  inProgressCount,
  inProgressText,
  runningChats,
  runningSubline,
} from "./sidebar-panel-words";

/*
 * UI v2 sidebar panel (docs/design/ui-v2/Sidebar.dc.html, the panel beside the rail; spec Goal 1
 * card 3): the project header (or All projects'), the blue New chat, the Board button, the Running
 * list, the 5-hour bar and the account row with Pull requests and Docs. Theme tokens only, so all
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
 */
function HeaderGitLine({ projectId, projectName }: { readonly projectId: string; readonly projectName: string }) {
  const view = sidebarGitView(useProjectGit(projectId));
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
      className={cn("-mx-1 flex min-w-0 self-start rounded-md px-1 text-left hover:bg-surface", FOCUS)}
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
 * The All projects view's header (Sidebar.dc.html, `view="all"`): "All projects", then how many
 * projects it spans and how many of their chats run. No Board button: a board is one project's.
 */
export function AllProjectsHeader({ projects, running }: { readonly projects: number; readonly running: number }) {
  return (
    <div data-testid="sidebar-all-header" className="flex flex-col gap-1.5 pt-0.5 pr-0.5 pl-1">
      <h2 data-testid="sidebar-all-name" className="m-0 min-w-0 truncate text-ui-lg font-semibold tracking-tight text-text">
        All projects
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
    <div className="relative flex h-8 w-full items-stretch overflow-hidden rounded-lg bg-new-chat text-new-chat-fg">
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

/**
 * The Board button (an outlined row, 38 px): the three card sources fanned (Aftermath, Jira,
 * Linear), "Board", how many of the project's cards are in progress, and a caret.
 */
export function BoardButton({ project, threads }: { readonly project: Project; readonly threads: ReadonlyArray<Thread> }) {
  const n = inProgressCount(threads);
  const count = inProgressText(n);
  return (
    <button
      type="button"
      data-testid="sidebar-board"
      data-project-id={project.id}
      data-count={n}
      onClick={() => openBoard(project.id)}
      aria-label={`Open board${count === "" ? "" : `, ${count}`}`}
      className={cn(
        "flex h-9.5 w-full items-center gap-2 rounded-lg border border-border pr-2.5 pl-2 text-ui-base text-text transition-colors hover:bg-surface",
        FOCUS,
      )}
    >
      <SourceFan />
      <span className="flex-1 text-left">Board</span>
      {count === "" ? null : (
        <span data-testid="sidebar-board-count" className="text-ui-sm text-text-muted tabular-nums">
          {count}
        </span>
      )}
      <Icon name="chevronRight" size="sm" className="text-text-muted" />
    </button>
  );
}

/** A section's heading ("Running", "Recent"): muted 12 px, a mono count or actions on its right. */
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
 * Running: every chat that runs or waits for the owner, across projects, the waiting ones first.
 * Each row has two lines: the status and title with its time, then what the chat is doing in
 * muted text (in All projects, its project first). Nothing shows while all is quiet.
 */
export function RunningList({
  projects,
  activeThreadId,
  time,
  showProject,
}: {
  readonly projects: ReadonlyArray<{ readonly project: Project; readonly threads: ReadonlyArray<Thread> }>;
  readonly activeThreadId: string | null | undefined;
  /** All projects: each row's second line names its project before the activity. */
  readonly showProject: boolean;
  /** The row's time on the right (the sidebar's ticking `RowTime`). */
  readonly time: (iso: string) => ReactNode;
}) {
  const chats = useMemo(() => runningChats(projects), [projects]);
  const names = useMemo(() => new Map(projects.map(({ project }) => [project.id, project.name])), [projects]);
  if (chats.length === 0) return null;
  return (
    <section aria-label="Running" data-testid="sidebar-running-list" data-count={chats.length} className="mb-4 flex flex-col gap-0.5">
      <PanelSection title="Running" count={chats.length} />
      {chats.map((t) => {
        const state = threadLampState(t.status);
        const subline = runningSubline(t, showProject ? (names.get(t.projectId) ?? "") : null);
        return (
          <button
            key={t.id}
            type="button"
            data-testid="running-row"
            data-thread-id={t.id}
            data-state={state}
            aria-current={t.id === activeThreadId ? "page" : undefined}
            // Title and activity are truncated in the row: the full text on hover (the audit's rule).
            title={`${t.title}\n${subline}`}
            onClick={() => openThread(t.id, t.projectId)}
            className={cn(
              "flex w-full min-w-0 items-start gap-2 rounded-lg p-2 text-left text-ui-base text-text hover:bg-surface aria-[current=page]:bg-surface-2",
              FOCUS,
              "focus-visible:ring-inset",
            )}
          >
            <span className="mt-px flex shrink-0">
              <RunIcon state={state} />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="flex min-w-0 gap-2">
                <span className="min-w-0 flex-1 truncate">{t.title}</span>
                {time(t.updatedAt)}
              </span>
              <span data-testid="running-row-activity" className="truncate text-ui-sm text-text-muted">
                {subline}
              </span>
            </span>
          </button>
        );
      })}
    </section>
  );
}

/** setTimeout's longest wait; a later reset is looked at again after it. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * The 5-hour bar: the selected Claude account's 5-hour window, "5-hour limit" and "42% used" over
 * a 2 px line in the text colour. The whole block opens Usage.
 */
export function UsageBar() {
  const limits = usePlanLimits();
  const account = selectedClaudeAccount(useAccounts());
  const accountId = account?.id;
  const fiveHour = useMemo(
    () =>
      limits === null || accountId === undefined
        ? undefined
        : limits.rateLimits.find((l) => l.accountId === accountId && l.window === "five_hour"),
    [limits, accountId],
  );
  const [now, setNow] = useState(Date.now);
  const next = fiveHour === undefined ? null : nextReset([fiveHour], now);
  useEffect(() => {
    if (next === null) return;
    const id = setTimeout(() => setNow(Date.now()), Math.min(MAX_TIMEOUT_MS, Math.max(0, next - Date.now()) + 1000));
    return () => clearTimeout(id);
  }, [next]);
  useEffect(() => setNow(Date.now()), [fiveHour]);
  const view = fiveHour === undefined ? null : windowView(fiveHour, now);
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
          className={cn("flex h-9 min-w-0 items-center gap-2 rounded-lg pr-2 pl-1 text-left hover:bg-surface", FOCUS)}
        >
          <span className="relative shrink-0">
            <Avatar name={name} seed={account?.id ?? name} size="sm" />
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
          className={cn("size-8 shrink-0 rounded-lg text-text-muted", disabled === true && "opacity-50")}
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
 * Docs panel: every project's pages (docs/docs-panel.tsx).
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
      <FooterIcon testId="sidebar-docs" label="Docs" icon="docs" onClick={openDocs} />
    </>
  );
}
