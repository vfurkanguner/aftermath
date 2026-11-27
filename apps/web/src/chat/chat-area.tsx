import { DEFAULT_PERMISSION_MODE, type DockPanelParams } from "@aftermath/contracts";
import { useMemo, useRef, useState } from "react";
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import { useAgents, useWorkspace } from "@/data/store";
import { useThread } from "@/data/use-thread";
import { ChatHeader } from "./chat-header";
import { Composer, type DraftValues } from "./composer";
import { Turn } from "./turn";

function ThreadTurns({
  threadId,
  agentLabel,
  visible,
}: {
  threadId: string;
  agentLabel: string;
  visible: boolean;
}) {
  const view = useThread(threadId, visible);
  // While hidden the turns shown stay frozen, so no markdown is rendered into a detached tree.
  // The stream is released after `STREAM_RELEASE_DELAY_MS` hidden; showing the panel resumes
  // it from the last folded seq and catches up.
  const shown = useRef(view.turns);
  if (visible) shown.current = view.turns;
  const turns = shown.current;
  return useMemo(
    () => (
      <>
        {turns.map((turn) => (
          <Turn key={turn.turnId} threadId={threadId} turn={turn} agentLabel={agentLabel} />
        ))}
      </>
    ),
    [turns, threadId, agentLabel],
  );
}

export function ChatArea({
  params,
  onThreadStarted,
  onThreadCreated,
  visible,
}: {
  params: DockPanelParams;
  onThreadStarted: (threadId: string) => void;
  onThreadCreated: (threadId: string) => void;
  /** The panel is shown: a hidden one skips re-rendering turns and later releases its stream. */
  visible: boolean;
}) {
  const workspace = useWorkspace();
  const agents = useAgents();
  const entries = workspace?.projects ?? [];
  const [draft, setDraft] = useState<DraftValues | null>(null);
  const threadId = params.kind === "thread" ? params.threadId : null;
  const thread =
    threadId === null
      ? undefined
      : entries.flatMap((e) => e.threads).find((t) => t.id === threadId);
  const projectId = params.projectId;
  const project = entries.find((e) => e.project.id === projectId)?.project;

  const firstAgent = agents[0];
  const effectiveDraft: DraftValues | null =
    draft ??
    (firstAgent === undefined
      ? null
      : {
          agent: firstAgent.id,
          model: firstAgent.models[0]?.id ?? "default",
          mode: DEFAULT_PERMISSION_MODE,
        });

  const agentId = thread?.agent ?? effectiveDraft?.agent;
  const modelId = thread?.model ?? effectiveDraft?.model ?? "";
  const mode = thread?.permissionMode ?? effectiveDraft?.mode ?? DEFAULT_PERMISSION_MODE;
  const running = thread !== undefined && thread.status !== "idle";

  const fallbackDraft: DraftValues = effectiveDraft ?? {
    agent: "claude",
    model: "default",
    mode: DEFAULT_PERMISSION_MODE,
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
        />
      </div>
      {threadId === null ? (
        <div
          data-testid="draft-thread"
          className="flex w-full flex-1 items-center justify-center px-6 @max-[480px]/panel:px-4"
        >
          <h1 className="text-center text-[clamp(18px,6cqi,28px)] font-medium tracking-tight text-balance text-text">
            What should we build in {project?.name ?? "this project"}?
          </h1>
        </div>
      ) : (
        <Conversation className="w-full min-h-0 flex-1">
          <ConversationContent className="mx-auto w-full max-w-[768px] gap-8 px-6 @max-[480px]/panel:px-3">
            <ThreadTurns
              threadId={threadId}
              agentLabel={agents.find((a) => a.id === agentId)?.label ?? "The agent"}
              visible={visible}
            />
          </ConversationContent>
          <ConversationScrollButton />
        </Conversation>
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
