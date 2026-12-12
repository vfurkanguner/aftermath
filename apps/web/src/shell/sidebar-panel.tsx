import { type Account, type Project, type Thread, accountLabel } from "@aftermath/contracts";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Meter } from "@/components/ui/progress";
import { TintedIcon } from "@/components/ui/tinted-icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { hueOf } from "@/components/ui/hue";
import { RunIcon, threadLampState } from "@/components/run-lamp";
import { SourceFan } from "@/components/source-logos";
import { useAccounts } from "@/data/accounts";
import { usePlanLimits } from "@/data/usage";
import { openBoard, openScm, openThread, openUsage } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import type { AppInfoState } from "@/rpc/use-app-info";
import { openSettingsTab } from "@/settings/settings-store";
import { useSignIn } from "@/settings/sign-in-section";
import { UsagePlanChip } from "@/usage/plan-chip";
import { nextReset, windowView } from "@/usage/plan-math";
import { selectedClaudeAccount } from "@/usage/selected-account";
import { fiveHourText, inProgressCount, inProgressText, runningChats } from "./sidebar-panel-words";

/*
 * UI v2 sidebar panel (docs/superpowers/specs/2026-12-13-ui-v2-board-cards.md, Goal 1 card 3):
 * the project header, the blue New chat, the Board button, the Running list, the 5-hour bar and
 * the account row. Every piece reads theme tokens only, so all 11 themes carry it.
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
 * The shared board's people, overlapping avatars. Only an organization workspace shares a board,
 * so a personal (local) board passes none and nothing draws.
 */
function MemberAvatars({ members }: { readonly members: ReadonlyArray<BoardMember> }) {
  if (members.length === 0) return null;
  const shown = members.slice(0, MEMBERS_SHOWN);
  const more = members.length - shown.length;
  const names = members.map((m) => m.name).join(", ");
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span data-testid="sidebar-members" data-count={members.length} aria-label={`Shared with ${names}`} className="flex shrink-0 items-center">
          {shown.map((m, i) => (
            <Avatar key={m.id} name={m.name} seed={m.id} src={m.avatarUrl ?? null} size="xs" className={cn("ring-2 ring-sidebar", i > 0 && "-ml-1.5")} />
          ))}
          {more > 0 ? <span className="ml-1 text-ui-xs text-text-muted tabular-nums">{`+${more}`}</span> : null}
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom">{names}</TooltipContent>
    </Tooltip>
  );
}

/** The project the panel is about: its colour mark, its name, and its board's people. */
export function ProjectHeader({
  project,
  members,
  children,
}: {
  readonly project: Project | undefined;
  readonly members: ReadonlyArray<BoardMember>;
  /** The project's menu, wrapped around the name (Open, Reveal, Remove…). */
  readonly children?: (row: ReactNode) => ReactNode;
}) {
  if (project === undefined) {
    return (
      <div data-testid="sidebar-project-header" className="flex h-8 items-center gap-2 px-1 text-ui-base font-semibold text-text-muted">
        <Icon name="folder" />
        No project
      </div>
    );
  }
  const row = (
    <div
      data-testid="sidebar-project-header"
      data-project-id={project.id}
      title={`${project.name}\n${project.path}`}
      className="flex h-8 min-w-0 flex-1 items-center gap-2 px-1"
    >
      <TintedIcon name="folder" hue={hueOf(project.id)} size="sm" />
      <span data-testid="sidebar-project-name" className="min-w-0 truncate text-ui-md font-semibold text-text">
        {project.name}
      </span>
    </div>
  );
  return (
    <div className="flex min-w-0 items-center gap-2">
      {children === undefined ? row : children(row)}
      <MemberAvatars members={members} />
    </div>
  );
}

/**
 * New chat, full width in Vercel blue (`--new-chat`, the same in every theme), with its options
 * menu as the right end of the same button.
 */
export function NewChatButton({ onClick, menu }: { readonly onClick: () => void; readonly menu: ReactNode }) {
  return (
    <div className="flex h-8 w-full items-stretch overflow-hidden rounded-md bg-new-chat text-new-chat-fg shadow-xs">
      <button
        type="button"
        data-testid="new-chat"
        onClick={onClick}
        className={cn(
          "flex min-w-0 flex-1 items-center justify-center gap-2 text-ui-base font-medium transition-colors hover:bg-new-chat-hover",
          FOCUS,
          "focus-visible:ring-inset",
        )}
      >
        <Icon name="compose" />
        New chat
      </button>
      <span aria-hidden="true" className="my-1.5 w-px bg-new-chat-fg/30" />
      {menu}
    </div>
  );
}

/** The class the New chat menu's trigger takes, so it reads as the button's other half. */
export const NEW_CHAT_MENU_TRIGGER = cn(
  "flex w-8 shrink-0 items-center justify-center text-new-chat-fg transition-colors hover:bg-new-chat-hover",
  FOCUS,
  "focus-visible:ring-inset",
);

/**
 * The Board button: the three card sources fanned (Aftermath, Jira, Linear), "Board", and how
 * many of the project's cards are in progress.
 */
export function BoardButton({ project, threads }: { readonly project: Project | undefined; readonly threads: ReadonlyArray<Thread> }) {
  const n = inProgressCount(threads);
  const count = inProgressText(n);
  return (
    <Button
      data-testid="sidebar-board"
      data-count={n}
      variant="ghost"
      disabled={project === undefined}
      onClick={() => project !== undefined && openBoard(project.id)}
      aria-label={project === undefined ? "Board" : `Board for ${project.name}${count === "" ? "" : `, ${count}`}`}
      className="h-9 w-full justify-start gap-2 rounded-md border border-border bg-surface px-2 text-ui-base text-text hover:bg-surface-2"
    >
      <SourceFan />
      <span className="font-medium">Board</span>
      {count === "" ? null : (
        <span data-testid="sidebar-board-count" className="ml-auto text-ui-xs text-text-muted tabular-nums">
          {count}
        </span>
      )}
    </Button>
  );
}

/** A section's small heading ("Running", "Recent") with an optional count on its right. */
export function PanelSection({ title, count, children, testId }: { readonly title: string; readonly count?: number; readonly children?: ReactNode; readonly testId?: string }) {
  return (
    <div className="flex h-7 items-center gap-2 pl-1" data-testid={testId}>
      <span className="text-ui-xs font-semibold text-text-muted">{title}</span>
      {count === undefined || count === 0 ? null : <span className="text-ui-xs text-text-muted tabular-nums">{count}</span>}
      <div className="ml-auto flex items-center gap-1">{children}</div>
    </div>
  );
}

/**
 * Running: every chat that runs or waits for the owner, across projects, the waiting ones first.
 * A row opens its chat; nothing shows while all is quiet.
 */
export function RunningList({
  projects,
  activeThreadId,
}: {
  readonly projects: ReadonlyArray<{ readonly project: Project; readonly threads: ReadonlyArray<Thread> }>;
  readonly activeThreadId: string | null | undefined;
}) {
  const chats = useMemo(() => runningChats(projects), [projects]);
  const names = useMemo(() => new Map(projects.map(({ project }) => [project.id, project.name])), [projects]);
  if (chats.length === 0) return null;
  return (
    <div data-testid="sidebar-running-list" data-count={chats.length} className="flex flex-col">
      <PanelSection title="Running" count={chats.length} />
      <ul className="flex flex-col gap-0.5">
        {chats.map((t) => {
          const state = threadLampState(t.status);
          return (
            <li key={t.id}>
              <button
                type="button"
                data-testid="running-row"
                data-thread-id={t.id}
                data-state={state}
                aria-current={t.id === activeThreadId ? "true" : undefined}
                // Title and project are truncated in the row: the full text on hover (the audit's rule).
                title={`${t.title}\n${names.get(t.projectId) ?? ""}`}
                onClick={() => openThread(t.id, t.projectId)}
                className={cn(
                  "flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-1 text-left text-ui-base text-text hover:bg-surface aria-[current=true]:bg-surface-2",
                  FOCUS,
                  "focus-visible:ring-inset",
                )}
              >
                <span className="flex size-6 shrink-0 items-center justify-center">
                  <RunIcon state={state} />
                </span>
                <span className="min-w-0 flex-1 truncate">{t.title}</span>
                <span className="max-w-[40%] shrink-0 truncate text-ui-xs text-text-muted">{names.get(t.projectId) ?? ""}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** setTimeout's longest wait; a later reset is looked at again after it. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * The 5-hour bar: the selected Claude account's 5-hour window as a meter (share used), its plan
 * chip beside the label. The whole block opens Usage. One `WatchPlanLimits` stream feeds both.
 */
export function UsageBar() {
  const limits = usePlanLimits();
  const account = selectedClaudeAccount(useAccounts());
  const accountId = account?.id;
  const fiveHour = useMemo(
    () => (limits === null || accountId === undefined ? undefined : limits.rateLimits.find((l) => l.accountId === accountId && l.window === "five_hour")),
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
          aria-label={`Usage: 5-hour ${text}`}
          className={cn("flex cursor-default flex-col gap-1.5 rounded-md px-2 py-1.5 hover:bg-surface", FOCUS)}
        >
          <div className="flex items-center gap-2 text-ui-xs">
            <span className="font-medium text-text">5-hour usage</span>
            <span data-testid="usage-five-hour-text" className="text-text-muted tabular-nums">
              {text}
            </span>
            <UsagePlanChip limits={limits} />
          </div>
          <Meter
            data-testid="usage-five-hour-bar"
            value={left === null ? 0 : 100 - left}
            tone={view === null ? "neutral" : view.tone}
            valueText={view?.reset ?? text}
            aria-label="5-hour usage"
          />
        </div>
      </TooltipTrigger>
      <TooltipContent side="right">{view?.reset === undefined || view.reset === null ? "Usage ⌘U" : `5-hour limit ${view.reset} · Usage ⌘U`}</TooltipContent>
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

/** Who the account button names: the signed-in person, else the selected Claude account. */
const accountName = (signedIn: string | null, account: Account | undefined): string =>
  signedIn ?? (account === undefined ? "Account" : accountLabel(account));

/**
 * The account button: the person's avatar (the server's state as a dot on it) and name, and under
 * the name the server status. Opens Settings › Accounts.
 */
function AccountButtonView({ app, signedInName }: { readonly app: AppInfoState; readonly signedInName: string | null }) {
  const account = selectedClaudeAccount(useAccounts());
  const name = accountName(signedInName, account);
  const { info } = app;
  return (
    <button
      type="button"
      data-testid="sidebar-account"
      onClick={() => openSettingsTab("accounts")}
      aria-label={`${name}: account settings`}
      className={cn("flex h-11 min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 text-left hover:bg-surface", FOCUS)}
    >
      <span className="relative shrink-0">
        <Avatar name={name} seed={account?.id ?? name} size="md" />
        <span
          aria-hidden="true"
          data-testid="sidebar-account-status"
          data-status={app.status}
          className={cn("absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-sidebar", STATUS_DOT[app.status])}
        />
      </span>
      <span className="flex min-w-0 flex-col">
        <span data-testid="sidebar-account-name" className="truncate text-ui-base font-medium text-text">
          {name}
        </span>
        <Tooltip>
          <TooltipTrigger asChild>
            <span data-testid="server-status" className="truncate text-ui-xs text-text-muted">
              {statusText(app)}
            </span>
          </TooltipTrigger>
          {info ? (
            <TooltipContent side="top" align="start">
              <span data-testid="server-status-details">{`${info.dataDir} · pid: ${info.pid} · started ${info.serverStartedAt}`}</span>
            </TooltipContent>
          ) : null}
        </Tooltip>
      </span>
    </button>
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

/** A 32 px icon button with its tooltip above (the account row's PR and Docs). */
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
          className={cn("size-8 shrink-0 text-text-muted", disabled === true && "opacity-50")}
        >
          <Icon name={icon} />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * Pull requests (the project's Source Control, where its branches and PRs live) and Docs, beside
 * the account button. Docs has no screen yet (Goal 7): it says so instead of opening nothing.
 */
export function FooterIcons({ project }: { readonly project: Project | undefined }) {
  return (
    <>
      <FooterIcon
        testId="sidebar-pull-requests"
        label="Pull requests"
        icon="pullRequest"
        disabled={project === undefined}
        onClick={() => project !== undefined && openScm(project.id)}
      />
      <FooterIcon testId="sidebar-docs" label="Docs (coming soon)" icon="docs" disabled />
    </>
  );
}
