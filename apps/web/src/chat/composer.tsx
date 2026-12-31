import { useDraftRepos } from "@/repos/draft-repos";
import { suggestionKey } from "./suggestion";
import "./composer.css";
import {
  commandQuery,
  completeCommand,
  filterCommands,
  type Account,
  type AgentInfo,
  type ComposerCommand,
  type PermissionMode,
  type QueuedMessage,
  effortFor,
  lineCommentsOf,
  lineCommentsText,
  pagePicksOf,
  pagePicksText,
  MAX_ATTACHMENTS_PER_MESSAGE,
} from "@aftermath/contracts";
import { CommandMenu, commandOptionId, commandTone } from "./command-menu";
import { useComposerCommands } from "@/data/composer-commands";
import {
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
import { agentLogoId } from "@/components/agent-logo";
import { BrandLogo } from "@/components/brand-logo";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { selectAccount, useAccounts } from "@/data/accounts";
import {
  QUIET_FOCUS_ATTR,
  REVEAL_COMPOSER_EVENT,
  draftKey,
  setDraftEmpty,
  setDraftProject,
  setDraftWorktree,
} from "@/dock/dock-store";
import { AgentSwitchStrip } from "./agent-switch-strip";
import { AgentModelPill, ProjectChip } from "./composer-controls";
import { ACCOUNT_BUSY_HINT, AccountPicker, ComposerModeControls } from "./composer-under";
import { type Box, boxOf, growFrom, leave, shrinkInto } from "./composer-fold";
import { DraftMachinePicker, CLOUD_HOST, DraftPlaceNote, isSignInAgent } from "./draft-machine";
import { pickCloud, setNewThreadPlace, useDraftPlace } from "./draft-place";
import { type CloudAsk, connectAgentsOn, openCloudWindow } from "@/machines/cloud-setup";
import { isRemoteWindow } from "@/remote/remote-config";
import { useHasSideTerminal } from "@/side/side-tabs-store";
import { noteTextNow } from "@/side/notes/note-drafts";
import { getBoardCard } from "@/data/board";
import { noteFileName, noteTitleOf, useNotesWhen } from "@/data/notes";
import { cn } from "@/lib/utils";
import {
  interrupt,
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
import { getQuote, setQuote, splitQuote, useQuote, withQuote } from "./quote";
import { QuoteRow } from "./quote-menu";
import { ThereAccountPicker } from "./there-account";
import { ThereChip } from "./there-chip";
import type { There } from "./thread-move";
import { ThreadRoom } from "./thread-room";
import { TURN_SCROLL_CLASS } from "./turn-list";
import { AttachmentTray } from "./attachment-tray";
import { liftSentText } from "./sent-text-motion";
import { swapIn } from "@/motion/small-motion";
import { pushNoticeToast } from "@/board/toast-store";
import { secretWarning, TRAY_FULL_ERROR, useAttachmentTray, type RestoredAttachments, type TrayItem } from "./attachments";
import { ChatDropOverlay } from "./drop-overlay";
import { QueuedMessages } from "./queued-messages";
import { CommentsAbove, CommentsChip } from "@/comments/composer-comments";
import { addDrafts, clearDrafts, draftsNotSent, draftsOf, saveWriting, useDrafts } from "@/comments/drafts";
import { PickChips, PicksChanged } from "@/picks/picks-view";
import { pickedForMessage, picksBack, pictureRefused, picksSent, putPicksBack, takePicks, usePicks } from "@/picks/picks";
import { JobRows, JobsCount, JobsHeader } from "./background-jobs";
import { COMPOSER_COLUMN, ComposerTray, type TrayTone } from "./composer-tray";
import { HeldGuestMessages } from "./guest-links";
import { readPromptHistory, recordPrompt, shownText, stepHistory, walksHistory, type HistoryWalk } from "./prompt-history";
import { MentionMenu, type MentionItem, mentionOptionId, MentionSearch, NO_HITS } from "./mention-menu";
import { dropBroken, MentionBook, mentionOfHit, outsideTokens, tokenRanges } from "./mentions";
import { TagHighlight } from "./tag-highlight";
import { COUNTDOWN_MS } from "@/voice/auto-send";
import { getDictationView, setDictationSink, stopDictation, subscribeDictation } from "@/voice/dictation";
import { noteComposerFocus } from "@/voice/dictation-hotkey";
import { needsSpaceBefore } from "@/voice/transcript";
import { DictationButton, DictationErrorHeader, DictationHeader, LiveWords, useDictationTray, useLiveWords } from "@/voice/dictation-ui";
import { type PanelVoiceActions, registerPanelVoice } from "@/voice/voice-targets";
import { startVoiceMode, useVoiceMode, voiceModeAvailable } from "@/voice/voice-mode";
import { VoiceNotice, VoiceOverlay } from "@/voice/voice-overlay";
import { addLeaving, markLeaving, removeLeaving, useLeaving } from "./leaving";
import { sendLeaving } from "./leaving-send";
import { earlyWaker, sleeperOf } from "./wake-early";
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
      there?: Omit<There, "working"> | undefined;
    };


/** AFT-651: another agent picked on a thread, switched to as its next message goes. One picked while a turn runs waits on the server instead (`Thread.switchesTo`). */
interface PendingSwitch {
  readonly threadId: string;
  readonly agent: AgentInfo["id"];
  readonly model: string;
  /** Picked by its account (the account picker); absent: that agent's selected account. */
  readonly accountId?: string;
}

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
/** The `DataTransfer` type of a drag that carries files (a dock tab's drag does not). */
const FILES_DRAG_TYPE = "Files";

/** UI v3 (ComposerSlack `.s3-send`): send and stop, 32 by 30, the text colour's flat fill. */
const SEND_CLASS =
  "h-7.5 w-8 shrink-0 rounded-md bg-text text-bg hover:bg-text/90 disabled:bg-s3-fill-2 disabled:text-text-muted disabled:opacity-100";

/** The glyphs at the end of the composer that change with the turn. */
const SEND_GLYPHS = ':is([data-testid="composer-send"], [data-testid="composer-stop"], [data-testid="composer-voice-mode"]) > *';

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

/** Another field that takes handed-over text for its panel (a new bot's job); returns its removal. */
export const registerInserter = (panelId: string, insert: (text: string, spaced: boolean, submit: boolean) => void): (() => void) => {
  inserters.set(panelId, insert);
  return () => void (inserters.get(panelId) === insert && inserters.delete(panelId));
};

// Dictation's finished text lands at the caret like a Spotlight hand-over, spaced from the word
// before; a dictation that is to be sent (Enter, a send phrase, a silence) is then sent as Enter does.
setDictationSink((panelId, text, submit) => insertIntoComposer(panelId, text, true, submit));

/** Whether a dictation is listening (or finishing) for the composer of panel `panelId`. */
const dictatingInto = (panelId: string | null): boolean => {
  const v = getDictationView();
  return panelId !== null && v.purpose === "dictate" && v.panelId === panelId && v.phase !== "idle";
};

/**
 * What a message carried, put back where it was made: comments under their lines, what was selected on
 * a page as chips (its pictures were the last of the files). Returns its own words and files.
 */
const unpack = <F extends { readonly id: string }>(threadId: string, text: string, files: ReadonlyArray<F>): { readonly text: string; readonly files: ReadonlyArray<F> } => {
  const picked = pagePicksOf(text);
  if (picked !== null) putPicksBack(threadId, picksBack(picked.picks, files));
  const pictures = new Set(picked?.picks.map((p) => (p.image ?? 0) - 1));
  const read = lineCommentsOf(text);
  if (read !== null) addDrafts(threadId, read.comments);
  return { text: read?.text ?? picked?.text ?? text, files: files.filter((_, i) => !pictures.has(i)) };
};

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
  placeholder,
  onWords,
  talkOnly = false,
}: {
  /** In place of "Message Claude". */
  placeholder?: string | undefined;
  /** Takes the words in place of the thread (a bot being set up); false puts them back. */
  onWords?: ((words: string) => Promise<boolean>) | undefined;
  /** Someone else's bot: how and where it works is its owner's to choose. */
  talkOnly?: boolean | undefined;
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
  /** Where the box last stood before a flip: its button's place (opening) or its own (closing). */
  const flipFrom = useRef<{ readonly box: Box; readonly radius: number; readonly logBottom: number | null } | null>(null);
  const stopLeaving = useRef<(() => void) | null>(null);
  useEffect(() => () => stopLeaving.current?.(), []);
  const foldParts = () => {
    const root = composerRef.current;
    const frame = root?.querySelector<HTMLElement>(".am-composer-frame") ?? null;
    const host = root?.parentElement ?? null;
    if (root === null || host === null || frame === null) return null;
    return {
      host,
      frame,
      parts: [...root.querySelectorAll<HTMLElement>("[data-fold-part]")],
      log: root.closest<HTMLElement>(PANEL_ID_SELECTOR)?.querySelector<HTMLElement>(`.${TURN_SCROLL_CLASS}`) ?? null,
    };
  };
  const hide = (): void => {
    const at = foldParts();
    if (at === null || stopLeaving.current !== null) return;
    focusAfterFold.current = "button";
    stopLeaving.current = leave(at, () => {
      stopLeaving.current = null;
      const box = boxOf(at.frame);
      flipFrom.current = box === null ? null : { box, radius: Number.parseFloat(getComputedStyle(at.frame).borderTopLeftRadius) || 0, logBottom: null };
      foldRef.current?.set(true);
    });
  };
  /** Unfolds a folded composer (focusing its input if asked); refs only, safe from any closure. */
  const reveal = (focus: boolean): void => {
    const f = foldRef.current;
    if (f === undefined || !f.hidden) {
      // Asked for while it was on its way out: it stays.
      stopLeaving.current?.();
      stopLeaving.current = null;
      if (focus) inputEl()?.focus();
      return;
    }
    focusAfterFold.current = focus ? "input" : null;
    // The button unmounts without a close from Radix: the next fold must not open its tooltip.
    setShowTipOpen(false);
    const box = boxOf(showButton.current);
    const log = foldParts()?.log ?? null;
    const atEnd = log !== null && log.scrollHeight - log.scrollTop - log.clientHeight < 2;
    flipFrom.current = box === null ? null : { box, radius: box.height / 2, logBottom: atEnd ? log.getBoundingClientRect().bottom : null };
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
    // What was selected on a page goes back over the text, and its pictures with it, out of the tray.
    const picked = unsentText === null ? null : pagePicksOf(unsentText);
    if (threadId === null || restored === undefined || picked === null) return { text: unsentText ?? "", restored };
    const refused = restored.rejection?.attachmentId;
    const back = picksBack(picked.picks, restored.ids.map((id) => ({ id }))).map((p) => (p.attachmentId === refused ? { ...p, attachmentId: null } : p));
    // Not while this renders: others read them too.
    queueMicrotask(() => putPicksBack(threadId, back));
    const files = (_: unknown, i: number): boolean => !picked.picks.some((p) => p.image === i + 1);
    return { text: picked.text, restored: { ...restored, ids: restored.ids.filter(files), meta: restored.meta.filter(files) } };
  });
  const accounts = useAccounts();
  /** A thread's account move in flight: the picker waits for it. */
  const [switchingAccount, setSwitchingAccount] = useState(false);
  /**
   * AFT-651: another agent picked on a thread's chip (or its account picker): held here, shown on
   * the chip with an undo, and switched (`SetThreadAgent`) as the next message goes.
   */
  const [pendingSwitch, setPendingSwitch] = useState<PendingSwitch | null>(null);
  /** What the chips in the text stand for. The text holds their tokens; the agent gets their words (`expand`). */
  const [book] = useState(() => new MentionBook());
  const [text, setText] = useState(() => book.collapse(initial.text));
  const quote = useQuote(target.kind === "thread" ? target.threadId : null);
  /** Comments on changed lines that wait for the next message; it may be sent with them alone. */
  const lineComments = useDrafts(target.kind === "thread" ? target.threadId : null);
  const [commentsOpen, setCommentsOpen] = useState(false);
  /** The dock panel this composer sits in (read from the DOM once mounted). */
  const [panelId, setPanelId] = useState<string | null>(null);
  /** The side panel's key of this chat: what is selected on its browser's pages waits here. */
  const chatKey = target.kind === "thread" ? target.threadId : panelId === null ? "" : draftKey(panelId);
  const picks = usePicks(chatKey);
  /** What goes with the next message besides its words and files. */
  const along = lineComments.length + picks.length;
  /** AFT-530: the suggestion (its turn) the owner dismissed with Esc. */
  const [dismissedSuggestion, setDismissedSuggestion] = useState<string | null>(null);
  const ghost = suggestion !== null && text === "" && along === 0 && dismissedSuggestion !== suggestion.id && blockedHint === undefined ? suggestion : null;
  const hasText = text !== "";
  useEffect(() => {
    if (!hasText) return;
    composersWithText += 1;
    return () => {
      composersWithText -= 1;
    };
  }, [hasText]);
  // A chip the server judged another kind ([Image #1] that is a PDF) renames its tag in the text.
  const tray = useAttachmentTray(initial.restored, (from, to) => {
    book.retag(from, to);
    setText((t) => renameTags(t, new Map([[from, to]])));
  });
  /**
   * A draft's first send is running: the composer is about to turn into the thread's, so a file
   * added now would be dropped with the draft. Attaching waits until the send ends.
   */
  const [starting, setStarting] = useState(false);

  // UI v3 P8d: voice mode on this chat puts its overlay where the input was.
  const voiceMode = useVoiceMode();
  const voiceHere = target.kind === "thread" && panelId !== null && voiceMode.active && voiceMode.panelId === panelId;
  // Unused key "" for a composer outside a panel: no set, no terminal.
  const draftHasSideTerminal = useHasSideTerminal(panelId === null ? "" : draftKey(panelId));
  const startingRef = useRef(false);
  /** Where a file drag opens the drop overlay: the chat's panel, else the composer (set once mounted). */
  const [dropZone, setDropZone] = useState<HTMLElement | null>(null);
  const addFiles = (files: File[]): void => {
    if (startingRef.current) return;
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
    let removed: ReturnType<typeof removeTag> = { text, selection: caret.current === null ? null : { ...caret.current } };
    for (const tag of [item.tag, ...book.tokensOfTag(item.tag)]) removed = removeTag(removed.text, tag, removed.selection);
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
  const draftRepos = useDraftRepos(target.kind === "draft" ? target.projectId : null, target.kind === "draft" && place.send === "here");
  const draftProject = useProject(target.kind === "draft" ? target.projectId : null);
  // The picked machine cannot take it now: the note under the composer says why. Or the thread has not
  // begun there yet (its first message says so): what is typed waits here.
  const waitsThere = target.kind === "thread" && target.there?.waiting === true;
  const noProject = place.send === "away" || waitsThere;
  const sleeper = target.kind === "thread" ? (target.there?.sleeper ?? null) : place.send === "there" ? sleeperOf(place.machine) : null;
  const [wakeEarly] = useState(() => earlyWaker());
  const threadMeta = useThreadMeta(target.kind === "thread" ? target.threadId : null);
  const queue = threadMeta?.queue ?? NO_QUEUE;
  const leaving = useLeaving(target.kind === "thread" ? target.threadId : null);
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
  // `both`: it was on its way for long, so it comes back in front of what was typed since.
  const restore = (words: string, both = false) => {
    const body = book.collapse(words);
    setText((t) => (t === "" ? body : onlyTags(book.expand(t)) ? `${body} ${t.trimStart()}` : both ? `${body}\n\n${t}` : t));
  };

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
      replaceMention(at, query, `${book.put(mentionOfHit(m.hit, m.hit.kind === "card" ? getBoardCard(m.hit.projectId, m.hit.id)?.key : undefined))} `);
      return;
    }
    // A note goes as a markdown file of its text now (unsaved edits included): the agent gets it
    // inlined and fenced as untrusted data, like any text attachment.
    const now = noteTextNow(m.note);
    const added = tray.add([new File([now.body], noteFileName(now), { type: "text/markdown" })]);
    const tag = added[0]?.tag;
    if (tag !== undefined) replaceMention(at, query, `${book.put({ kind: "note", title: noteTitleOf(m.note), tag })} `);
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
  // Once its name is finished the command the message begins with is a chip, in the colour of where it comes from.
  const headName = /^\/(\S+)(?=\s)/.exec(text)?.[1];
  const headCommand = headName === undefined ? undefined : commandCatalog.find((c) => c.name === headName);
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
    const next = stepHistory(direction, input.value, historyWalk.current, () => readPromptHistory().map((entry) => book.collapse(entry)));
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
  // Send and Stop take each other's place as a turn starts and ends: the new glyphs grow in.
  const threadId = target.kind === "thread" ? target.threadId : null;
  const sendFor = useRef({ threadId, running });
  useLayoutEffect(() => {
    const was = sendFor.current;
    sendFor.current = { threadId, running };
    if (was.threadId !== threadId || was.running === running) return;
    composerRef.current?.querySelectorAll(SEND_GLYPHS).forEach(swapIn);
  }, [threadId, running]);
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
  // Something was selected on a page: what to do with it is typed next.
  const picksSeen = useRef(picks.length);
  useEffect(() => {
    const more = picks.length > picksSeen.current;
    picksSeen.current = picks.length;
    if (more) reveal(true);
  }, [picks.length]);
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
  useLayoutEffect(() => {
    const from = flipFrom.current;
    flipFrom.current = null;
    if (from === null) return;
    if (hidden) {
      const host = composerRef.current?.parentElement ?? null;
      if (showButton.current !== null && host !== null) shrinkInto(host, showButton.current, from.box, from.radius);
      return;
    }
    const at = foldParts();
    if (at !== null) growFrom(from.box, at, from.logBottom);
  }, [hidden]);
  // Every "focus the composer" (⌘T on this draft, the Spotlight, a focus request) unfolds it.
  useEffect(() => {
    const el = composerRef.current;
    if (el === null) return;
    const onReveal = (e: Event): void => {
      reveal(true);
      if (e instanceof CustomEvent && typeof e.detail === "string") insertAtCaret(e.detail, true);
    };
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
    target.kind === "draft" && !starting && text.trim() === "" && tray.items.length === 0 && picks.length === 0;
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

  /** Copied out of the composer, a chip is the words it stands for. */
  const copyWords = (e: ClipboardEvent<HTMLTextAreaElement>): void => {
    const { value, selectionStart, selectionEnd } = e.currentTarget;
    const picked = value.slice(selectionStart, selectionEnd);
    if (tokenRanges(picked).length === 0) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", book.expand(picked));
    // The browser's own edit, so ⌘Z brings the words back.
    if (e.type === "cut") document.execCommand("delete");
  };

  /** A chip goes whole: Delete against its edge selects it first, and the key then removes it. */
  const takeChip = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if ((e.key !== "Backspace" && e.key !== "Delete") || e.nativeEvent.isComposing) return;
    const input = e.currentTarget;
    if (input.selectionStart !== input.selectionEnd) return;
    const at = input.selectionStart;
    const chip = tokenRanges(input.value).find((t) => (e.key === "Backspace" ? t.end : t.start) === at);
    if (chip !== undefined) input.setSelectionRange(chip.start, chip.end);
  };

  /** `there`: the cloud window's last button, once a host is up with an agent connected. */
  const submit = async (there?: { readonly hostId: string; readonly signedIn: ReadonlyArray<AgentInfo["id"]> }) => {
    // Sent while still speaking: the dictation ends, its words go in, then this runs again.
    if (dictatingInto(panelId)) {
      stopDictation({ send: true });
      return;
    }
    const body = book.expand(text).trim();
    // Files go as any message does: the bot talks on with them.
    if (onWords !== undefined && body !== "" && tray.items.length === 0 && along === 0) {
      setText("");
      if (!(await onWords(body))) restore(body);
      return;
    }
    // A running turn no longer blocks: the message is queued instead (below).
    if ((body === "" && tray.readyIds.length === 0 && along === 0) || tray.blocking || noProject) return;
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
    const words = quoted === null ? compacted.text : withQuote(quoted, compacted.text);
    if (quoted !== null && target.kind === "thread") setQuote(target.threadId, null);
    // So do comments on changed lines, one still being written included.
    if (target.kind === "thread" && !body.startsWith("/")) saveWriting(target.threadId);
    const said = target.kind === "thread" && !body.startsWith("/") ? draftsOf(target.threadId) : [];
    const spoken = said.length === 0 ? words : lineCommentsText(said, words);
    let chosen = body.startsWith("/") ? [] : takePicks(chatKey);
    if (said.length > 0 && target.kind === "thread") clearDrafts(target.threadId);
    const putBack = (): void => {
      if (target.kind === "thread") draftsNotSent(target.threadId, said);
      if (quoted !== null && target.kind === "thread") setQuote(target.threadId, quoted);
      putPicksBack(chatKey, chosen);
      restore(compacted.text, target.kind === "thread" && target.there !== undefined);
    };
    const attachmentIds = [...tray.readyIds];
    const held = tray.hold().map((item, i) => ({ ...item, tag: compacted.tags[i] ?? item.tag }));
    // Remembered as typed for ↑ (attachments are not): a message of tags alone is not worth recalling.
    if (body !== "" && !onlyTags(body)) recordPrompt(body);
    setWalk(null);
    if (live === null) liftSentText(inputEl());
    setText("");
    setMention(null);
    // On a failed send the held items return to the tray, the refused one marked.
    const failed = (threadId: string | null) => {
      const refused = threadId === null ? null : takeSendRejection(threadId);
      if (refused?.attachmentId !== undefined) pictureRefused(chatKey, refused.attachmentId);
      tray.restore(held, refused);
    };
    let sent = spoken;
    if (chosen.length > 0) {
      if (target.kind === "draft") {
        startingRef.current = true;
        setStarting(true);
      }
      const up = await pickedForMessage(chosen, attachmentIds.length + 1);
      if (!up.ok) {
        startingRef.current = false;
        setStarting(false);
        chosen = up.held;
        putBack();
        failed(null);
        return;
      }
      chosen = up.held;
      attachmentIds.push(...up.ids);
      sent = pagePicksText(up.picks, spoken);
      picksSent(sent, chosen);
    }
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
        ...(hostId === null ? { repos: draftRepos.others } : {}),
        // Kept only if the send fails, so the refilled tray labels and names each file as sent.
        attachmentMeta: attachmentIds.map((_, i) => ({ kind: held[i] === undefined ? ("image" as const) : held[i].kind, name: held[i]?.name ?? "" })),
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
      // Seen at once: getting there takes a moment, longer when that machine has to wake.
      const { threadId } = target;
      const onItsWay = addLeaving(threadId, {
        text: sent,
        attachments: [
          ...held.flatMap((item) => (item.attachmentId === null ? [] : [{ id: item.attachmentId, kind: item.kind, name: item.name, size: item.size }])),
          // The pictures of what was selected come last, as the message counts them; one that did not fit stays out.
          ...chosen.flatMap((p) => (p.attachmentId === null || !attachmentIds.includes(p.attachmentId) ? [] : [{ id: p.attachmentId, kind: "image" as const, name: p.label, size: 0 }])),
        ],
        queued: running,
        turnsBefore: turnCount(threadId),
        queueBefore: queue.map((q) => q.id),
        sameBefore: queue.filter((q) => q.text === sent).length,
      });
      if (!running) announceMessageSent(threadId);
      // The agent picked on the chip goes there first.
      const switched = pending === null || switchesTo !== undefined || (await applySwitch(pending));
      const went = switched ? await sendLeaving(threadId, onItsWay) : "refused";
      // Back here as it was, a refused file marked. One that did not get there stays in the chat, with why.
      if (went === "refused" && mounted.current) {
        removeLeaving(threadId, [onItsWay]);
        putBack();
        failed(threadId);
        return;
      }
      if (!switched) markLeaving(threadId, onItsWay, { reason: "The agent could not be switched." });
      tray.release(held);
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
    canSend: !((text.trim() === "" && tray.readyIds.length === 0 && along === 0) || tray.blocking || noProject || starting),
    hasText: text !== "",
    text: book.expand(text),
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
      text: book.expand(text).trim(),
      ...(isSignInAgent(target.draft.agent) ? { wants: target.draft.agent } : {}),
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
    const own = unpack(target.threadId, taken.text, taken.attachments);
    // Its attachments join the draft's with new numbers; its text's tags follow them.
    const back = book.collapse(renameTags(own.text, tray.adopt(own.files)));
    // The queue shows while folded: an edited message must come back into a visible input.
    reveal(false);
    setText((t) => {
      const joined = t.trim() === "" ? back : back === "" ? t : `${t}\n${back}`;
      pendingCaret.current = joined.length;
      return joined;
    });
  };

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Edit on a message that was not sent: back here in front of what was typed since, its files with new
  // numbers. Whichever composer the thread has by then takes it.
  const wanted = leaving.find((m) => m.failed?.edit === true);
  useEffect(() => {
    if (wanted?.failed === undefined || target.kind !== "thread") return;
    // Both sets of files do not fit: it stays where it is, with its own.
    if (wanted.attachments.length > 0 && tray.items.length > 0 && tray.items.length + wanted.attachments.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      markLeaving(target.threadId, wanted.id, { reason: wanted.failed.reason });
      pushNoticeToast(TRAY_FULL_ERROR);
      return;
    }
    if (!removeLeaving(target.threadId, [wanted.id])) return;
    const own = unpack(target.threadId, wanted.text, wanted.attachments);
    const { quote, text: words } = getQuote(target.threadId) === null ? splitQuote(own.text) : { quote: null, text: own.text };
    if (quote !== null) setQuote(target.threadId, quote);
    restore(renameTags(words, tray.adopt(own.files.map((a) => ({ ...a, kind: a.kind ?? "file" })))), true);
    reveal(false);
  }, [wanted]);

  const targetRef = useRef(target);
  targetRef.current = target;
  const accountsRef = useRef(accounts);
  accountsRef.current = accounts;
  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  const toggleMode = useCallback(() => {
    const cur = targetRef.current;
    if (cur.kind === "draft") cur.onDraft({ ...cur.draft, mode: nextMode(cur.draft.mode) });
    else if (cur.there?.waiting !== true) void setMode(cur.threadId, nextMode(cur.mode));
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
  const bringBackRef = useRef(there?.onBringBack);
  bringBackRef.current = there?.onBringBack;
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
        <ThereChip name={there.name} cloud={there.cloud} bringing={there.bringing} waiting={there.waiting} onBringBack={() => bringBackRef.current?.()} />
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `there` by its parts
    [placeable, place, starting, there?.name, there?.cloud, there?.bringing, there?.waiting],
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
        "relative",
        COMPOSER_COLUMN,
        // Folded, only the queue and pending approvals (if any) stay in the column.
        hidden ? "pb-3" : "pb-2",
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
                className="am-composer-pill relative flex h-11 items-center gap-2 rounded-full pr-4.5 pl-3.5 text-ui-base font-medium whitespace-nowrap text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text-muted"
                // The pointer arriving, or focus leaving, ends the quiet focus (runs before Radix's own).
                onPointerMove={(e) => e.currentTarget.removeAttribute(QUIET_FOCUS_ATTR)}
                onBlur={(e) => e.currentTarget.removeAttribute(QUIET_FOCUS_ATTR)}
                onClick={() => reveal(true)}
              >
                <BrandLogo id={agentLogoId((answers ?? agent)?.id ?? values.agent)} size="md" />
                <span aria-hidden="true">{`Message ${answers?.label ?? "Claude"}`}</span>
                {draftKept ? (
                  <span
                    data-testid="composer-show-kept"
                    aria-hidden="true"
                    className="absolute top-0.5 right-0.5 size-2.5 rounded-full bg-hue-blue ring-2 ring-bg"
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
          leaving={leaving}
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
            agent={answers?.id ?? values.agent}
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
        {target.kind === "thread" ? <CommentsAbove threadId={target.threadId} agent={answers?.label ?? "Claude"} open={commentsOpen} onRetry={() => void submit()} /> : null}
        <PicksChanged chatKey={chatKey} agent={answers?.label ?? "Claude"} />
        <ComposerTray tone={trayTone} left={dictation?.kind === "listening" ? (dictation.left ?? 1) : 1} header={trayHeader}>
        <PromptInput
          maxFiles={0}
          onSubmit={() => void submit()}
          // UI v3 (ComposerSlack): the panel's own background, 14 px round, the text at 16 % as its edge.
          className="am-composer-frame isolate rounded-xl border border-control-ring bg-bg [&_[data-slot=input-group]]:rounded-xl [&_[data-slot=input-group]]:border-0 [&_[data-slot=input-group]]:bg-transparent"
        >
          <PickChips chatKey={chatKey} />
          {target.kind === "thread" ? <CommentsChip threadId={target.threadId} agent={answers?.label ?? "Claude"} open={commentsOpen} onOpen={setCommentsOpen} /> : null}
          {quote === null || target.kind !== "thread" ? null : <QuoteRow threadId={target.threadId} quote={quote} />}
          <PromptInputBody>
            {live === null ? null : <LiveWords {...live} getInput={inputEl} />}
            <TagHighlight
              text={shown}
              tags={trayTags}
              book={book}
              command={headCommand === undefined ? null : `/${headCommand.name}`}
              commandTone={commandTone(headCommand?.source ?? "builtin", answers?.id ?? values.agent)}
              getInput={inputEl}
            />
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
              placeholder={ghost !== null ? "" : picks.length > 0 ? "What should change?" : lineComments.length > 0 ? "Add a message, or just send" : (placeholder ?? `Message ${answers?.label ?? "Claude"}`)}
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
                const left = dropBroken(input.value, input.selectionStart);
                if (left.text !== input.value) pendingCaret.current = left.caret;
                trackMention(left.text, left.caret, left.text.length === text.length + 1);
                caret.current = { start: left.caret, end: left.text === input.value ? input.selectionEnd : left.caret };
                setWalk(null);
                setText(left.text);
                wakeEarly(sleeper, text, left.text);
              }}
              onSelect={(e) => {
                // The words land where the caret was when the dictation began.
                if (live !== null) return;
                const input = e.currentTarget;
                const at = { start: input.selectionStart, end: input.selectionEnd };
                const settled = outsideTokens(input.value, at, caret.current);
                if (settled.start !== at.start || settled.end !== at.end) input.setSelectionRange(settled.start, settled.end, input.selectionDirection);
                caret.current = settled;
                // The caret left the `@…` being typed (a click, an arrow key): the menu goes.
                if (mention !== null && (input.selectionStart !== input.selectionEnd || input.selectionStart <= mention.at)) {
                  setMention(null);
                }
              }}
              onBlur={() => setMention(null)}
              // The dictation key, with no chat panel active, dictates into the composer last focused.
              onFocus={() => noteComposerFocus(panelId)}
              onPaste={onPaste}
              onCopy={copyWords}
              onCut={copyWords}
              // Dragged out, chips go as words too: only this composer knows its tokens.
              onDragStart={(e) => {
                const picked = e.currentTarget.value.slice(e.currentTarget.selectionStart, e.currentTarget.selectionEnd);
                if (tokenRanges(picked).length > 0) e.dataTransfer.setData("text/plain", book.expand(picked));
              }}
              // The @ menu takes its keys first, then ↑/↓ may walk the prompt history; Enter while a
              // turn runs queues (submit), never blocks.
              onKeyDown={(e) => {
                if (live !== null) return;
                takeChip(e);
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
                    data-fold-part=""
                    onClick={hide}
                  >
                    <Icon name="bottomPanelClose" aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">{HIDE_LABEL}</TooltipContent>
              </Tooltip>
            ) : null}
          </PromptInputBody>
          {/* Inside the box: attach and who answers, then the microphone and send. The rest is in the row under it. */}
          <PromptInputFooter className="justify-start gap-1 px-2.5 pt-1 pb-2.5">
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
              data-fold-part=""
              aria-label="Attach files"
              disabled={starting || blockedHint !== undefined}
              className="size-7.5 shrink-0 rounded-full bg-s3-fill text-text-muted hover:bg-s3-fill-2 hover:text-text"
              onClick={() => fileInput.current?.click()}
            >
              <Icon name="add" size="sm" />
            </Button>
            <div data-testid="composer-controls" data-fold-part="" className="flex min-w-0 flex-1 items-center gap-1">
              {talkOnly ? null : <AgentModelPill
                agents={agents}
                agent={pending?.agent ?? values.agent}
                model={pending?.model ?? values.model}
                effort={pending === null ? values.effort : lastEffortFor(pending.agent, pending.model)}
                handsOverFrom={target.kind === "draft" ? undefined : target.agent}
                // AFT-651: a thread's pick applies from its next turn.
                onChange={target.kind === "draft" ? onDraftModelChange : switchingAccount || waitsThere ? undefined : onThreadModelChange}
                {...(waitsThere ? {} : { onEffortChange })}
              />}
            </div>
            <div data-fold-part="" className="flex shrink-0 items-center gap-1">
            <DictationButton panelId={panelId} disabled={starting} />
            {running ? (
              // While a turn runs, sending queues (Enter too) and Stop still ends the turn.
              <>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <PromptInputSubmit
                      data-testid="composer-send"
                      data-queue="true"
                      aria-label={QUEUE_LABEL}
                      disabled={(shown.trim() === "" && tray.readyIds.length === 0 && along === 0) || tray.blocking}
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
                {target.kind === "thread" && !waitsThere && panelId !== null && shown.trim() === "" && tray.readyIds.length === 0 && along === 0 && voiceModeAvailable() ? (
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
                  disabled={(shown.trim() === "" && tray.readyIds.length === 0 && along === 0) || tray.blocking || noProject}
                  // UI v3 (ComposerSlack `.s3-send`): the text colour's flat fill, quiet while empty.
                  className={SEND_CLASS}
                />
              </>
            )}
            </div>
          </PromptInputFooter>
        </PromptInput>
        </ComposerTray>
        {/* Under the box at every width: what is rarely changed. */}
        <div data-testid="composer-under" className={cn("flex items-center justify-between gap-2 px-1 pt-1", talkOnly && "hidden")}>
            <div data-fold-part="" className="flex min-w-0 items-center gap-1.5">
              {target.kind === "draft" ? (
                <ProjectChip
                  projectId={target.projectId}
                  disabled={starting}
                  repos={draftRepos}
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
                draftWorktree={target.kind === "draft" && target.worktree}
                draftSeveralRepos={draftRepos.others.length > 0}
                draftHasSideTerminal={draftHasSideTerminal}
                starting={starting}
                modeLocked={waitsThere}
                threadId={target.kind === "thread" ? target.threadId : null}
                running={running}
                movable={target.kind === "thread" && target.movable === true}
                onToggleMode={toggleMode}
                onDraftWorktreeToggle={onDraftWorktreeToggle}
              />
            </div>
            <div data-fold-part="" className="flex min-w-0 shrink-2 items-center gap-0.5">
              {target.kind === "draft" ? (
                <AccountPicker
                  accounts={accounts}
                  agents={agents}
                  agent={target.draft.agent}
                  current={resolveDraftAccount(accounts, target.draft.agent, target.draft.accountId)}
                  allowSwitchAgent
                  onChange={onDraftAccountChange}
                />
              ) : target.there !== undefined && !target.there.waiting ? (
                <ThereAccountPicker threadId={target.threadId} agents={agents} agent={target.agent} running={target.running} />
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
              {target.kind === "thread" ? <ThreadRoom threadId={target.threadId} running={running} /> : null}
            </div>
        </div>
        {placeable ? <DraftPlaceNote place={place} agent={values.agent} agentLabel={agent?.label ?? "Claude"} onConnect={openCloud} /> : null}
      </div>
    </div>
  );
}
