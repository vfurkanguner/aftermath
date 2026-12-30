import { type Account, type AccountKind, type AgentInfo, ACCOUNT_KIND_INFO, accountLabel, type PermissionMode } from "@aftermath/contracts";
import { memo, type ReactNode } from "react";
import { AgentLogoMark } from "@/components/agent-logo";
import { initialsOf } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { Combobox, type ComboboxGroup, type ComboboxOption } from "@/components/ui/combobox";
import { Icon } from "@/components/ui/icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useProjectHead } from "@/data/project-head";
import { isGeneralProjectId } from "@/data/store";
import { ariaShortcut, formatShortcut } from "@/dock/shortcuts";
import { cn } from "@/lib/utils";
import { openSettingsTab } from "@/settings/settings-store";
import { switchableAccounts } from "@/usage/selected-account";
import { MODE_LABEL } from "./chat-header";
import { UNDER_CLASS, UNDER_NAME_CLASS, UNDER_PROBLEM_CLASS } from "./composer-controls";
import { MachineHere, MachinePicker } from "./machine-picker";

/*
 * The quiet row under the message box: what a message runs with and is rarely changed. At the start
 * the project and Worktree (a new thread), the permission mode and the machine; at the end the
 * account and how full the thread is. What needs the owner says so in its own place, in amber.
 */

/** The thread's account is gone (removed): the picker says so until another is chosen. */
const REMOVED_ACCOUNT_VALUE = "__removed-account__";
const REMOVED_ACCOUNT_LABEL = "Removed account";
const SIGN_IN = "Sign in";
const CREDENTIAL_WARNING = "Not this account's login";
export const ACCOUNT_BUSY_HINT = "Stop the running turn to switch accounts";

/**
 * The composer's account `Select`: live accounts of the agent's kind, plus (on a draft) signed-in
 * accounts of every other available agent (Codex, Antigravity, Muse, Claude) grouped by provider
 * so picking another agent's account switches both agent and account in one click. A thread stays
 * scoped to its own agent's kind (`SetThreadAccount`).
 */
export const AccountPicker = memo(function AccountPicker({
  accounts,
  agents,
  agent,
  current,
  allowSwitchAgent = false,
  removed = false,
  disabled = false,
  disabledHint,
  onChange,
  onAdd,
}: {
  accounts: ReadonlyArray<Account> | null;
  agents?: ReadonlyArray<AgentInfo>;
  agent: AgentInfo["id"];
  current: Account | undefined;
  allowSwitchAgent?: boolean;
  removed?: boolean;
  disabled?: boolean;
  disabledHint?: string | undefined;
  onChange: (accountId: string) => void;
  /** Signs one more in, for accounts of another machine (null: not now). Absent: Settings does. */
  onAdd?: ((what: "add" | "sign-in") => void) | null;
}) {
  const visible = allowSwitchAgent
    ? switchableAccounts(accounts, new Set<string>((agents ?? []).map((a) => a.id)), agent as AccountKind)
    : (accounts ?? []).filter((a) => a.kind === agent);
  if (current === undefined && !removed) return null;
  const kindsShown = [...new Set(visible.map((a) => a.kind))];
  const multiKind = kindsShown.length > 1;
  const groups: Record<string, ComboboxGroup> | undefined = multiKind
    ? Object.fromEntries(
        kindsShown.map((kind) => [
          kind,
          {
            heading: (
              <span className="flex items-center gap-1.5">
                <AgentLogoMark agent={kind} size="sm" />
                {ACCOUNT_KIND_INFO[kind].label}
              </span>
            ),
            label: ACCOUNT_KIND_INFO[kind].label,
          },
        ]),
      )
    : undefined;
  const add = onAdd ?? (() => openSettingsTab("accounts"));
  const label = current === undefined ? REMOVED_ACCOUNT_LABEL : accountLabel(current);
  // Said in its own place: the account's words turn amber until it can run a turn again.
  const signedOut = current?.status === "needs-login" && agents?.find((a) => a.id === agent)?.scripted !== true;
  const problem = signedOut ? SIGN_IN : current === undefined ? REMOVED_ACCOUNT_LABEL : null;
  const options: ComboboxOption[] = [
    ...(current === undefined ? [{ value: REMOVED_ACCOUNT_VALUE, label: REMOVED_ACCOUNT_LABEL, icon: "account" as const, disabled: true }] : []),
    ...visible.map((a): ComboboxOption => {
      const name = accountLabel(a);
      const email = a.identity?.email;
      const subline = email && email !== name ? email : a.identity?.authMethod ?? null;
      return {
        value: a.id,
        label: name,
        keywords: [ACCOUNT_KIND_INFO[a.kind].label, a.kind, ...(email ? [email] : [])],
        description: subline ? <span data-testid="account-picker-email">{subline}</span> : undefined,
        ...(multiKind ? { group: a.kind } : {}),
        icon: (
          // The letter is drawn from an attribute: the option's text stays the account's name alone.
          <span
            aria-hidden="true"
            data-letter={name.slice(0, 1)}
            className="flex size-4.5 shrink-0 items-center justify-center rounded-full bg-s3-fill-2 text-ui-xs leading-none font-semibold text-text uppercase before:content-[attr(data-letter)]"
          />
        ),
        meta: a.credentialWarning === true ? <span role="img" aria-label={CREDENTIAL_WARNING} title={CREDENTIAL_WARNING} className="inline-block size-1.5 rounded-full bg-warn" /> : undefined,
      };
    }),
  ];
  return (
    <Combobox
      aria-label="Account"
      searchPlaceholder="Search accounts…"
      emptyText="No accounts"
      options={options}
      groups={groups}
      value={current?.id ?? REMOVED_ACCOUNT_VALUE}
      disabled={disabled}
      side="top"
      onValueChange={(v) => {
        if (v !== REMOVED_ACCOUNT_VALUE) onChange(v);
      }}
      // Not an account: adds one (Settings on Accounts, unless the caller does it); the choice stays as it was.
      actions={
        onAdd === null
          ? []
          : [
              ...(signedOut ? [{ id: "sign-in", label: `Sign in to ${label}…`, icon: "account" as const, testId: "account-picker-sign-in", onSelect: () => add("sign-in") }] : []),
              { id: "add", label: "Add another account…", icon: "add" as const, testId: "account-picker-add", onSelect: () => add("add") },
            ]
      }
      trigger={
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="account-picker"
          aria-label="Account"
          title={
            disabled && disabledHint !== undefined
              ? disabledHint
              : `Account: ${label}${current?.identity?.email ? ` (${current.identity.email})` : ""}${current?.credentialWarning === true ? `. ${CREDENTIAL_WARNING}` : ""}`
          }
          data-problem={problem === null ? undefined : signedOut ? "signed-out" : "removed"}
          className={cn(UNDER_CLASS, "min-w-0 shrink", problem !== null && UNDER_PROBLEM_CLASS)}
        >
          {problem !== null ? (
            <Icon name="warning" size="sm" className="shrink-0" aria-hidden="true" />
          ) : (
            <span
              aria-hidden="true"
              data-testid="account-avatar"
              data-initials={initialsOf(label)}
              data-letter={label.slice(0, 1)}
              // Drawn from an attribute, so the trigger's text stays the account's name alone.
              className="flex size-4.5 shrink-0 items-center justify-center rounded-full bg-s3-fill-2 text-ui-xs leading-none font-semibold text-text uppercase before:content-[attr(data-letter)]"
            />
          )}
          {/* Moved here from the chat header's account chip (UI v2): its init reported another login. */}
          {current?.credentialWarning === true ? (
            <span data-testid="account-chip-warning" role="img" aria-label={CREDENTIAL_WARNING} className="size-1.5 shrink-0 rounded-full bg-warn" />
          ) : null}
          <span className={cn("max-w-36 min-w-0 truncate", problem === null && UNDER_NAME_CLASS)}>{problem ?? label}</span>
        </Button>
      }
    />
  );
});

const WORKTREE_LABEL = "Worktree";
const WORKTREE_HINT = "Work in a new git worktree of this project";
const WORKTREE_ON_HINT = "On: the first message creates a new git worktree for this thread";
const WORKTREE_SEVERAL_HINT = "On: a thread that changes several repos works on a branch of its own in each";
/** Why the toggle cannot work, from the project head the top bar already reads (no new field). */
const WORKTREE_DISABLED_REASON = {
  "no-git": "Not a git repository",
  missing: "The project folder is missing",
} as const;
/**
 * Final review I2: a column terminal of the draft runs in the project root; turning the toggle on
 * under it would make the chat a worktree chat whose terminal stays in the wrong checkout.
 */
const WORKTREE_SIDE_TERMINAL_REASON = "Close this thread's side panel terminals first: they run in the project folder";
/** The draft header reads the root head under this same project key; this reuses its entry. */
const DRAFT_HEAD_REFRESH_KEY = "draft";

/**
 * The draft's "Worktree" chip (phase 10 T12): off by default, gone with the first message like
 * the account. Disabled (`aria-disabled`, the reason as its tooltip) when the top bar already
 * knows the project is not a git repository or its folder is missing; a `.git` file or a repo
 * with no commits is caught at send, fails closed and keeps the draft.
 */
const WorktreeToggle = memo(function WorktreeToggle({
  projectId,
  on,
  locked,
  several,
  sideTerminal,
  onToggle,
}: {
  projectId: string;
  on: boolean;
  locked: boolean;
  several: boolean;
  /** The draft's column holds a terminal tab. */
  sideTerminal: boolean;
  onToggle: () => void;
}) {
  const head = useProjectHead(projectId, null, DRAFT_HEAD_REFRESH_KEY);
  const reason =
    head?.state === "no-git" || head?.state === "missing"
      ? WORKTREE_DISABLED_REASON[head.state]
      : sideTerminal
        ? WORKTREE_SIDE_TERMINAL_REASON
        : null;
  // A project that cannot host a worktree blocks turning the toggle ON only: a draft opened with
  // it on (a restored layout, a project that stopped being a repo) can always turn it off.
  const disabled = locked || several || (reason !== null && !on);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="composer-worktree-toggle"
          aria-keyshortcuts={ariaShortcut("toggle-worktree")}
          aria-pressed={on}
          aria-disabled={disabled}
          // Like the model picker, a very narrow panel drops it while it is off (the New-chat menu
          // and ⌘K still start a worktree chat); while on it always shows, so the next send never
          // makes a worktree chat unannounced (review M5). A narrow panel keeps only its icon
          // (phase 4's four-chats-narrow).
          className={cn(
            UNDER_CLASS,
            "shrink-0",
            !on && "@max-xs/panel:hidden",
            // On must read as on at a glance, hovered or not: the hover tint alone was the only
            // change before, so a click under the pointer looked like nothing happened.
            on &&
              "bg-link/15 text-link ring-1 ring-link/50 ring-inset hover:bg-link/20 hover:text-link dark:bg-link/15 dark:hover:bg-link/20",
            disabled && "cursor-not-allowed",
            disabled && !several && "opacity-50",
          )}
          onClick={() => {
            if (!disabled) onToggle();
          }}
        >
          <Icon name="branch" size="sm" aria-hidden="true" />
          <span className="@max-md/panel:sr-only">{WORKTREE_LABEL}</span>
          {on ? <Icon name="check" size="sm" className="@max-md/panel:hidden" aria-hidden="true" /> : null}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">{several ? WORKTREE_SEVERAL_HINT : reason ?? (on ? WORKTREE_ON_HINT : WORKTREE_HINT)}</TooltipContent>
    </Tooltip>
  );
});

const SCRIPTED_LABEL = "Scripted";

/** What each permission mode means, on hover. */
const MODE_HINT: Readonly<Record<PermissionMode, string>> = {
  auto: "Auto: Claude uses tools without asking (click for Ask)",
  ask: "Ask: Claude asks before it uses a tool (click for Plan)",
  plan: "Plan: Claude reads and plans, changing nothing, until you approve its plan (click for Auto)",
};

export const ComposerModeControls = memo(function ComposerModeControls({
  mode,
  scripted,
  isDraft,
  draftProjectId,
  machine,
  draftWorktree,
  draftSeveralRepos,
  draftHasSideTerminal,
  starting,
  modeLocked = false,
  threadId,
  running,
  movable,
  onToggleMode,
  onDraftWorktreeToggle,
}: {
  mode: PermissionMode;
  scripted: boolean;
  isDraft: boolean;
  draftProjectId: string | null;
  /** Where a new thread starts, or where a thread that went elsewhere runs; null: on this machine. */
  machine: ReactNode;
  draftWorktree: boolean;
  /** It may change several repositories: always in worktrees. */
  draftSeveralRepos: boolean;
  draftHasSideTerminal: boolean;
  starting: boolean;
  /** The thread has not begun on its machine: nothing takes the pick yet. */
  modeLocked?: boolean;
  threadId: string | null;
  running: boolean;
  movable: boolean;
  onToggleMode: () => void;
  onDraftWorktreeToggle: () => void;
}) {
  return (
    <>
      {isDraft && draftProjectId !== null && !isGeneralProjectId(draftProjectId) ? (
        <WorktreeToggle
          projectId={draftProjectId}
          on={draftWorktree || draftSeveralRepos}
          locked={starting}
          several={draftSeveralRepos}
          sideTerminal={draftHasSideTerminal}
          onToggle={onDraftWorktreeToggle}
        />
      ) : null}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid="permission-toggle"
        data-mode={mode}
        title={`${MODE_HINT[mode]} ${formatShortcut("choose-access")}`}
        aria-keyshortcuts={ariaShortcut("choose-access")}
        className={cn(UNDER_CLASS, "shrink-0")}
        disabled={modeLocked}
        onClick={onToggleMode}
      >
          {/* Auto: tools are allowed (a shield with a check); Ask: Claude raises its hand first. */}
          {mode === "auto" ? (
            <Icon name="trusted" size="sm" aria-hidden="true" />
          ) : mode === "plan" ? (
            <Icon name="plan" size="sm" aria-hidden="true" />
          ) : (
            <Icon name="ask" size="sm" aria-hidden="true" />
          )}
          {MODE_LABEL[mode]}
      </Button>
      {machine !== null ? (
        machine
      ) : !isDraft && movable && threadId !== null ? (
        // Where the thread runs; picking another machine moves it there.
        <MachinePicker threadId={threadId} running={running} />
      ) : isDraft ? (
        <MachineHere />
      ) : null}
      {scripted ? (
        // A fixture-replay build (E2E switch): never mistakable for real Claude.
        <span
          data-testid="agent-scripted-badge"
          // Never read as part of the agent's name, never louder than the controls: a quiet
          // mono tag with a hairline (only E2E builds show it).
          className="ml-1 shrink-0 rounded-sm border border-border px-1.5 font-mono text-ui-xs leading-5 text-text-muted @max-md/panel:hidden"
        >
          {SCRIPTED_LABEL}
        </span>
      ) : null}
    </>
  );
});
