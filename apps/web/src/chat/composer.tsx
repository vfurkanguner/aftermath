import { ariaShortcut, formatShortcut } from "@/dock/shortcuts";
import { suggestionKey } from "./suggestion";
import "./composer.css";
import {
  ACCOUNT_KIND_INFO,
  accountLabel,
  commandQuery,
  completeCommand,
  filterCommands,
  type Account,
  type AccountKind,
  type AgentInfo,
  type ComposerCommand,
  type PermissionMode,
  type QueuedMessage,
  effortFor,
} from "@aftermath/contracts";
import { CommandMenu, commandOptionId } from "./command-menu";
import { useComposerCommands } from "@/data/composer-commands";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  PromptInput,
  PromptInputBody,
  PromptInputFooter,
  PromptInputSubmit,
  PromptInputTextarea,
} from "@/components/ai-elements/prompt-input";
import { Button } from "@/components/ui/button";
import { Combobox, type ComboboxGroup, type ComboboxOption } from "@/components/ui/combobox";
import { AgentLogoMark } from "@/components/agent-logo";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { selectAccount, useAccounts } from "@/data/accounts";
import { switchableAccounts } from "@/usage/selected-account";
import { useProjectHead } from "@/data/project-head";
import {
  QUIET_FOCUS_ATTR,
  REVEAL_COMPOSER_EVENT,
  draftKey,
  setDraftEmpty,
  setDraftProject,
  setDraftWorktree,
} from "@/dock/dock-store";
import { initialsOf } from "@/components/agent-mark";
import { AgentSwitchStrip } from "./agent-switch-strip";
import { AgentModelPill, CHIP_CLASS, CHIP_QUIET_CLASS, ProjectChip } from "./composer-controls";
import { DraftMachinePicker, CLOUD_HOST, DraftPlaceNote, isSignInAgent } from "./draft-machine";
import { pickCloud, setNewThreadPlace, useDraftPlace } from "./draft-place";
import { MachinePicker } from "./machine-picker";
import { type CloudAsk, connectAgentsOn, openCloudWindow } from "@/machines/cloud-setup";
import { isRemoteWindow } from "@/remote/remote-config";
import { openSettingsTab } from "@/settings/settings-store";
import { useHasSideTerminal } from "@/side/side-tabs-store";
import { noteTextNow } from "@/side/notes/note-drafts";
import { noteFileName, noteTitleOf, useNotesWhen } from "@/data/notes";
import { cn } from "@/lib/utils";
import {
  interrupt,
  sendThere,
  stopThere,
  useProject,
  sendQueuedNow,
  isGeneralProjectId,
  queueMessage,
  removeQueued,
  send,
  setMode,
  setThreadEffort,
  setThreadAgent,
  lastEffortFor,
  rememberEffort,
  setNewChatAgent,
  setThreadAccount,
  startThread,
  takeQueued,
  takeSendRejection,
  takeUnsent,
  takeUnsentAttachmentMeta,
  takeUnsentAttachments,
  useThreadMeta,
} from "@/data/store";
import { compactTags, onlyTags, removeTag, renameTags } from "./attachment-tags";
import { HistoryBanner } from "./history-banner";
import { getQuote, setQuote, useQuote, withQuote } from "./quote";
import { QuoteRow } from "./quote-menu";
import { ThreadRoom } from "./thread-room";
import { AttachmentTray } from "./attachment-tray";
import { secretWarning, useAttachmentTray, type RestoredAttachments, type TrayItem } from "./attachments";
import { MODE_LABEL } from "./chat-header";
import { ChatDropOverlay } from "./drop-overlay";
import { QueuedMessages } from "./queued-messages";
import { JobRows, JobsCount, JobsHeader } from "./background-jobs";
import { ComposerTray, type TrayTone } from "./composer-tray";
import { HeldGuestMessages } from "./guest-links";
import { recordPrompt, shownText, stepHistory, walksHistory, type HistoryWalk } from "./prompt-history";
import { MentionMenu, type MentionItem, mentionOptionId, mentionText, MentionSearch, NO_HITS } from "./mention-menu";
import { TagHighlight } from "./tag-highlight";
import { COUNTDOWN_MS } from "@/voice/auto-send";
import { getDictationView, setDictationSink, stopDictation, subscribeDictation } from "@/voice/dictation";
import { noteComposerFocus } from "@/voice/dictation-hotkey";
import { needsSpaceBefore } from "@/voice/transcript";
import { DictationButton, DictationErrorHeader, DictationHeader, LiveWords, useDictationTray, useLiveWords } from "@/voice/dictation-ui";
import { type PanelVoiceActions, registerPanelVoice } from "@/voice/voice-targets";
import { startVoiceMode, useVoiceMode, voiceModeAvailable } from "@/voice/voice-mode";
import { VoiceNotice, VoiceOverlay } from "@/voice/voice-overlay";
import { announceMessageSent } from "./sent-signal";
import { awaitUserMessage, turnCount } from "@/data/use-thread";
import { Icon } from "@/components/ui/icon";

export interface DraftValues {
  agent: AgentInfo["id"];
  model: string;
  /** AFT-642: the picked effort; absent or null: the model's default. */
  effort?: string | null;
  mode: PermissionMode;
  /** The chosen account; `null` follows the agent's default account (even if that changes). */
  accountId: string | null;
}

/** AFT-642: the draft's effort for `CreateThread`, when its model takes it. */
const draftEffort = (agents: ReadonlyArray<AgentInfo>, draft: DraftValues): { effort?: string } => {
  const effort = effortFor(agents.find((a) => a.id === draft.agent)?.models.find((m) => m.id === draft.model), draft.effort);
  return effort === undefined ? {} : { effort };
};

/**
 * The account a draft would run on: the chosen one while it is still a live account of the
 * agent's kind, else that kind's default. A removed or foreign choice never survives.
 */
export const resolveDraftAccount = (
  accounts: ReadonlyArray<Account> | null,
  agent: AgentInfo["id"],
  chosen: string | null,
): Account | undefined => {
  const ofKind = (accounts ?? []).filter((a) => a.kind === agent);
  return ofKind.find((a) => a.id === chosen) ?? ofKind.find((a) => a.isDefault) ?? ofKind[0];
};

export type ComposerTarget =
  | {
      kind: "draft";
      projectId: string | null;
      draft: DraftValues;
      onDraft: (d: DraftValues) => void;
      /** The draft panel's "Worktree" toggle (its params): the first send makes a worktree chat. */
      worktree: boolean;
      /**
       * The project chip's and the Worktree toggle's choices. Absent, they go to the dock panel the
       * composer sits in (`setDraftProject`, `setDraftWorktree`); Home, outside any panel, keeps them.
       */
      onProject?: (projectId: string | null) => void;
      onWorktree?: (on: boolean) => void;
      /** The thread exists (its first send may still run): claims it for this panel. */
      onThreadStarted: (threadId: string) => void;
      /** The first send created a thread: the panel turns into that thread in place. */
      onThreadCreated: (threadId: string, projectId: string) => void;
    }
  | {
      kind: "thread";
      threadId: string;
      agent: AgentInfo["id"];
      model: string;
      /** AFT-642: the thread's effort; absent: the model's default. */
      effort?: string | undefined;
      mode: PermissionMode;
      running: boolean;
      /** The thread's account; absent until the workspace has the thread. */
      accountId?: string | undefined;
      /** A root chat: it can move to another machine (the machine picker). */
      movable?: boolean | undefined;
      /** It works on another machine: messages and Stop go there, its settings stay as they are. */
      there?: { readonly name: string; readonly cloud: boolean } | undefined;
    };


/** AFT-651: another agent picked on a thread, switched to as its next message goes. One picked while a turn runs waits on the server instead (`Thread.switchesTo`). */
interface PendingSwitch {
  readonly threadId: string;
  readonly agent: AgentInfo["id"];
  readonly model: string;
  /** Picked by its account (the account picker); absent: that agent's selected account. */
  readonly accountId?: string;
}

/** The thread's account is gone (removed): the picker says so until another is chosen. */
const REMOVED_ACCOUNT_VALUE = "__removed-account__";
const REMOVED_ACCOUNT_LABEL = "Removed account";
const CREDENTIAL_WARNING = "Not this account's login";
const ACCOUNT_BUSY_HINT = "Stop the running turn to switch accounts";

/**
 * The composer's account `Select`: live accounts of the agent's kind, plus (on a draft) signed-in
 * accounts of every other available agent (Codex, Antigravity, Muse, Claude) grouped by provider
 * so picking another agent's account switches both agent and account in one click. A thread stays
 * scoped to its own agent's kind (`SetThreadAccount`).
 */
const AccountPicker = memo(function AccountPicker({
  accounts,
  agents,
  agent,
  current,
  allowSwitchAgent = false,
  removed = false,
  disabled = false,
  disabledHint,
  onChange,
}: {
  accounts: ReadonlyArray<Account> | null;
  agents?: ReadonlyArray<AgentInfo>;
  agent: AgentInfo["id"];
  current: Account | undefined;
  allowSwitchAgent?: boolean;
  removed?: boolean;
  disabled?: boolean;
  disabledHint?: string;
  onChange: (accountId: string) => void;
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
  const label = current === undefined ? REMOVED_ACCOUNT_LABEL : accountLabel(current);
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
      // Not an account: opens Settings on Accounts, where accounts are added; the choice stays as it was.
      actions={[{ id: "add", label: "Add another account…", icon: "add", testId: "account-picker-add", onSelect: () => openSettingsTab("accounts") }]}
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
          // UI v3 (ComposerSlack): the account's initial on a round soft fill.
          className={cn(CHIP_CLASS, "shrink-0 px-1.5", removed && current === undefined && "text-warn")}
        >
          {current === undefined ? (
            <Icon name="account" size="sm" className="shrink-0 text-warn" aria-hidden="true" />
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
          {/* The name is the control's text (and its tooltip); only the avatar is drawn. */}
          <span className="sr-only">{label}</span>
        </Button>
      }
    />
  );
});

const WORKTREE_LABEL = "Worktree";
const WORKTREE_HINT = "Work in a new git worktree of this project";
const WORKTREE_ON_HINT = "On: the first message creates a new git worktree for this thread";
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
  sideTerminal,
  onToggle,
}: {
  projectId: string;
  on: boolean;
  locked: boolean;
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
  const disabled = locked || (reason !== null && !on);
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
            CHIP_CLASS,
            "shrink-0",
            !on && CHIP_QUIET_CLASS,
            !on && "@max-[360px]/panel:hidden",
            // On must read as on at a glance, hovered or not: the hover tint alone was the only
            // change before, so a click under the pointer looked like nothing happened.
            on &&
              "bg-link/15 text-link ring-1 ring-link/50 ring-inset hover:bg-link/20 hover:text-link dark:bg-link/15 dark:hover:bg-link/20",
            disabled && "cursor-not-allowed opacity-50",
          )}
          onClick={() => {
            if (!disabled) onToggle();
          }}
        >
          <Icon name="branch" size="sm" aria-hidden="true" />
          <span className="@max-[440px]/panel:sr-only">{WORKTREE_LABEL}</span>
          {on ? <Icon name="check" size="sm" className="@max-[440px]/panel:hidden" aria-hidden="true" /> : null}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">{reason ?? (on ? WORKTREE_ON_HINT : WORKTREE_HINT)}</TooltipContent>
    </Tooltip>
  );
});

const SCRIPTED_LABEL = "Scripted";
const SUGGESTION_DESCRIPTION = "Suggested message";
const SUGGESTION_KEYS_HINT = "Press Tab to use it, Escape to dismiss it.";
/** The send button while a turn runs: the message waits in the thread's queue (on the server). */
const QUEUE_LABEL = "Queue";
const QUEUE_HINT = "Queue: sent when the current turn completes";
const NO_QUEUE: ReadonlyArray<QueuedMessage> = [];
/** How long a queued message that left the queue may take to show as the thread's user message. */
const QUEUED_SEND_LANDS_MS = 10_000;
/** The toggle's round: Auto → Ask → Plan → Auto. */
const nextMode = (m: PermissionMode): PermissionMode => (m === "auto" ? "ask" : m === "ask" ? "plan" : "auto");
/** What each permission mode means, on hover. */
const MODE_HINT: Readonly<Record<PermissionMode, string>> = {
  auto: "Auto: Claude uses tools without asking (click for Ask)",
  ask: "Ask: Claude asks before it uses a tool (click for Plan)",
  plan: "Plan: Claude reads and plans, changing nothing, until you approve its plan (click for Auto)",
};
/** The `DataTransfer` type of a drag that carries files (a dock tab's drag does not). */
const FILES_DRAG_TYPE = "Files";

/** UI v3 (ComposerSlack `.s3-send`): send and stop, 32 by 30, the text colour's flat fill. */
const SEND_CLASS =
  "h-7.5 w-8 shrink-0 rounded-md bg-text text-bg hover:bg-text/90 disabled:bg-s3-fill-2 disabled:text-text-muted disabled:opacity-100";

const HIDE_LABEL = "Hide composer";
const VOICE_MODE_LABEL = "Start voice mode";
const SHOW_LABEL = "Show composer";
const SHOW_KEPT_HINT = "Show composer: your unsent message is kept";

/**
 * A composer that can fold into a floating button, per chat tab (its panel's params). Folded, it
 * stays mounted under `display: none`, so its unsent text and attachments are kept.
 */
export interface ComposerFold {
  readonly hidden: boolean;
  readonly set: (hidden: boolean) => void;
  /**
   * Where the folded button floats, when the composer is not at the panel's bottom (a draft's Home
   * v2 screen, composer mid-column): a box at the panel's bottom right corner, the button portaled
   * into it. Absent, the button floats just above the composer's own column, as in a thread.
   */
  readonly anchor?: HTMLElement | null | undefined;
}

/**
 * Where a folded composer's button floats: above the composer's column (its root), or, given an
 * anchor, portaled into it at the panel's bottom right. A `null` anchor is one not mounted yet: the
 * button waits for it rather than flash in the column's spot.
 */
export function FoldButtonSpot({ anchor, children }: { anchor: HTMLElement | null | undefined; children: ReactNode }) {
  if (anchor === undefined) {
    return <div className="absolute right-6 bottom-[calc(100%+12px)] z-20 @max-[480px]/panel:right-3">{children}</div>;
  }
  if (anchor === null) return null;
  return createPortal(
    <div data-testid="composer-show-anchored" className="absolute right-6 bottom-6 z-20 @max-md/panel:right-3 @max-md/panel:bottom-3">
      {children}
    </div>,
    anchor,
  );
}

/** The keyCode of a key an IME took (`KeyboardEvent.keyCode` is deprecated, but the only signal WebKit gives). */
const IME_KEY_CODE = 229;
/** Diagnostics: mounted composers holding unsent text (a count, never the text). */
let composersWithText = 0;
export const composerDiagnostics = (): { keptText: number } => ({ keptText: composersWithText });

/** The chat panel a composer sits in carries its dock panel id here. */
const PANEL_ID_SELECTOR = "[data-panel-id]";
const COMPOSER_INPUT_SELECTOR = '[data-testid="composer-input"]';
/** Mounted composers by their chat panel's id (a thread or a draft panel). */
const inserters = new Map<string, (text: string, spaced: boolean, submit: boolean) => void>();
interface PendingText {
  readonly text: string;
  readonly spaced: boolean;
  readonly submit: boolean;
}
/**
 * Text handed to a panel whose composer has not mounted yet (a draft just opened for it). One
 * slot: a newer hand-over replaces it, and the first composer to mount takes or drops it, so text
 * for a panel that never mounts cannot pile up. No timer.
 */
let pendingInsert: { readonly panelId: string; readonly texts: ReadonlyArray<PendingText> } | null = null;

/**
 * Phase 10 (Spotlight, R9): puts `text` into the composer of the chat panel `panelId`, at the
 * caret when the input has had one, else appended, and focuses the input with the caret after
 * it. Keyed by panel id, not thread id, so a focused draft is reachable too. A panel whose
 * composer is not mounted yet (a draft just opened) takes the text when it mounts. `spaced` keeps
 * the text from gluing onto the word before the caret (dictation).
 */
export const insertIntoComposer = (panelId: string, text: string, spaced = false, submit = false): void => {
  const insert = inserters.get(panelId);
  if (insert !== undefined) {
    insert(text, spaced, submit);
    return;
  }
  const queued = pendingInsert?.panelId === panelId ? pendingInsert.texts : [];
  pendingInsert = { panelId, texts: [...queued, { text, spaced, submit }] };
};

// Dictation's finished text lands at the caret like a Spotlight hand-over, spaced from the word
// before; a dictation that is to be sent (Enter, a send phrase, a silence) is then sent as Enter does.
setDictationSink((panelId, text, submit) => insertIntoComposer(panelId, text, true, submit));

/** Whether a dictation is listening (or finishing) for the composer of panel `panelId`. */
const dictatingInto = (panelId: string | null): boolean => {
  const v = getDictationView();
  return panelId !== null && v.purpose === "dictate" && v.panelId === panelId && v.phase !== "idle";
};

const ComposerModeControls = memo(function ComposerModeControls({
  mode,
  scripted,
  isDraft,
  draftProjectId,
  machine,
  fixed,
  draftWorktree,
  draftHasSideTerminal,
  starting,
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
  /** Where a new thread starts, or where a thread that went elsewhere runs. */
  machine: ReactNode;
  /** The thread runs elsewhere: its access stays as it is. */
  fixed: boolean;
  draftWorktree: boolean;
  draftHasSideTerminal: boolean;
  starting: boolean;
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
          on={draftWorktree}
          locked={starting}
          sideTerminal={draftHasSideTerminal}
          onToggle={onDraftWorktreeToggle}
        />
      ) : null}
      {machine}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid="permission-toggle"
        data-mode={mode}
        title={`${MODE_HINT[mode]} ${formatShortcut("choose-access")}`}
        aria-keyshortcuts={ariaShortcut("choose-access")}
        className={cn(CHIP_CLASS, CHIP_QUIET_CLASS, "shrink-0")}
        disabled={fixed}
        onClick={onToggleMode}
      >
          {/* Auto: tools are allowed (a shield with a check); Ask: Claude raises its hand first. */}
          {mode === "auto" ? (
            <Icon name="trusted" size="sm" className="@max-[440px]/panel:hidden" aria-hidden="true" />
          ) : mode === "plan" ? (
            <Icon name="plan" size="sm" className="@max-[440px]/panel:hidden" aria-hidden="true" />
          ) : (
            <Icon name="ask" size="sm" className="@max-[440px]/panel:hidden" aria-hidden="true" />
          )}
          {MODE_LABEL[mode]}
      </Button>
      {!isDraft && movable && threadId !== null ? (
        // Where the chat runs; picking another machine moves it there. A narrow panel keeps its
        // icon alone (the name stays in its label and title); the row wraps rather than clip it.
        <MachinePicker threadId={threadId} running={running} triggerClassName={CHIP_CLASS} labelClassName="@max-md/panel:hidden" />
      ) : null}
      {scripted ? (
        // A fixture-replay build (E2E switch): never mistakable for real Claude.
        <span
          data-testid="agent-scripted-badge"
          // Never read as part of the agent's name, never louder than the controls: a quiet
          // mono tag with a hairline (only E2E builds show it).
          className="ml-1 shrink-0 rounded-sm border border-border px-1.5 font-mono text-ui-xs leading-5 text-text-muted @max-[440px]/panel:hidden"
        >
          {SCRIPTED_LABEL}
        </span>
      ) : null}
    </>
  );
});

/*
 * Unsent text and the attachment tray are plain component state: a dock panel's composer stays
 * mounted while its tab is hidden or dragged to another group, and closing the panel unmounts
 * it, which discards both. The one remount, a draft turning into its thread, hands a failed
 * first send over through the store (`takeUnsent`, `takeUnsentAttachments`).
 */
export function Composer({
  agents,
  target,
  above,
  fold,
  className,
  blockedHint,
  suggestion = null,
}: {
  /**
   * AFT-530: the suggested next message, shown as ghost text while the input is empty (`id`: its
   * turn, so a dismissed one stays dismissed). Tab or → fills it in; Esc dismisses; never sent.
   */
  suggestion?: { readonly id: string; readonly text: string } | null;
  /**
   * Why nothing can be written yet (Home with no project): the input and attach are disabled and
   * the send button says this on hover. Absent, the composer takes input.
   */
  blockedHint?: string | undefined;
  agents: AgentInfo[];
  target: ComposerTarget;
  /** The column's own spacing, replaced where the composer sits outside a chat (Home). */
  className?: string;
  /** Shown right above the input, below the queue, in the composer's column (the thread's pending approvals). */
  above?: ReactNode;
  /** Folding into a floating button; absent, the composer is always shown. */
  fold?: ComposerFold;
}) {
  const hidden = fold?.hidden === true;
  const foldRef = useRef(fold);
  foldRef.current = fold;
  /** Where focus goes once the fold flips: the input after unfolding, the button after folding. */
  const focusAfterFold = useRef<"input" | "button" | null>(null);
  const showButton = useRef<HTMLButtonElement>(null);
  const [showTipOpen, setShowTipOpen] = useState(false);
  /** Unfolds a folded composer (focusing its input if asked); refs only, safe from any closure. */
  const reveal = (focus: boolean): void => {
    const f = foldRef.current;
    if (f === undefined || !f.hidden) {
      if (focus) inputEl()?.focus();
      return;
    }
    focusAfterFold.current = focus ? "input" : null;
    // The button unmounts without a close from Radix: the next fold must not open its tooltip.
    setShowTipOpen(false);
    f.set(false);
  };
  // A first message that failed to send after its thread was created comes back here.
  const [initial] = useState(() => {
    const threadId = target.kind === "thread" ? target.threadId : null;
    const unsentText = threadId === null ? null : takeUnsent(threadId);
    const restored: RestoredAttachments | undefined =
      threadId === null
        ? undefined
        : {
            ids: takeUnsentAttachments(threadId),
            rejection: takeSendRejection(threadId),
            meta: takeUnsentAttachmentMeta(threadId),
          };
    return { text: unsentText ?? "", restored };
  });
  const accounts = useAccounts();
  /** A thread's account move in flight: the picker waits for it. */
  const [switchingAccount, setSwitchingAccount] = useState(false);
  /**
   * AFT-651: another agent picked on a thread's chip (or its account picker): held here, shown on
   * the chip with an undo, and switched (`SetThreadAgent`) as the next message goes.
   */
  const [pendingSwitch, setPendingSwitch] = useState<PendingSwitch | null>(null);
  const [text, setText] = useState(initial.text);
  const quote = useQuote(target.kind === "thread" ? target.threadId : null);
  /** AFT-530: the suggestion (its turn) the owner dismissed with Esc. */
  const [dismissedSuggestion, setDismissedSuggestion] = useState<string | null>(null);
  const ghost = suggestion !== null && text === "" && dismissedSuggestion !== suggestion.id && blockedHint === undefined ? suggestion : null;
  const hasText = text !== "";
  useEffect(() => {
    if (!hasText) return;
    composersWithText += 1;
    return () => {
      composersWithText -= 1;
    };
  }, [hasText]);
  // A chip the server judged another kind ([Image #1] that is a PDF) renames its tag in the text.
  const tray = useAttachmentTray(initial.restored, (from, to) => setText((t) => renameTags(t, new Map([[from, to]]))));
  /**
   * A draft's first send is running: the composer is about to turn into the thread's, so a file
   * added now would be dropped with the draft. Attaching waits until the send ends.
   */
  const [starting, setStarting] = useState(false);
  /** The dock panel this composer sits in (read from the DOM once mounted). */
  const [panelId, setPanelId] = useState<string | null>(null);
  // UI v3 P8d: voice mode on this chat puts its overlay where the input was.
  const voiceMode = useVoiceMode();
  const voiceHere = target.kind === "thread" && panelId !== null && voiceMode.active && voiceMode.panelId === panelId;
  // Unused key "" for a composer outside a panel: no set, no terminal.
  const draftHasSideTerminal = useHasSideTerminal(panelId === null ? "" : draftKey(panelId));
  const startingRef = useRef(false);
  /** Where a file drag opens the drop overlay: the chat's panel, else the composer (set once mounted). */
  const [dropZone, setDropZone] = useState<HTMLElement | null>(null);
  const addFiles = (files: File[]): void => {
    if (startingRef.current || (target.kind === "thread" && target.there !== undefined)) return;
    const added = tray.add(files);
    if (added.length === 0) return;
    // A file dropped on a folded chat unfolds its composer: the tray is where it shows.
    reveal(false);
    // Each attachment's tag goes in at the caret, so the owner can go on writing about it.
    insertAtCaret(`${added.map((i) => i.tag).join(" ")} `, true);
  };
  /** A chip's removal takes its tag out of the text; deleting the tag text keeps the file. */
  const removeAttachment = (item: TrayItem): void => {
    tray.remove(item.localId);
    // Outside an updater, which StrictMode may run twice: the caret must shift exactly once. It
    // keeps its place in the words around it, so the next attach lands where it was.
    const removed = removeTag(text, item.tag, caret.current);
    caret.current = removed.selection;
    setText(removed.text);
    setMention(null);
  };
  const trayTags = useMemo(() => tray.items.map((i) => i.tag), [tray.items]);
  /** The ready items whose text looks like it holds a secret (none the owner said to send anyway), and the set the owner was warned of. */
  const [secretsAllowed, setSecretsAllowed] = useState<ReadonlySet<string>>(() => new Set());
  const secretItems = tray.items.filter((i) => i.state === "ready" && i.secrets.length > 0 && !secretsAllowed.has(i.localId));
  const secretKey = secretItems.map((i) => i.localId).join(" ");
  const [secretAsked, setSecretAsked] = useState<string | null>(null);
  const secretNotice =
    secretKey !== "" && secretAsked === secretKey
      ? `${secretItems.map(secretWarning).join("; ")}. Send again to send it anyway, or remove it.`
      : null;
  const addFilesRef = useRef(addFiles);
  addFilesRef.current = addFiles;
  const fileInput = useRef<HTMLInputElement>(null);
  const isDraft = target.kind === "draft";
  const running = target.kind === "thread" && target.running;
  const values = isDraft ? target.draft : target;
  const agent = agents.find((a) => a.id === values.agent);
  // Project-free daily chats are allowed: drafts with `projectId === null` are always sendable.
  // Where the new thread starts: this Mac, or another machine (a git project only).
  const placeable = target.kind === "draft" && target.projectId !== null && !isGeneralProjectId(target.projectId) && !isRemoteWindow();
  const place = useDraftPlace(placeable, values.agent);
  const draftProject = useProject(target.kind === "draft" ? target.projectId : null);
  // The picked machine cannot take it now: the note under the composer says why.
  const noProject = place.send === "away";
  const threadMeta = useThreadMeta(target.kind === "thread" ? target.threadId : null);
  const queue = threadMeta?.queue ?? NO_QUEUE;
  const switchesTo = threadMeta?.switchesTo;
  const pending: PendingSwitch | null =
    target.kind !== "thread"
      ? null
      : pendingSwitch !== null && pendingSwitch.threadId === target.threadId && pendingSwitch.agent !== target.agent
        ? pendingSwitch
        : switchesTo !== undefined
          ? { threadId: target.threadId, ...switchesTo }
          : null;
  /** Who gets what is typed now: the picked agent, unless the one at work is still to finish. */
  const answers = pending === null || running ? agent : agents.find((a) => a.id === pending.agent);
  /** Moves the thread to the picked agent and model; false when it was refused (the error shows). */
  const applySwitch = async (to: PendingSwitch): Promise<boolean> => {
    const switched = await setThreadAgent(to.threadId, {
      agent: to.agent,
      model: to.model,
      effort: lastEffortFor(to.agent, to.model),
      ...(to.accountId === undefined ? {} : { accountId: to.accountId }),
    });
    if (!switched) return false;
    setPendingSwitch(null);
    if (to.accountId !== undefined) selectAccount(to.accountId);
    return true;
  };
  /** Queued ids this window took back (Edit) or removed: their leaving the queue is no send. */
  const handledQueued = useRef(new Set<string>());
  /** Each queued message seen here: its text and the thread's turn count when it was first seen. */
  const queuedSeen = useRef(new Map<string, { readonly text: string; readonly turnsBefore: number }>());
  const queueThreadId = target.kind === "thread" ? target.threadId : null;
  /*
   * The server sends a queued message on its own, so this window learns of the send only when the
   * message leaves the queue. The view goes back to the bottom (`announceMessageSent`) once that
   * message is actually the thread's newest user message, never when it was merely queued, edited
   * or removed.
   */
  useEffect(() => {
    if (queueThreadId === null) return;
    const seen = queuedSeen.current;
    const present = new Set(queue.map((q) => q.id));
    for (const q of queue) {
      if (!seen.has(q.id)) seen.set(q.id, { text: q.text, turnsBefore: turnCount(queueThreadId) });
    }
    for (const [id, { text, turnsBefore }] of seen) {
      if (present.has(id)) continue;
      seen.delete(id);
      if (handledQueued.current.delete(id)) continue;
      void awaitUserMessage(queueThreadId, text, turnsBefore, QUEUED_SEND_LANDS_MS).then((landed) => {
        if (landed) announceMessageSent(queueThreadId);
      });
    }
  }, [queue, queueThreadId]);

  // Text typed during the send wins; tags of files attached during it alone do not, they follow.
  const restore = (body: string) =>
    setText((t) => (t === "" ? body : onlyTags(t) ? `${body} ${t.trimStart()}` : t));

  /** The input's last selection while it had focus; `null` until it ever had one. */
  const caret = useRef<{ start: number; end: number } | null>(null);
  /** Where the caret goes after an `insertIntoComposer`, applied once the new text rendered. */
  const pendingCaret = useRef<number | null>(null);
  /** Counts hand-overs that asked for a send (a dictation's): each one submits after it rendered. */
  const [submitAsked, setSubmitAsked] = useState(0);
  /**
   * Puts `snippet` at the caret (else at the end) and moves the caret after it. `spaced` keeps a
   * tag from gluing onto the word before it.
   */
  const insertAtCaret = (snippet: string, spaced = false): void => {
    setText((t) => {
      const at = caret.current;
      const start = at === null ? t.length : Math.min(at.start, t.length);
      const end = at === null ? t.length : Math.min(at.end, t.length);
      const piece = spaced && needsSpaceBefore(t.slice(0, start), snippet) ? ` ${snippet}` : snippet;
      pendingCaret.current = start + piece.length;
      return t.slice(0, start) + piece + t.slice(end);
    });
  };

  /**
   * The `@` menu: open from an `@` typed at a word's start while the tray holds anything. `at` is
   * the `@`'s index; `query` what was typed after it, narrowing the list.
   */
  const mentionMenuId = useId();
  /** The input's CSS anchor, for the hide button pinned to its top right (unique per composer). */
  const inputAnchor = `--composer-input-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const [mention, setMention] = useState<{ at: number; query: string; active: number } | null>(null);
  /** The chat's project (a draft's chosen one), whose notes the `@` menu lists with the Global ones. */
  const notesProjectId = isDraft ? target.projectId : (threadMeta?.projectId ?? null);
  const projectNotes = useNotesWhen(notesProjectId, mention !== null);
  const globalNotes = useNotesWhen(null, mention !== null);
  const [mentionHits, setMentionHits] = useState(NO_HITS);
  const mentionMatches: MentionItem[] = (() => {
    if (mention === null) return [];
    const q = mention.query.toLowerCase();
    const files: MentionItem[] = tray.items
      .filter((i) => i.tag.toLowerCase().includes(q) || i.name.toLowerCase().includes(q))
      .map((item) => ({ kind: "file", item }));
    const scopes = notesProjectId === null ? [globalNotes] : [projectNotes, globalNotes];
    const notes: MentionItem[] = scopes
      .flatMap((s) => s.notes)
      .filter((n) => n.archivedMs === null && noteTitleOf(n).toLowerCase().includes(q))
      .map((note) => ({ kind: "note", note }));
    return [...files, ...mentionHits, ...notes];
  })();
  const mentionOpen = mentionMatches.length > 0;
  const activeMention = mentionOpen && mention !== null ? mention.active % mentionMatches.length : 0;
  /** The `@query` typed becomes `piece`, the caret after it. */
  const replaceMention = (at: number, query: string, piece: string): void => {
    setText((t) => {
      pendingCaret.current = at + piece.length;
      return t.slice(0, at) + piece + t.slice(at + 1 + query.length);
    });
  };
  const chooseMention = (m: MentionItem): void => {
    if (mention === null) return;
    // While the chat is starting the tray takes no file: the menu stays open, to choose again.
    if (m.kind === "note" && startingRef.current) return;
    const { at, query } = mention;
    setMention(null);
    if (m.kind === "file") {
      replaceMention(at, query, `${m.item.tag} `);
      return;
    }
    if (m.kind === "hit") {
      replaceMention(at, query, `${mentionText(m.hit)} `);
      return;
    }
    // A note goes as a markdown file of its text now (unsaved edits included): the agent gets it
    // inlined and fenced as untrusted data, like any text attachment.
    const now = noteTextNow(m.note);
    const added = tray.add([new File([now.body], noteFileName(now), { type: "text/markdown" })]);
    const tag = added[0]?.tag;
    if (tag !== undefined) replaceMention(at, query, `${tag} `);
  };
  /** Follows the input after a change: opens, narrows or closes the menu. */
  const trackMention = (value: string, caretAt: number, typedOne: boolean): void => {
    if (mention !== null) {
      const query = value.slice(mention.at + 1, caretAt);
      const closed = caretAt <= mention.at || value[mention.at] !== "@" || /\s/.test(query);
      setMention(closed ? null : { at: mention.at, query, active: 0 });
      return;
    }
    const at = caretAt - 1;
    // The menu shows once it has rows: the tray's files, or the notes (loaded when it opens).
    if (!typedOne || value[at] !== "@") return;
    // `a@b` is an address, not a mention.
    if (at > 0 && !/\s/.test(value[at - 1] ?? "")) return;
    setMention({ at, query: "", active: 0 });
  };
  const onMentionKey = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    // An IME composing text owns Enter and Tab (they commit its candidate), as in the textarea's
    // own Enter handling. WebKit fires that committing key after `compositionend`, so
    // `isComposing` is already false there; its keyCode is still the IME's 229.
    if (!mentionOpen || mention === null || e.nativeEvent.isComposing || e.keyCode === IME_KEY_CODE) return false;
    const n = mentionMatches.length;
    // Shift+Enter stays a newline (it closes the menu by the whitespace it types).
    if (e.key === "Enter" && e.shiftKey) return false;
    switch (e.key) {
      case "ArrowDown":
        setMention({ ...mention, active: (activeMention + 1) % n });
        break;
      case "ArrowUp":
        setMention({ ...mention, active: (activeMention - 1 + n) % n });
        break;
      case "Enter":
      case "Tab": {
        const item = mentionMatches[activeMention];
        if (item !== undefined) chooseMention(item);
        break;
      }
      case "Escape":
        setMention(null);
        break;
      default:
        return false;
    }
    e.preventDefault();
    // Escape closes only the menu, never the panel or a dialog around it.
    e.stopPropagation();
    return true;
  };
  /**
   * AFT-587: the "/" menu, open while the message is a "/" and a command name being typed (no
   * space yet). Its active row and an Escape belong to the text they were set on.
   */
  const commandMenuId = useId();
  const commandQ = commandQuery(text);
  const [commandPick, setCommandPick] = useState<{ text: string; active: number; dismissed: boolean } | null>(null);
  const commandCatalog = useComposerCommands(
    target.kind === "thread"
      ? { threadId: target.threadId }
      : { projectId: target.projectId, agent: target.draft.agent, accountId: resolveDraftAccount(accounts, target.draft.agent, target.draft.accountId)?.id ?? null },
    commandQ !== null,
  );
  const commandMatches = commandQ === null ? [] : filterCommands(commandCatalog, commandQ);
  const pick = commandPick !== null && commandPick.text === text ? commandPick : { text, active: 0, dismissed: false };
  const commandOpen = commandMatches.length > 0 && !pick.dismissed && mention === null;
  const activeCommand = commandOpen ? pick.active % commandMatches.length : 0;
  /** Tab, Enter or a click: the command and a space, the caret after it for its arguments. */
  const chooseCommand = (c: ComposerCommand): void => {
    const next = completeCommand(c);
    setWalk(null);
    setText(next);
    pendingCaret.current = next.length;
  };
  const onCommandKey = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!commandOpen || e.nativeEvent.isComposing || e.keyCode === IME_KEY_CODE) return false;
    if (e.key === "Enter" && e.shiftKey) return false;
    const n = commandMatches.length;
    switch (e.key) {
      case "ArrowDown":
        setCommandPick({ text, active: (activeCommand + 1) % n, dismissed: false });
        break;
      case "ArrowUp":
        setCommandPick({ text, active: (activeCommand - 1 + n) % n, dismissed: false });
        break;
      case "Enter": {
        const c = commandMatches[activeCommand];
        // AFT-620: when the text already exactly matches a no-argument command (e.g. `/compact`),
        // Enter sends it immediately instead of only appending a space.
        if (c !== undefined && c.argumentHint === "" && text.trim() === `/${c.name}`) return false;
        if (c !== undefined) chooseCommand(c);
        break;
      }
      case "Tab": {
        const c = commandMatches[activeCommand];
        if (c !== undefined) chooseCommand(c);
        break;
      }
      case "Escape":
        setCommandPick({ text, active: activeCommand, dismissed: true });
        break;
      default:
        return false;
    }
    e.preventDefault();
    e.stopPropagation();
    return true;
  };
  /**
   * ↑/↓ through the prompts sent before (`prompt-history`): a walk sets the unsent text aside and
   * ↓ past the newest prompt brings it back. Typing ends the walk; the edited text is then the
   * draft a new walk sets aside.
   */
  const historyWalk = useRef<HistoryWalk | null>(null);
  /** The walk's position for the banner above the input: 1 is the newest prompt. */
  const [historyAt, setHistoryAt] = useState<{ position: number; total: number } | null>(null);
  const setWalk = (walk: HistoryWalk | null): void => {
    historyWalk.current = walk;
    setHistoryAt(walk === null ? null : { position: walk.index + 1, total: walk.entries.length });
  };
  const onHistoryKey = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.nativeEvent.isComposing || e.keyCode === IME_KEY_CODE) return;
    const input = e.currentTarget;
    // Any change since the last step (typed, a dropped file's tag, a Spotlight insert, a queued
    // message taken back) ends the walk: the text as it is now is the draft a new walk keeps.
    if (historyWalk.current !== null && input.value !== shownText(historyWalk.current)) setWalk(null);
    const direction = e.key === "ArrowUp" ? "older" : "newer";
    if (!walksHistory(direction, input.value, input.selectionStart, input.selectionEnd, historyWalk.current)) return;
    const next = stepHistory(direction, input.value, historyWalk.current);
    if (next === null) return;
    e.preventDefault();
    setWalk(next.index === -1 ? null : next);
    const shown = shownText(next);
    setMention(null);
    if (shown === input.value) {
      // Same text: no re-render would apply a pending caret (and a stale one would fire later).
      input.setSelectionRange(shown.length, shown.length);
      caret.current = { start: shown.length, end: shown.length };
      return;
    }
    setText(shown);
    pendingCaret.current = shown.length;
  };
  const inputEl = (): HTMLTextAreaElement | null =>
    composerRef.current?.querySelector<HTMLTextAreaElement>(COMPOSER_INPUT_SELECTOR) ?? null;
  useLayoutEffect(() => {
    const at = pendingCaret.current;
    // A folded input cannot take focus: the caret waits until it is shown again.
    if (at === null || hidden) return;
    pendingCaret.current = null;
    const input = inputEl();
    if (input === null) return;
    input.focus();
    input.setSelectionRange(at, at);
    caret.current = { start: at, end: at };
  }, [text, hidden]);
  // Focus follows a fold: into the input once shown, onto the floating button once folded (the
  // hide button itself is gone, and focus must not fall to the page).
  useLayoutEffect(() => {
    const next = focusAfterFold.current;
    if (next === "input" && !hidden) inputEl()?.focus();
    else if (next === "button" && hidden) {
      showButton.current?.setAttribute(QUIET_FOCUS_ATTR, "");
      showButton.current?.focus();
    } else return;
    focusAfterFold.current = null;
  }, [hidden]);
  // Every "focus the composer" (⌘T on this draft, the Spotlight, a focus request) unfolds it.
  useEffect(() => {
    const el = composerRef.current;
    if (el === null) return;
    const onReveal = (): void => reveal(true);
    el.addEventListener(REVEAL_COMPOSER_EVENT, onReveal);
    return () => el.removeEventListener(REVEAL_COMPOSER_EVENT, onReveal);
  }, []);
  // Registered under the dock panel this composer sits in, for the Spotlight's file hits.
  useEffect(() => {
    const panel = composerRef.current?.closest<HTMLElement>(PANEL_ID_SELECTOR) ?? null;
    // Files dragged anywhere into this chat's panel open the drop overlay.
    setDropZone(panel ?? composerRef.current);
    const panelId = panel?.dataset.panelId;
    if (panelId === undefined) return;
    setPanelId(panelId);
    // Uses only refs and the state setter, so the first render's copy stays right.
    const insert = (snippet: string, spaced: boolean, submit: boolean): void => {
      reveal(false);
      if (snippet !== "") insertAtCaret(snippet, spaced);
      // Sent once the text above has rendered (same batch), by the send button's own path.
      if (submit) setSubmitAsked((n) => n + 1);
    };
    inserters.set(panelId, insert);
    // The first composer to mount after a hand-over takes it if it is the one, else drops it.
    const queued = pendingInsert;
    pendingInsert = null;
    if (queued?.panelId === panelId) for (const pending of queued.texts) insert(pending.text, pending.spaced, pending.submit);
    return () => {
      if (inserters.get(panelId) === insert) inserters.delete(panelId);
    };
  }, []);

  // An untouched draft (nothing typed, nothing attached) is reused by the next "new chat"
  // instead of stacking another on it (`openDraft`). Not cleared on unmount: a draft behind
  // another tab of its group unmounts but is still there; a closed one is no longer in the dock.
  // Not while its first message is on its way: the text and tray are cleared before the send.
  const draftUntouched =
    target.kind === "draft" && !starting && text.trim() === "" && tray.items.length === 0;
  /** Unsent text or attachments wait in the composer: the folded button marks it. */
  const draftKept = text.trim() !== "" || tray.items.length > 0;
  useEffect(() => {
    if (panelId !== null) setDraftEmpty(panelId, draftUntouched);
  }, [panelId, draftUntouched]);

  // Captured before PromptInput's own form-level drop listener, which must never see a file.
  const composerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = composerRef.current;
    if (el === null) return;
    const onNativeDrop = (e: globalThis.DragEvent) => {
      // Only a file drop is the composer's; any other drop (a dock tab) passes through.
      if (!(e.dataTransfer?.types ?? []).includes(FILES_DRAG_TYPE)) return;
      e.preventDefault();
      e.stopPropagation();
      addFilesRef.current([...(e.dataTransfer?.files ?? [])]);
    };
    el.addEventListener("drop", onNativeDrop, true);
    return () => el.removeEventListener("drop", onNativeDrop, true);
  }, []);

  const onPaste = (e: ClipboardEvent) => {
    const files = [...e.clipboardData.items].flatMap((i) => (i.kind === "file" ? [i.getAsFile()] : []));
    const picked = files.filter((f): f is File => f !== null);
    if (picked.length === 0) return;
    e.preventDefault();
    addFiles(picked);
  };

  /** `there`: the cloud window's last button, once a host is up with an agent connected. */
  const submit = async (there?: { readonly hostId: string; readonly signedIn: ReadonlyArray<AgentInfo["id"]> }) => {
    // Sent while still speaking: the dictation ends, its words go in, then this runs again.
    if (dictatingInto(panelId)) {
      stopDictation({ send: true });
      return;
    }
    const body = text.trim();
    // A running turn no longer blocks: the message is queued instead (below).
    if ((body === "" && tray.readyIds.length === 0) || tray.blocking || noProject) return;
    // A text file that will be inlined and looks like it holds a secret: the first send only warns,
    // the next one (with the same files) sends it.
    if (secretKey !== "" && secretAsked !== secretKey) {
      setSecretAsked(secretKey);
      return;
    }
    // The message waits in the composer while the window pays for a host or connects the agent.
    if (there === undefined && target.kind === "draft" && (place.send === "buy" || place.send === "connect" || (place.send === "starting" && place.hostId === null))) {
      openCloud();
      return;
    }
    setSecretAsked(null);
    // Nothing blocks, so every item is ready and `readyIds` is the tray's order: the tags are
    // renumbered to it, which is all a sent (or queued) message needs to show them again.
    const compacted = compactTags(body, tray.items);
    // A command goes bare (it does not run inside a message), so the quote waits for the next one.
    const quoted = target.kind === "thread" && !body.startsWith("/") ? getQuote(target.threadId) : null;
    const sent = quoted === null ? compacted.text : withQuote(quoted, compacted.text);
    if (quoted !== null && target.kind === "thread") setQuote(target.threadId, null);
    const putBack = (): void => {
      if (quoted !== null && target.kind === "thread") setQuote(target.threadId, quoted);
      restore(compacted.text);
    };
    const attachmentIds = tray.readyIds;
    const held = tray.hold().map((item, i) => ({ ...item, tag: compacted.tags[i] ?? item.tag }));
    // Remembered as typed for ↑ (attachments are not): a message of tags alone is not worth recalling.
    if (!onlyTags(body)) recordPrompt(body);
    setWalk(null);
    setText("");
    setMention(null);
    // On a failed send the held items return to the tray, the refused one marked.
    const failed = (threadId: string | null) =>
      tray.restore(held, threadId === null ? null : takeSendRejection(threadId));
    if (target.kind === "draft") {
      // A non-null id does not mean the message was sent: a failed first send
      // still creates the thread, and the store reports it through `error`.
      startingRef.current = true;
      setStarting(true);
      const hostId = there?.hostId ?? place.hostId;
      // Another agent was connected there than the one picked here: that one answers.
      const other = there === undefined || there.signedIn.includes(target.draft.agent) ? undefined : agents.find((a) => there.signedIn.includes(a.id));
      const draft: DraftValues = other === undefined ? target.draft : { agent: other.id, model: other.models[0]?.id ?? "default", mode: target.draft.mode, accountId: null };
      if (there !== undefined) setNewThreadPlace(there.hostId);
      const result = await startThread({
        projectId: target.projectId,
        agent: draft.agent,
        model: draft.model,
        // AFT-642: only an effort the model takes; else the model's default.
        ...draftEffort(agents, draft),
        permissionMode: draft.mode,
        // Sent explicitly, resolved now: a default that changed or was removed since the draft opened.
        accountId: resolveDraftAccount(accounts, draft.agent, draft.accountId)?.id,
        text: sent,
        attachmentIds,
        // Kept only if the send fails, so the refilled tray labels and names each file as sent.
        attachmentMeta: held.map((item) => ({ kind: item.kind, name: item.name })),
        // On another machine it works on a branch of its own there.
        ...(hostId !== null ? { host: { id: hostId, name: place.machine?.name ?? CLOUD_HOST } } : target.worktree && target.projectId !== null ? { worktree: true } : {}),
        onCreated: target.onThreadStarted,
      }).finally(() => {
        startingRef.current = false;
        setStarting(false);
      });
      // If the thread exists, the text and attachments are restored by the thread's composer instead.
      if (result.status === "failed") {
        putBack();
        failed(null);
      } else {
        tray.release(held);
        target.onThreadCreated(result.threadId, result.projectId);
      }
    } else if (target.there !== undefined) {
      if (await sendThere(target.threadId, sent)) tray.release(held);
      else {
        putBack();
        failed(target.threadId);
      }
    } else if (running) {
      // Queued, not sent: nothing leaves yet, so the view stays where the reader is. The scroll
      // comes when the server actually sends it (see `announceQueuedSends`).
      if (await queueMessage(target.threadId, sent, attachmentIds)) {
        // The server holds it now: the tray's ids are no longer this composer's.
        tray.release(held);
      } else {
        putBack();
        failed(target.threadId);
      }
    } else {
      // AFT-651: the agent picked on the chip takes over as this message goes (with the handoff).
      if (pending !== null) {
        if (!(await applySwitch(pending))) {
          putBack();
          failed(target.threadId);
          return;
        }
      }
      // Back to the bottom as the message leaves, so it and the reply are in view.
      announceMessageSent(target.threadId);
      if (await send(target.threadId, sent, attachmentIds)) {
        tray.release(held);
      } else {
        putBack();
        failed(target.threadId);
      }
    }
  };

  /** Voice commands' view of this composer ("send", "stop", "clear"), read fresh when one runs. */
  const voice = useRef<PanelVoiceActions | null>(null);
  voice.current = {
    threadId: target.kind === "thread" ? target.threadId : null,
    running,
    // The send button's own rule.
    canSend: !((text.trim() === "" && tray.readyIds.length === 0) || tray.blocking || noProject || starting),
    hasText: text !== "",
    text,
    send: () => void submit(),
    stop: () => {
      if (target.kind === "thread") void (target.there === undefined ? interrupt(target.threadId) : stopThere(target.threadId));
    },
    clear: () => {
      const before = text;
      setText("");
      setMention(null);
      // Undo puts it back unless something was typed since.
      return () => setText((t) => (t === "" ? before : t));
    },
  };
  useEffect(() => {
    if (panelId === null) return;
    return registerPanelVoice(panelId, () => voice.current);
  }, [panelId]);
  // A dictation asked to send: this render holds its text, so `submit` sends exactly that (or
  // queues it while a turn runs), as Enter would.
  const submitNow = useRef(submit);
  submitNow.current = submit;
  /** Aftermath Cloud's window over this composer: to buy a host, or to connect an agent on one. */
  const openCloud = (): void => {
    if (target.kind !== "draft") return;
    const ask: CloudAsk = {
      project: draftProject?.name ?? null,
      text: text.trim(),
      start: (hostId, signedIn) => void submitNow.current({ hostId, signedIn }),
    };
    const agentId = target.draft.agent;
    if (place.send === "connect" && place.hostId !== null) connectAgentsOn(place.hostId, isSignInAgent(agentId) ? { ...ask, agent: agentId } : ask);
    else openCloudWindow({ ask });
  };
  useEffect(() => {
    if (submitAsked > 0) void submitNow.current();
  }, [submitAsked]);
  // A dictation (or its error) aimed at this composer unfolds it, once as it starts: the live
  // strip and the error sit inside the folded part. The hide button is off while it listens.
  const dictatingHere = useSyncExternalStore(subscribeDictation, () => dictatingInto(panelId));
  useEffect(() => {
    if (panelId === null) return;
    let shown = false;
    const check = (): void => {
      const v = getDictationView();
      const failed = v.error !== null && v.error.purpose === "dictate" && v.error.panelId === panelId;
      const now = dictatingInto(panelId) || failed;
      if (now && !shown) reveal(false);
      shown = now;
    };
    check();
    return subscribeDictation(check);
  }, [panelId]);

  /**
   * Edit on a queued message: it leaves the queue and comes back here, its text after anything
   * already typed and its attachments (still pending on the server) back in the tray.
   */
  const editQueued = async (message: QueuedMessage) => {
    if (target.kind !== "thread") return;
    handledQueued.current.add(message.id);
    const taken = await takeQueued(target.threadId, message.id);
    if (taken === null) {
      // Not taken (sent meanwhile): its leaving the queue was a send after all.
      handledQueued.current.delete(message.id);
      return;
    }
    // Its attachments join the draft's with new numbers; its text's tags follow them.
    const back = renameTags(taken.text, tray.adopt(taken.attachments));
    // The queue shows while folded: an edited message must come back into a visible input.
    reveal(false);
    setText((t) => {
      const joined = t.trim() === "" ? back : `${t}\n${back}`;
      pendingCaret.current = joined.length;
      return joined;
    });
  };

  const targetRef = useRef(target);
  targetRef.current = target;
  const accountsRef = useRef(accounts);
  accountsRef.current = accounts;
  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  const toggleMode = useCallback(() => {
    const cur = targetRef.current;
    if (cur.kind === "draft") cur.onDraft({ ...cur.draft, mode: nextMode(cur.draft.mode) });
    else void setMode(cur.threadId, nextMode(cur.mode));
  }, []);
  const onDraftAccountChange = useCallback((accountId: string) => {
    const cur = targetRef.current;
    if (cur.kind !== "draft") return;
    const picked = accountsRef.current?.find((a) => a.id === accountId);
    if (picked !== undefined && picked.kind !== cur.draft.agent) {
      const nextModel = agentsRef.current.find((a) => a.id === picked.kind)?.models[0]?.id ?? "default";
      cur.onDraft({ ...cur.draft, agent: picked.kind, model: nextModel, effort: lastEffortFor(picked.kind, nextModel), accountId: picked.id });
    } else {
      cur.onDraft({ ...cur.draft, accountId });
    }
    selectAccount(accountId);
    // The next new chat starts on this account's agent too (the sidebar's menu shows it).
    if (picked !== undefined) setNewChatAgent(picked.kind);
  }, []);
  const onThreadAccountChange = useCallback((accountId: string) => {
    const cur = targetRef.current;
    if (cur.kind !== "thread") return;
    // AFT-651: another provider's account means another agent: held for the next message.
    const picked = accountsRef.current?.find((a) => a.id === accountId);
    if (picked !== undefined && picked.kind !== cur.agent) {
      const nextModel = agentsRef.current.find((a) => a.id === picked.kind)?.models[0]?.id ?? "default";
      setPendingSwitch({ threadId: cur.threadId, agent: picked.kind, model: nextModel, accountId: picked.id });
      return;
    }
    setPendingSwitch(null);
    setSwitchingAccount(true);
    void setThreadAccount(cur.threadId, accountId)
      .then((moved) => {
        if (moved) selectAccount(accountId);
      })
      .finally(() => setSwitchingAccount(false));
  }, []);
  const onDraftModelChange = useCallback((nextAgent: AgentInfo["id"], nextModel: string) => {
    const cur = targetRef.current;
    if (cur.kind !== "draft") return;
    cur.onDraft({
      ...cur.draft,
      agent: nextAgent,
      model: nextModel,
      // AFT-642: the effort picked last on that model; else its default.
      effort: lastEffortFor(nextAgent, nextModel),
      // Another agent's accounts are of another kind: its default follows.
      accountId: nextAgent === cur.draft.agent ? cur.draft.accountId : null,
    });
    setNewChatAgent(nextAgent);
  }, []);
  /**
   * AFT-651: a thread's model pick. The same agent's model applies now (from the next turn, same
   * session); another agent's waits for the next message, when the handoff goes with it. Picked while
   * a turn runs, either waits for that turn to end.
   */
  const onThreadModelChange = useCallback((nextAgent: AgentInfo["id"], nextModel: string) => {
    const cur = targetRef.current;
    if (cur.kind !== "thread") return;
    if (cur.running) {
      setPendingSwitch(null);
      void setThreadAgent(cur.threadId, { agent: nextAgent, model: nextModel, effort: lastEffortFor(nextAgent, nextModel), whenDone: true });
      return;
    }
    if (nextAgent === cur.agent) {
      setPendingSwitch(null);
      if (nextModel !== cur.model) void setThreadAgent(cur.threadId, { agent: nextAgent, model: nextModel, effort: lastEffortFor(nextAgent, nextModel) });
      return;
    }
    setPendingSwitch({ threadId: cur.threadId, agent: nextAgent, model: nextModel });
  }, []);
  /** AFT-642: a draft keeps the effort (and remembers it for the model); a thread's next turn takes it. */
  const onEffortChange = useCallback((effort: string) => {
    const cur = targetRef.current;
    if (cur.kind === "draft") {
      cur.onDraft({ ...cur.draft, effort });
      rememberEffort(cur.draft.agent, cur.draft.model, effort);
    } else {
      void setThreadEffort(cur.threadId, effort);
      rememberEffort(cur.agent, cur.model, effort);
    }
  }, []);
  const onDraftWorktreeToggle = useCallback(() => {
    const cur = targetRef.current;
    if (cur.kind !== "draft") return;
    if (cur.onWorktree !== undefined) {
      cur.onWorktree(!cur.worktree);
      return;
    }
    const id = composerRef.current?.closest<HTMLElement>(PANEL_ID_SELECTOR)?.dataset.panelId;
    if (id !== undefined) setDraftWorktree(id, !cur.worktree);
  }, []);

  const openCloudRef = useRef(openCloud);
  openCloudRef.current = openCloud;
  const there = target.kind === "thread" ? target.there : undefined;
  // One element while nothing about it changed: the controls beside it are memoised.
  const machine = useMemo(
    () =>
      placeable ? (
        <DraftMachinePicker
          place={place}
          disabled={starting}
          onCloud={() => {
            pickCloud();
            openCloudRef.current();
          }}
        />
      ) : there === undefined ? null : (
        <span data-testid="thread-runs-there" title={there.name} className={cn(CHIP_CLASS, "inline-flex min-w-0 items-center gap-1.5 text-text-muted")}>
          <Icon name={there.cloud ? "cloud" : "server"} size="sm" aria-hidden="true" />
          <span className="min-w-0 truncate @max-md/panel:hidden">{there.name}</span>
        </span>
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `there` by its parts
    [placeable, place, starting, there?.name, there?.cloud],
  );

  // What is being dictated here, where it will land: at the caret, spaced as `insertAtCaret` does.
  const words = useLiveWords(panelId);
  let live: { before: string; settled: string; unsure: string; after: string } | null = null;
  if (words !== null) {
    const at = caret.current ?? { start: text.length, end: text.length };
    const before = text.slice(0, at.start);
    const said = words.settled + words.unsure;
    live = { ...words, before: said !== "" && needsSpaceBefore(before, said) ? `${before} ` : before, after: text.slice(at.end) };
  }
  const shown = live === null ? text : live.before + live.settled + live.unsure + live.after;

  // The tray around the composer: a dictation first, then why one failed, then background work.
  const dictation = useDictationTray(panelId, COUNTDOWN_MS);
  const jobs = threadMeta?.backgroundJobs ?? [];
  const [jobsOpen, setJobsOpen] = useState(false);
  let trayTone: TrayTone | null = null;
  let trayHeader: ReactNode = null;
  if (dictation?.kind === "listening") {
    trayTone = dictation.left === null ? "dictation" : "sending";
    trayHeader = (
      <>
        <DictationHeader aside={jobs.length === 0 ? null : <JobsCount count={jobs.length} open={jobsOpen} onOpen={setJobsOpen} />} />
        {jobsOpen && jobs.length > 0 && target.kind === "thread" ? <JobRows threadId={target.threadId} jobs={jobs} /> : null}
      </>
    );
  } else if (dictation?.kind === "error") {
    trayTone = "blocked";
    trayHeader = <DictationErrorHeader message={dictation.message} />;
  } else if (jobs.length > 0 && target.kind === "thread") {
    trayTone = "jobs";
    trayHeader = <JobsHeader threadId={target.threadId} jobs={jobs} open={jobsOpen} onOpen={setJobsOpen} />;
  }

  return (
    <div
      className={cn(
        "relative w-full max-w-190 px-6 @max-[480px]/panel:px-3",
        // Folded, only the queue and pending approvals (if any) stay in the column.
        hidden ? "pb-3" : "pb-6 @max-[480px]/panel:pb-3",
        className,
      )}
    >
      {hidden ? (
        // Floats over the conversation's bottom right, just above what stays of the column; with
        // an anchor (the composer mid-screen), at the panel's bottom right, where a thread has it.
        <FoldButtonSpot anchor={fold?.anchor}>
          <Tooltip
            open={showTipOpen}
            onOpenChange={(open) => {
              // Focus the app moved here itself (a fold, the side panel closing) shows no tooltip.
              if (open && showButton.current?.hasAttribute(QUIET_FOCUS_ATTR) === true) return;
              setShowTipOpen(open);
            }}
          >
            <TooltipTrigger asChild>
              <button
                ref={showButton}
                type="button"
                data-testid="composer-show"
                aria-label={draftKept ? SHOW_KEPT_HINT : SHOW_LABEL}
                className="am-composer-fab relative flex size-11 items-center justify-center rounded-full border border-border bg-surface text-text shadow-lg transition-colors hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text-muted"
                // The pointer arriving, or focus leaving, ends the quiet focus (runs before Radix's own).
                onPointerMove={(e) => e.currentTarget.removeAttribute(QUIET_FOCUS_ATTR)}
                onBlur={(e) => e.currentTarget.removeAttribute(QUIET_FOCUS_ATTR)}
                onClick={() => reveal(true)}
              >
                <Icon name="chat" className="size-[18px]" aria-hidden="true" />
                {draftKept ? (
                  <span
                    data-testid="composer-show-kept"
                    aria-hidden="true"
                    className="absolute top-2 right-2 size-2 rounded-full bg-link ring-2 ring-surface"
                  />
                ) : null}
              </button>
            </TooltipTrigger>
            <TooltipContent side="left">{draftKept ? SHOW_KEPT_HINT : SHOW_LABEL}</TooltipContent>
          </Tooltip>
        </FoldButtonSpot>
      ) : null}
      {target.kind === "thread" ? (
        <QueuedMessages
          threadId={target.threadId}
          queue={queue}
          paused={threadMeta?.queuePaused}
          resumesAt={threadMeta?.queueResumesAt}
          canCutIn={running && threadMeta !== undefined && threadMeta.card === undefined}
          onEdit={(message) => void editQueued(message)}
          onRemove={(message) => {
            handledQueued.current.add(message.id);
            void removeQueued(target.threadId, message.id).then((removed) => {
              // Not removed (refused, or sent meanwhile): its leaving the queue may still be a send.
              if (!removed) handledQueued.current.delete(message.id);
            });
          }}
        />
      ) : null}
      {pending !== null && target.kind === "thread" ? (
        <AgentSwitchStrip
          agents={agents}
          from={target}
          to={pending}
          whenDone={running && switchesTo !== undefined}
          // With messages queued, the first of them goes to the new agent.
          onStop={() => void (queue.length > 0 ? sendQueuedNow(target.threadId, true) : interrupt(target.threadId))}
          onKeep={() => {
            setPendingSwitch(null);
            if (switchesTo !== undefined) void setThreadAgent(target.threadId, { agent: target.agent, model: target.model, whenDone: true });
          }}
        />
      ) : null}
      {/* Cloud 4c: guests' proposals wait here for Send / Dismiss. */}
      {target.kind === "thread" ? <HeldGuestMessages threadId={target.threadId} /> : null}
      {/* Last before the input: the pending approvals' tray docks on the composer's top edge. */}
      {above}
      <VoiceNotice panelId={panelId} />
      {voiceHere && target.kind === "thread" && panelId !== null ? <VoiceOverlay panelId={panelId} threadId={target.threadId} /> : null}
      <div
        ref={composerRef}
        data-testid="composer"
        data-composer-hidden={hidden ? "true" : undefined}
        className={cn("relative", (hidden || voiceHere) && "hidden")}
        onDragOver={(e) => e.preventDefault()}
      >
        <ChatDropOverlay zone={dropZone} onFiles={addFiles} disabled={starting} />
        {commandOpen ? (
          <CommandMenu
            id={commandMenuId}
            items={commandMatches}
            active={activeCommand}
            onHover={(i) => setCommandPick({ text, active: i, dismissed: false })}
            onChoose={chooseCommand}
          />
        ) : null}
        {mention === null || mention.query === "" ? null : (
          <MentionSearch
            query={mention.query}
            projectId={isGeneralProjectId(notesProjectId) ? null : notesProjectId}
            threadId={target.kind === "thread" ? target.threadId : null}
            worktree={threadMeta?.worktree !== undefined}
            onHits={setMentionHits}
          />
        )}
        {mentionOpen ? (
          <MentionMenu
            id={mentionMenuId}
            items={mentionMatches}
            active={activeMention}
            onHover={(i) => mention !== null && setMention({ ...mention, active: i })}
            onChoose={chooseMention}
          />
        ) : null}
        <AttachmentTray
          tray={tray}
          asking={secretItems}
          onRemove={removeAttachment}
          onAllow={(item) => setSecretsAllowed((s) => new Set(s).add(item.localId))}
          notice={secretNotice}
        />
        <ComposerTray tone={trayTone} left={dictation?.kind === "listening" ? (dictation.left ?? 1) : 1} header={trayHeader}>
        <PromptInput
          maxFiles={0}
          onSubmit={() => void submit()}
          // UI v3 (ComposerSlack): the panel's own background, 14 px round, the text at 16 % as its edge.
          className="am-composer-frame isolate rounded-xl border border-control-ring bg-bg [&_[data-slot=input-group]]:rounded-xl [&_[data-slot=input-group]]:border-0 [&_[data-slot=input-group]]:bg-transparent"
        >
          {quote === null || target.kind !== "thread" ? null : <QuoteRow threadId={target.threadId} quote={quote} />}
          <PromptInputBody>
            <TagHighlight text={shown} tags={trayTags} getInput={inputEl} />
            {live === null ? null : <LiveWords {...live} getInput={inputEl} />}
          {/* Only while the input still shows what the walk put there: text set some other way
              (dictation, an attachment removed, a queued message taken back) has left the walk. */}
          {historyAt !== null && historyWalk.current !== null && text === shownText(historyWalk.current) ? (
            <HistoryBanner position={historyAt.position} total={historyAt.total} />
          ) : null}
            <PromptInputTextarea
              data-testid="composer-input"
              // No `title` for the blocked hint: a title as the field's only name is axe's
              // label-title-only (UI audit). The send button's tooltip and Home's line say why.
              disabled={blockedHint !== undefined}
              // Above the tag highlight; a stable gutter so the mirror wraps at the same width. With
              // the hide button in its top right, text keeps clear of it (the mirror copies padding).
              // UI v3 (ComposerSlack), roomier: 16 16 8, 44 on the right beside the hide button; three lines (84) tall.
              className={cn("relative z-[1] min-h-21 pt-4 pr-4 pb-2 pl-4 [scrollbar-gutter:stable]", fold !== undefined && "pr-11", live !== null && "text-transparent caret-transparent")}
              style={{ anchorName: inputAnchor } as CSSProperties}
              placeholder={ghost === null ? `Message ${answers?.label ?? "Claude"}` : ""}
              // AFT-530: the ghost text is a description, never the field's value or name.
              aria-description={ghost === null ? undefined : `${SUGGESTION_DESCRIPTION}: ${ghost.text}. ${SUGGESTION_KEYS_HINT}`}
              value={shown}
              // Being dictated into: the words come from the voice, and show in the layer above.
              readOnly={live !== null}
              // While the `@` menu is open the input points at it and at its active row. No
              // `role="combobox"`/`aria-expanded`: a textarea may carry no other role (ARIA in HTML;
              // axe's aria-allowed-role, which the phase-10 audit holds at zero findings), and
              // `aria-expanded` is not a textbox attribute. These three are.
              aria-autocomplete={mentionOpen || commandOpen ? "list" : undefined}
              aria-controls={mentionOpen ? mentionMenuId : commandOpen ? commandMenuId : undefined}
              aria-activedescendant={
                mentionOpen
                  ? mentionOptionId(mentionMenuId, activeMention)
                  : commandOpen
                    ? commandOptionId(commandMenuId, activeCommand)
                    : undefined
              }
              onChange={(e) => {
                const input = e.currentTarget;
                trackMention(input.value, input.selectionStart, input.value.length === text.length + 1);
                caret.current = { start: input.selectionStart, end: input.selectionEnd };
                setWalk(null);
                setText(input.value);
              }}
              onSelect={(e) => {
                // The words land where the caret was when the dictation began.
                if (live !== null) return;
                const input = e.currentTarget;
                caret.current = { start: input.selectionStart, end: input.selectionEnd };
                // The caret left the `@…` being typed (a click, an arrow key): the menu goes.
                if (mention !== null && (input.selectionStart !== input.selectionEnd || input.selectionStart <= mention.at)) {
                  setMention(null);
                }
              }}
              onBlur={() => setMention(null)}
              // The dictation key, with no chat panel active, dictates into the composer last focused.
              onFocus={() => noteComposerFocus(panelId)}
              onPaste={onPaste}
              // The @ menu takes its keys first, then ↑/↓ may walk the prompt history; Enter while a
              // turn runs queues (submit), never blocks.
              onKeyDown={(e) => {
                if (live !== null) return;
                if (ghost !== null && !e.nativeEvent.isComposing) {
                  const action = suggestionKey(e);
                  if (action === "accept") {
                    e.preventDefault();
                    setWalk(null);
                    setText(ghost.text);
                    return;
                  }
                  if (action === "dismiss") {
                    e.preventDefault();
                    e.stopPropagation();
                    setDismissedSuggestion(ghost.id);
                    return;
                  }
                }
                if (!onMentionKey(e) && !onCommandKey(e)) onHistoryKey(e);
              }}
            />
            {ghost !== null ? (
              // AFT-530: the suggestion as ghost text over the empty input, where its placeholder sits.
              <div
                aria-hidden="true"
                data-testid="composer-suggestion"
                className="pointer-events-none absolute z-[2] flex min-w-0 items-center gap-2 pt-4 pl-4 text-sm text-text-muted"
                style={
                  {
                    positionAnchor: inputAnchor,
                    top: "anchor(top)",
                    left: "anchor(left)",
                    right: `calc(anchor(right) + ${fold !== undefined ? 44 : 16}px)`,
                  } as CSSProperties
                }
              >
                <span className="truncate opacity-80">{ghost.text}</span>
                <kbd className="shrink-0 rounded border border-border px-1 font-sans text-ui-xs text-text-muted">Tab</kbd>
              </div>
            ) : null}
            {fold !== undefined ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    data-testid="composer-hide"
                    aria-label={HIDE_LABEL}
                    // Folded mid-dictation, the microphone would listen with nothing on screen.
                    disabled={dictatingHere}
                    // Pinned to the input's own top right (CSS anchor), not the frame's: the
                    // attachment tray and the history banner above it never sit under it.
                    className="absolute z-[2] text-text-muted hover:text-text"
                    style={
                      {
                        positionAnchor: inputAnchor,
                        top: "calc(anchor(top) + 6px)",
                        right: "calc(anchor(right) + 6px)",
                      } as CSSProperties
                    }
                    onClick={() => {
                      focusAfterFold.current = "button";
                      fold.set(true);
                    }}
                  >
                    <Icon name="bottomPanelClose" aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">{HIDE_LABEL}</TooltipContent>
              </Tooltip>
            ) : null}
          </PromptInputBody>
          {/*
            * One row inside the box: attach, what the message works on (the project and Worktree on a
            * draft, the mode, the machine), then at the end who answers (the account, the model with
            * its effort), the microphone and send. The controls wrap on a narrow
            * panel rather than clip, and the row wraps under them when even one chip cannot fit.
            */}
          <PromptInputFooter className="flex-wrap justify-start gap-1 px-3 pt-1 pb-3">
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              data-testid="attach-input"
              onChange={(e) => {
                addFiles([...(e.currentTarget.files ?? [])]);
                // The same file picked again must fire change again.
                e.currentTarget.value = "";
              }}
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="attach-button"
              aria-label="Attach files"
              disabled={starting || blockedHint !== undefined || (target.kind === "thread" && target.there !== undefined)}
              className="size-7.5 shrink-0 rounded-full bg-s3-fill text-text-muted hover:bg-s3-fill-2 hover:text-text"
              onClick={() => fileInput.current?.click()}
            >
              <Icon name="add" size="sm" />
            </Button>
            {/* At least 160 px: narrower, the row breaks and the controls take a line of their own. */}
            <div data-testid="composer-controls" className="flex min-w-40 flex-1 flex-wrap items-center gap-1">
              {target.kind === "draft" ? (
                <ProjectChip
                  projectId={target.projectId}
                  disabled={starting}
                  onChange={(projectId) => {
                    if (target.onProject !== undefined) target.onProject(projectId);
                    else if (panelId !== null) setDraftProject(panelId, projectId);
                  }}
                />
              ) : null}
              <ComposerModeControls
                mode={values.mode}
                scripted={agent?.scripted === true}
                isDraft={target.kind === "draft"}
                draftProjectId={target.kind === "draft" && place.send === "here" ? target.projectId : null}
                machine={machine}
                fixed={there !== undefined}
                draftWorktree={target.kind === "draft" && target.worktree}
                draftHasSideTerminal={draftHasSideTerminal}
                starting={starting}
                threadId={target.kind === "thread" ? target.threadId : null}
                running={running}
                movable={target.kind === "thread" && target.movable === true}
                onToggleMode={toggleMode}
                onDraftWorktreeToggle={onDraftWorktreeToggle}
              />
              <span aria-hidden="true" className="flex-1" />
              {target.kind === "draft" ? (
                <AccountPicker
                  accounts={accounts}
                  agents={agents}
                  agent={target.draft.agent}
                  current={resolveDraftAccount(accounts, target.draft.agent, target.draft.accountId)}
                  allowSwitchAgent
                  onChange={onDraftAccountChange}
                />
              ) : target.accountId !== undefined && accounts !== null ? (
                // A thread's account: switching moves the chat to it from the next turn. In a card's
                // chat it moves the card too, with all its chats (the card's runs use its account).
                <AccountPicker
                  accounts={accounts}
                  agents={agents}
                  agent={target.agent}
                  current={accounts.find((a) => a.id === (pending?.accountId ?? target.accountId))}
                  removed={pending?.accountId === undefined && !accounts.some((a) => a.id === target.accountId)}
                  allowSwitchAgent
                  disabled={target.running || switchingAccount || target.there !== undefined}
                  disabledHint={ACCOUNT_BUSY_HINT}
                  onChange={onThreadAccountChange}
                />
              ) : null}
              <AgentModelPill
                agents={agents}
                agent={pending?.agent ?? values.agent}
                model={pending?.model ?? values.model}
                effort={pending === null ? values.effort : lastEffortFor(pending.agent, pending.model)}
                handsOverFrom={target.kind === "draft" ? undefined : target.agent}
                // AFT-651: a thread's pick applies from its next turn.
                onChange={target.kind === "draft" ? onDraftModelChange : switchingAccount || target.there !== undefined ? undefined : onThreadModelChange}
                onEffortChange={onEffortChange}
              />
            </div>
            {target.kind === "thread" ? <ThreadRoom threadId={target.threadId} running={running} /> : null}
            <DictationButton panelId={panelId} disabled={starting} />
            <span aria-hidden="true" className="mx-0.5 h-4.5 w-px shrink-0 bg-sidebar-line" />
            {running ? (
              // While a turn runs, sending queues (Enter too) and Stop still ends the turn.
              <>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <PromptInputSubmit
                      data-testid="composer-send"
                      data-queue="true"
                      aria-label={QUEUE_LABEL}
                      disabled={(shown.trim() === "" && tray.readyIds.length === 0) || tray.blocking}
                      className="shrink-0 rounded-md"
                      variant="ghost"
                    >
                      <Icon name="queueAdd" />
                    </PromptInputSubmit>
                  </TooltipTrigger>
                  <TooltipContent side="top">{QUEUE_HINT}</TooltipContent>
                </Tooltip>
                <Button
                  type="button"
                  size="icon"
                  data-testid="composer-stop"
                  aria-label="Stop"
                  className={SEND_CLASS}
                  onClick={() => target.kind === "thread" && void (target.there === undefined ? interrupt(target.threadId) : stopThere(target.threadId))}
                >
                  <span className="size-3 rounded-[2px] bg-current" />
                </Button>
              </>
            ) : blockedHint !== undefined ? (
              // A disabled button takes no hover: its wrapper carries the tooltip saying why.
              <Tooltip>
                <TooltipTrigger asChild>
                  <span data-testid="composer-send-blocked" className="inline-flex shrink-0" tabIndex={0} aria-label={blockedHint}>
                    <PromptInputSubmit
                      data-testid="composer-send"
                      disabled
                      className={SEND_CLASS}
                    />
                  </span>
                </TooltipTrigger>
                <TooltipContent side="top">{blockedHint}</TooltipContent>
              </Tooltip>
            ) : (
              <>
                {/* UI v3 (ComposerSlack `voiceBtn`): an idle chat with nothing typed offers voice mode. */}
                {target.kind === "thread" && panelId !== null && shown.trim() === "" && tray.readyIds.length === 0 && target.there === undefined && voiceModeAvailable() ? (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        size="icon"
                        data-testid="composer-voice-mode"
                        aria-label={VOICE_MODE_LABEL}
                        className={SEND_CLASS}
                        onClick={() => startVoiceMode(panelId, target.threadId)}
                      >
                        <Icon name="waveform" size="sm" aria-hidden="true" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="top">{VOICE_MODE_LABEL}</TooltipContent>
                  </Tooltip>
                ) : null}
                <PromptInputSubmit
                  data-testid="composer-send"
                  disabled={(shown.trim() === "" && tray.readyIds.length === 0) || tray.blocking || noProject}
                  // UI v3 (ComposerSlack `.s3-send`): the text colour's flat fill, quiet while empty.
                  className={SEND_CLASS}
                />
              </>
            )}
          </PromptInputFooter>
        </PromptInput>
        </ComposerTray>
        {placeable ? <DraftPlaceNote place={place} agent={values.agent} agentLabel={agent?.label ?? "Claude"} onConnect={openCloud} /> : null}
      </div>
    </div>
  );
}
