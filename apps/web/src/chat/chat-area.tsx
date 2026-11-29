import { DEFAULT_PERMISSION_MODE, type DockPanelParams } from "@aftermath/contracts";
import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ThreadEmpty } from "./thread-empty";
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import { useAgents, useProject, useThreadMeta } from "@/data/store";
import { ChatHeader, type ReviewToggle } from "./chat-header";
import { Composer, type DraftValues } from "./composer";
import { TURN_SCROLL_CLASS, TurnList } from "./turn-list";
import { TurnRail } from "./turn-rail/turn-rail";

export function ChatArea({
  params,
  onThreadStarted,
  onThreadCreated,
  visible,
  review,
}: {
  /** A chat panel's params: a draft or a thread. */
  params: Extract<DockPanelParams, { kind: "draft" | "thread" }>;
  onThreadStarted: (threadId: string) => void;
  onThreadCreated: (threadId: string) => void;
  /** The panel is shown: a hidden one skips re-rendering turns and later releases its stream. */
  visible: boolean;
  /** The review pane's state and toggle, for the header's diff stat; null on a draft. */
  review: ReviewToggle | null;
}) {
  const agents = useAgents();
  const [draft, setDraft] = useState<DraftValues | null>(null);
  // Where the turn rail is drawn: a slot just BEFORE the conversation's log (see below).
  const railSlot = useRef<HTMLDivElement | null>(null);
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
          mode: DEFAULT_PERMISSION_MODE,
          accountId: null,
        });

  const agentId = thread?.agent ?? effectiveDraft?.agent;
  const modelId = thread?.model ?? effectiveDraft?.model ?? "";
  const mode = thread?.permissionMode ?? effectiveDraft?.mode ?? DEFAULT_PERMISSION_MODE;
  const running = thread !== undefined && thread.status !== "idle";

  const fallbackDraft: DraftValues = effectiveDraft ?? {
    agent: "claude",
    model: "default",
    mode: DEFAULT_PERMISSION_MODE,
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
          agent={agents.find((a) => a.id === agentId)}
          modelId={modelId}
          mode={mode}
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
        // A thread opened with its history already in hand (a kept view) starts at the bottom at
        // once: a smooth start would animate through every turn above it.
        // The rail is portalled into a slot before the log: first in DOM order, so a forward Tab
        // reaches it before any turn's controls (P10-R18), while the log's first child stays its
        // scroller (earlier phases read the scroller as `[role="log"] > :first-child`). A portal
        // keeps the rail inside Conversation's React context (it scrolls through it); it is
        // absolutely positioned against the wrapper, which is the log's own box.
        <div className="relative flex w-full min-h-0 flex-1 flex-col">
        <div ref={railSlot} className="contents" />
        <Conversation className="w-full min-h-0 flex-1" initial="instant">
          <RailPortal slot={railSlot} threadId={threadId} visible={visible} />
          <ConversationContent
            scrollClassName={TURN_SCROLL_CLASS}
            className="mx-auto w-full max-w-[768px] gap-8 px-6 @max-[480px]/panel:px-3"
          >
            <TurnList
              threadId={threadId}
              agentLabel={agents.find((a) => a.id === agentId)?.label ?? "The agent"}
              visible={visible}
              empty={thread?.lastSeq === 0 ? <ThreadEmpty branch={thread?.worktree?.branch ?? null} /> : null}
            />
          </ConversationContent>
          <ConversationScrollButton />
        </Conversation>
        </div>
      )}
      <Composer
        agents={agents}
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
              }
        }
      />
    </div>
  );
}

/**
 * Draws the turn rail into the slot before the log, from inside Conversation (its context). The
 * slot is read in a layout effect, so only this component renders again when it attaches: the
 * chat area itself renders once on mount (review M8).
 */
function RailPortal({ slot, threadId, visible }: { slot: RefObject<HTMLDivElement | null>; threadId: string; visible: boolean }) {
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    setTarget(slot.current);
  }, [slot]);
  return target === null ? null : createPortal(<TurnRail threadId={threadId} visible={visible} />, target);
}
