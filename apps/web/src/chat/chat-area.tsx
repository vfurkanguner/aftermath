import { type Bot, type DockPanelParams, isGeneralProject, newChatMode } from "@aftermath/contracts";
import { type ComponentProps, type KeyboardEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStickToBottom } from "use-stick-to-bottom";
import { ThreadEmpty } from "./thread-empty";
import { cn } from "@/lib/utils";
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import { useAppSettings } from "@/data/accounts";
import { stopThere, interrupt, lastEffortFor, newChatAgentOf, useAgents, useNewChatAgent, useProject, useThreadMeta } from "@/data/store";
import { useThreadSelector } from "@/data/use-thread";
import { composerSuggestion } from "./suggestion";
import { lazyComponent } from "@/lib/lazy-component";
import { focusComposerIn } from "@/dock/dock-store";
import { HomeScreen } from "@/shell/home-screen";
import { BotHeader } from "@/bots/bot-header";
import { NeedsKey } from "@/bots/bot-key-asks";
import { BotRemember } from "@/bots/bot-remember";
import { BotBeginning, botComposer } from "@/bots/bot-setup";
import { isSetUp } from "@/bots/bot-words";
import { askToEdit, useAskedToEdit, useBotOf } from "@/bots/bots-store";
import { NewBot } from "@/bots/new-bot";
import { setDraftProject } from "@/dock/dock-store";
import { ChatHeader, type ReviewToggle } from "./chat-header";
import { Composer, type DraftValues } from "./composer";
import { PendingApprovals } from "./pending-approvals";
import { QuoteMenu } from "./quote-menu";
import { ThreadFind } from "./thread-find";
import { MoveComposer, ThreadStart, useCancelStart } from "./thread-move";
import { ThreadReturn, ThreadSummaryCard } from "./thread-return";
import { TURN_SCROLL_CLASS, TurnList } from "./turn-list";
import { TurnRail } from "./turn-rail/turn-rail";

/** What holds a thread and its composer: a dock panel, or the side panel's thread. */
const FIND_SCOPE = '[data-testid="chat-panel"], [data-testid="side-thread"]';

const SIDE_INPUT = '[data-testid="side-thread-input"]';

const EditBot = lazyComponent(() => import("@/bots/edit-bot").then((m) => m.EditBot));
const ChatDetails = lazyComponent(() => import("./chat-details").then((m) => m.ChatDetails));

export function ChatArea({
  panelId,
  params,
  onThreadStarted,
  onThreadCreated,
  visible,
  review,
  composerHidden = false,
  onComposerHidden,
}: {
  panelId: string;
  /** A chat panel's params: a draft or a thread. */
  params: Extract<DockPanelParams, { kind: "draft" | "thread" }>;
  onThreadStarted: (threadId: string) => void;
  onThreadCreated: (threadId: string, projectId: string) => void;
  /** The panel is shown: a hidden one skips re-rendering turns and later releases its stream. */
  visible: boolean;
  /** The review pane's state and toggle, for the header's diff stat; null on a draft. */
  review: ReviewToggle | null;
  /** This tab's composer is folded into its floating button. */
  composerHidden?: boolean;
  /** Folds or unfolds this tab's composer; absent, the composer cannot be folded. */
  onComposerHidden?: (hidden: boolean) => void;
}) {
  const agents = useAgents();
  // Approvals (Settings › Sandbox, onboarding's Preferences): the mode a new chat starts in.
  const appSettings = useAppSettings();
  const startMode = newChatMode(appSettings?.sandbox);
  const suggestNext = appSettings?.chat.suggestNext ?? true;
  const [draft, setDraft] = useState<DraftValues | null>(null);
  const threadId = params.kind === "thread" ? params.threadId : null;
  // Per-record selectors: a workspace emit that changes neither re-renders nothing here.
  const thread = useThreadMeta(threadId);
  const projectId = params.projectId;
  const project = useProject(projectId);
  const general = projectId === null || isGeneralProject(project);

  // The agent whose account was picked last (sidebar menu, a draft's picker), else the first.
  const firstAgent = newChatAgentOf(agents, useNewChatAgent());
  const effectiveDraft: DraftValues | null =
    draft ??
    (firstAgent === undefined
      ? null
      : {
          agent: firstAgent.id,
          model: firstAgent.models[0]?.id ?? "default",
          // AFT-642: the effort picked last on that model.
          effort: lastEffortFor(firstAgent.id, firstAgent.models[0]?.id ?? "default"),
          mode: startMode,
          accountId: null,
        });

  const agentId = thread?.agent ?? effectiveDraft?.agent;
  const modelId = thread?.model ?? effectiveDraft?.model ?? "";
  const mode = thread?.permissionMode ?? effectiveDraft?.mode ?? startMode;
  const running = thread !== undefined && thread.status !== "idle";

  // UI v3 P8d: the chat's details panel, opened from the header's info button.
  const [detailsOpen, setDetailsOpen] = useState(false);
  const closeDetails = useCallback(() => setDetailsOpen(false), []);
  const details = useMemo(() => ({ open: detailsOpen, onToggle: () => setDetailsOpen((o) => !o) }), [detailsOpen]);

  const fallbackDraft: DraftValues = effectiveDraft ?? {
    agent: "claude",
    model: "default",
    mode: startMode,
    accountId: null,
  };

  const cancelStart = useCancelStart(thread);
  const bot = useBotOf(threadId);
  const [editing, setEditing] = useState(false);
  const askedToEdit = useAskedToEdit(threadId);
  useEffect(() => {
    if (!askedToEdit) return;
    setEditing(true);
    askToEdit(null);
  }, [askedToEdit]);
  const edits = editing && bot !== undefined && bot.owner === undefined && isSetUp(bot);

  /** Esc stops the running turn (or a start still on its way), unless something in the panel (a menu, a field's own Esc) took the key. */
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    const there = thread?.move?.state === "moved";
    if (e.key !== "Escape" || (!running && !there && cancelStart === null) || threadId === null) return;
    if (e.defaultPrevented || e.repeat || e.nativeEvent.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    // A menu or a dialog opened from here sits in a portal: its keys bubble up in React only.
    if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;
    e.preventDefault();
    if (cancelStart !== null) cancelStart();
    else void (there ? stopThere(threadId) : interrupt(threadId));
  };

  if (params.kind === "draft" && params.bot === true) {
    return <NewBot projectId={general ? null : projectId} onProject={(id) => setDraftProject(panelId, id)} onCreated={onThreadCreated} />;
  }
  return (
    // Focusable by click only, so Esc reaches the thread the owner last touched.
    <div tabIndex={-1} onKeyDown={onKeyDown} className="relative flex min-h-0 flex-1 flex-col items-center outline-none">
      <div className={cn("w-full", edits && "@3xl/panel:pr-85")}>
        {bot !== undefined ? <BotHeader bot={bot} editing={edits} onEdit={() => setEditing((on) => !on)} /> : <ChatHeader
          projectId={general ? null : projectId}
          threadId={threadId}
          running={running}
          projectName={general ? "" : (project?.name ?? "")}
          review={general ? null : review}
          details={threadId === null ? null : details}
        />}
      </div>
      {edits ? <EditBot key={bot.id} bot={bot} onClose={() => setEditing(false)} /> : null}
      {threadId !== null && bot === undefined && detailsOpen ? <ChatDetails threadId={threadId} onClose={closeDetails} /> : null}
      {threadId === null ? (
        // A new chat, before its first message: Home's screen, its composer preset to this project
        // (the chip and the Worktree toggle write the panel's params). The first send turns the panel
        // into the thread, which shows its conversation below.
        <HomeScreen
          testId="draft-thread"
          fold={onComposerHidden === undefined ? undefined : { hidden: composerHidden, set: onComposerHidden }}
          target={{
            kind: "draft",
            projectId,
            draft: fallbackDraft,
            onDraft: setDraft,
            // The draft panel's "Worktree" toggle lives in its params (phase 10 T12).
            worktree: params.kind === "draft" && params.worktree === true,
            onThreadStarted,
            onThreadCreated,
          }}
        />
      ) : (
        // The details panel sits over the right edge: the conversation and its composer make room
        // for it when the panel is wide enough, instead of running under it (its send button stays
        // in reach); a narrow panel keeps the overlay.
        <div className={cn("flex min-h-0 w-full flex-1 flex-col items-center", edits ? "@3xl/panel:pr-85" : detailsOpen && bot === undefined && "@3xl/panel:pr-80")}>
          <ThreadConversation
            threadId={threadId}
            visible={visible}
            agentLabel={agents.find((a) => a.id === agentId)?.label ?? "The agent"}
            head={bot !== undefined && bot.owner === undefined ? bot : undefined}
            empty={thread?.lastSeq !== 0 ? null : bot !== undefined ? <span hidden /> : thread.move === undefined ? <ThreadEmpty branch={thread.worktree?.branch ?? null} /> : <ThreadStart thread={thread} />}
            composerHidden={composerHidden}
          />
          <MoveComposer
            threadId={threadId}
            thread={thread}
            composer={(there) => (
              <ThreadComposer
                threadId={threadId}
                suggestNext={suggestNext && there === null && bot === undefined}
                {...(bot === undefined ? {} : botComposer(bot))}
                agents={agents}
                fold={onComposerHidden === undefined ? undefined : { hidden: composerHidden, set: onComposerHidden }}
                above={
                  there !== null ? undefined : (
                    <>
                      <ThreadReturn threadId={threadId} />
                      <PendingApprovals threadId={threadId} agentLabel={bot !== undefined && bot.name !== "" ? bot.name : (agents.find((a) => a.id === agentId)?.label ?? "The agent")} />
                      {bot === undefined ? null : <NeedsKey key={bot.keyWish?.host ?? ""} bot={bot} />}
                      {bot === undefined ? null : <BotRemember key={bot.memory.find((m) => m.proposed)?.id ?? ""} bot={bot} />}
                    </>
                  )
                }
                target={{
                  kind: "thread",
                  threadId,
                  agent: thread?.agent ?? fallbackDraft.agent,
                  model: modelId,
                  effort: thread?.effort,
                  mode,
                  running: there === null ? running : there.working,
                  accountId: thread?.accountId,
                  movable: there === null && thread !== undefined && thread.parentThreadId === null,
                  there: there ?? undefined,
                }}
              />
            )}
          />
        </div>
      )}
    </div>
  );
}

/**
 * AFT-530: the thread's composer with its suggested next message, read from the view the panel's
 * turn list holds (`useThreadSnapshot`, no stream of its own).
 */
function ThreadComposer({
  threadId,
  suggestNext,
  ...props
}: ComponentProps<typeof Composer> & {
  threadId: string;
  suggestNext: boolean;
}) {
  const running = props.target.kind === "thread" && props.target.running;
  const selectSuggestion = useCallback(
    (view: Parameters<typeof composerSuggestion>[0]): string | null => {
      const text = composerSuggestion(view, { enabled: suggestNext, running });
      if (text === null) return null;
      const turnId = view.turns.at(-1)?.turnId ?? "";
      return `${turnId}\u0000${text}`;
    },
    [suggestNext, running],
  );
  // Zero re-renders of `<Composer>` while streaming (`running === true` always selects `null`).
  const encoded = useThreadSelector(threadId, selectSuggestion);
  const suggestion = useMemo(() => {
    if (encoded === null) return null;
    const sep = encoded.indexOf("\u0000");
    return { id: `${threadId}:${encoded.slice(0, sep)}`, text: encoded.slice(sep + 1) };
  }, [encoded, threadId]);
  return <Composer {...props} suggestion={suggestion} />;
}

/**
 * The open thread's conversation. The turn rail comes first, as the log's sibling: first in DOM
 * order, so a forward Tab reaches it before any turn's controls (P10-R18), while the log's first
 * child stays its scroller (earlier phases read it as `[role="log"] > :first-child`). It needs
 * only the log's scroller, which it gets from this component's stick-to-bottom instance (the one
 * the log uses), so the rail renders in the same commit as the log: no portal, no second render
 * of the chat area (review M8), no rail commit batched after the turn list's. The wrapper is the
 * log's own box, the rail's containing block.
 *
 * A thread opened with its history already in hand (a kept view) starts at the bottom at once: a
 * smooth start would animate through every turn above it.
 */
export function ThreadConversation({
  threadId,
  visible,
  agentLabel,
  empty,
  head,
  composerHidden,
}: {
  threadId: string;
  visible: boolean;
  agentLabel: string;
  empty: ReactNode;
  /** A bot of the owner's: how its conversation begins stands over the first turn. */
  head?: Bot | undefined;
  /** The composer is folded: its floating button sits over the log's end, which makes room for it. */
  composerHidden: boolean;
}) {
  // Instant resize pinning prevents smooth-spring lag from losing bottom lock across multi-frame
  // SidePanel/Sidebar width transitions and split pane resizes.
  const stick = useStickToBottom({ initial: "instant", resize: "instant" });
  const log = useRef<HTMLDivElement>(null);
  // ⌘F, counted: pressed again, the bar takes the focus back.
  const [find, setFind] = useState(0);
  const [finding, setFinding] = useState(false);
  useEffect(() => {
    if (!visible) return;
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.key.toLowerCase() !== "f" || !(e.metaKey || e.ctrlKey) || (e.metaKey && e.ctrlKey) || e.shiftKey || e.altKey || e.defaultPrevented) return;
      // This thread's panel has the focus, or nothing has it and this is the group in use.
      const area = log.current?.closest(FIND_SCOPE);
      const from = e.target instanceof Element ? e.target : null;
      const mine = from !== null && area?.contains(from) === true;
      const loose = from === document.body && area?.closest(".dv-active-group") != null;
      if (!mine && !loose) return;
      e.preventDefault();
      setFinding(true);
      setFind((n) => n + 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [visible]);
  // The instance's state lives here, and its near-bottom flag is not in the log's context: each
  // flip re-renders this component. The rail and the list are memoised elements, so a flip reaches
  // neither (review R1-M2); state they need comes through their own props or the log's context.
  const rail = useMemo(() => <TurnRail threadId={threadId} visible={visible} scrollRef={stick.scrollRef} />, [threadId, visible, stick.scrollRef]);
  const content = useMemo(
    () => (
      <ConversationContent
        // The list only ever scrolls vertically: `use-stick-to-bottom` sets `overflow: auto` inline,
        // so one over-wide line would otherwise let a trackpad swipe shift the whole chat sideways.
        scrollClassName={`${TURN_SCROLL_CLASS} !overflow-x-hidden [overflow-anchor:none]`}
        className={cn(
          // UI v3 (ChatSlack), roomier (2026-12-19): a centred 760 px column, 24 px in from its sides.
          "mx-auto w-full max-w-190 gap-8 px-6 py-7 in-data-[testid=side-thread]:gap-5 in-data-[testid=side-thread]:px-4 in-data-[testid=side-thread]:py-5 group-data-[finding=true]/log:pt-19 @max-[480px]/panel:px-3",
          // The floating button (44 px, 12 px above the column) never covers the last line.
          composerHidden && "pb-20",
        )}
      >
        {head === undefined ? null : <BotBeginning bot={head} />}
        <TurnList threadId={threadId} agentLabel={agentLabel} visible={visible} empty={empty} />
        <ThreadSummaryCard threadId={threadId} />
      </ConversationContent>
    ),
    [threadId, agentLabel, visible, empty, head, composerHidden],
  );
  return (
    <div ref={log} data-finding={finding} className="group/log relative flex selection:bg-text/20 w-full min-h-0 flex-1 flex-col">
      {finding ? (
        <ThreadFind
          threadId={threadId}
          log={log}
          asked={find}
          onClose={() => {
            setFinding(false);
            const area = log.current?.closest<HTMLElement>(FIND_SCOPE);
            if (area != null && !focusComposerIn(area, { reveal: false })) area.querySelector<HTMLElement>(SIDE_INPUT)?.focus();
          }}
        />
      ) : null}
      <QuoteMenu threadId={threadId} log={log} />
      {rail}
      <Conversation instance={stick} className="w-full min-h-0 flex-1">
        {content}
        <ConversationScrollButton />
      </Conversation>
    </div>
  );
}
