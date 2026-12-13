import { type DockPanelParams, newChatMode } from "@aftermath/contracts";
import { type ReactNode, useMemo, useState } from "react";
import { useStickToBottom } from "use-stick-to-bottom";
import { ThreadEmpty } from "./thread-empty";
import { cn } from "@/lib/utils";
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import { useAppSettings } from "@/data/accounts";
import { useAgents, useProject, useThreadMeta } from "@/data/store";
import { ChatHeader, type ReviewToggle } from "./chat-header";
import { Composer, type DraftValues } from "./composer";
import { PendingApprovals } from "./pending-approvals";
import { MoveBanner } from "./thread-move";
import { TURN_SCROLL_CLASS, TurnList } from "./turn-list";
import { TurnRail } from "./turn-rail/turn-rail";

export function ChatArea({
  params,
  onThreadStarted,
  onThreadCreated,
  visible,
  review,
  composerHidden = false,
  onComposerHidden,
}: {
  /** A chat panel's params: a draft or a thread. */
  params: Extract<DockPanelParams, { kind: "draft" | "thread" }>;
  onThreadStarted: (threadId: string) => void;
  onThreadCreated: (threadId: string) => void;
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
  const startMode = newChatMode(useAppSettings()?.sandbox);
  const [draft, setDraft] = useState<DraftValues | null>(null);
  const threadId = params.kind === "thread" ? params.threadId : null;
  // Per-record selectors: a workspace emit that changes neither re-renders nothing here.
  const thread = useThreadMeta(threadId);
  const projectId = params.projectId;
  const project = useProject(projectId);

  const firstAgent = agents[0];
  const effectiveDraft: DraftValues | null =
    draft ??
    (firstAgent === undefined
      ? null
      : {
          agent: firstAgent.id,
          model: firstAgent.models[0]?.id ?? "default",
          mode: startMode,
          accountId: null,
        });

  const agentId = thread?.agent ?? effectiveDraft?.agent;
  const modelId = thread?.model ?? effectiveDraft?.model ?? "";
  const mode = thread?.permissionMode ?? effectiveDraft?.mode ?? startMode;
  const running = thread !== undefined && thread.status !== "idle";

  const fallbackDraft: DraftValues = effectiveDraft ?? {
    agent: "claude",
    model: "default",
    mode: startMode,
    accountId: null,
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col items-center">
      <div className="w-full">
        <ChatHeader
          projectId={projectId}
          threadId={threadId}
          running={running}
          projectName={project?.name ?? ""}
          review={review}
          usage={thread?.usage}
        />
      </div>
      {threadId === null ? (
        <div
          data-testid="draft-thread"
          className="flex w-full flex-1 items-center justify-center px-6 @max-[480px]/panel:px-4"
        >
          <h2 className="text-center text-[clamp(18px,6cqi,28px)] font-medium tracking-tight text-balance text-text">
            What should we build in {project?.name ?? "this project"}?
          </h2>
        </div>
      ) : (
        <ThreadConversation
          threadId={threadId}
          visible={visible}
          agentLabel={agents.find((a) => a.id === agentId)?.label ?? "The agent"}
          empty={thread?.lastSeq === 0 ? <ThreadEmpty branch={thread?.worktree?.branch ?? null} /> : null}
          composerHidden={composerHidden}
        />
      )}
      {thread?.move !== undefined ? (
        <MoveBanner thread={thread} />
      ) : (
        <Composer
          agents={agents}
          fold={onComposerHidden === undefined ? undefined : { hidden: composerHidden, set: onComposerHidden }}
          above={
            threadId === null ? null : (
              <PendingApprovals
                threadId={threadId}
                agentLabel={agents.find((a) => a.id === agentId)?.label ?? "The agent"}
              />
            )
          }
          target={
            threadId === null
              ? {
                  kind: "draft",
                  projectId,
                  draft: fallbackDraft,
                  onDraft: setDraft,
                  // The draft panel's "Worktree" toggle lives in its params (phase 10 T12).
                  worktree: params.kind === "draft" && params.worktree === true,
                  onThreadStarted,
                  onThreadCreated,
                }
              : {
                  kind: "thread",
                  threadId,
                  agent: thread?.agent ?? fallbackDraft.agent,
                  model: modelId,
                  mode,
                  running,
                  accountId: thread?.accountId,
                  movable: thread !== undefined && thread.parentThreadId === null,
                }
          }
        />
      )}
    </div>
  );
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
function ThreadConversation({
  threadId,
  visible,
  agentLabel,
  empty,
  composerHidden,
}: {
  threadId: string;
  visible: boolean;
  agentLabel: string;
  empty: ReactNode;
  /** The composer is folded: its floating button sits over the log's end, which makes room for it. */
  composerHidden: boolean;
}) {
  const stick = useStickToBottom({ initial: "instant", resize: "smooth" });
  // The instance's state lives here, and its near-bottom flag is not in the log's context: each
  // flip re-renders this component. The rail and the list are memoised elements, so a flip reaches
  // neither (review R1-M2); state they need comes through their own props or the log's context.
  const rail = useMemo(() => <TurnRail threadId={threadId} visible={visible} scrollRef={stick.scrollRef} />, [threadId, visible, stick.scrollRef]);
  const content = useMemo(
    () => (
      <ConversationContent
        // The list only ever scrolls vertically: `use-stick-to-bottom` sets `overflow: auto` inline,
        // so one over-wide line would otherwise let a trackpad swipe shift the whole chat sideways.
        scrollClassName={`${TURN_SCROLL_CLASS} !overflow-x-hidden`}
        className={cn(
          "mx-auto w-full max-w-[768px] gap-8 px-6 @max-[480px]/panel:px-3",
          // The floating button (44 px, 12 px above the column) never covers the last line.
          composerHidden && "pb-20",
        )}
      >
        <TurnList threadId={threadId} agentLabel={agentLabel} visible={visible} empty={empty} />
      </ConversationContent>
    ),
    [threadId, agentLabel, visible, empty, composerHidden],
  );
  return (
    <div className="relative flex w-full min-h-0 flex-1 flex-col">
      {rail}
      <Conversation instance={stick} className="w-full min-h-0 flex-1">
        {content}
        <ConversationScrollButton />
      </Conversation>
    </div>
  );
}
