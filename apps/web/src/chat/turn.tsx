import { Loader } from "@/components/ai-elements/loader";
import { Message, MessageContent, MessageResponse } from "@/components/ai-elements/message";
import { Reasoning, ReasoningContent, ReasoningTrigger } from "@/components/ai-elements/reasoning";
import type { PartView, TurnView } from "@/data/thread-view";
import { code } from "@streamdown/code";
import { ApprovalCard } from "./approval-card";
import { ToolRow } from "./tool-row";

const streamdownPlugins = { code };

const INTERRUPTED_BY_USER = "Interrupted";
const INTERRUPTED_BY_RESTART = "Interrupted — the app was closed";

function Part({
  threadId,
  part,
  streaming,
}: {
  threadId: string;
  part: PartView;
  streaming: boolean;
}) {
  switch (part.kind) {
    case "text":
      return <MessageResponse plugins={streamdownPlugins}>{part.text}</MessageResponse>;
    case "reasoning":
      return (
        <div data-testid="reasoning">
          <Reasoning isStreaming={streaming} defaultOpen={streaming}>
            <ReasoningTrigger />
            <ReasoningContent>{part.text}</ReasoningContent>
          </Reasoning>
        </div>
      );
    case "tool":
      return <ToolRow part={part} />;
    case "approval":
      return <ApprovalCard threadId={threadId} part={part} />;
  }
}

const partKey = (part: PartView): string => {
  switch (part.kind) {
    case "text":
    case "reasoning":
      return `${part.kind}:${part.partId}`;
    case "tool":
      return `tool:${part.toolCallId}`;
    case "approval":
      return `approval:${part.requestId}`;
  }
};

export function Turn({ threadId, turn }: { threadId: string; turn: TurnView }) {
  const running = turn.state === "running";
  const lastIndex = turn.parts.length - 1;
  return (
    <div className="flex flex-col gap-6" data-turn-state={turn.state}>
      <Message from="user" data-testid="message-user">
        <MessageContent className="group-[.is-user]:bg-surface-2">
          <span className="whitespace-pre-wrap break-words">{turn.userText}</span>
        </MessageContent>
      </Message>
      <Message from="assistant" data-testid="message-assistant" className="max-w-full">
        <MessageContent className="w-full overflow-visible">
          {turn.parts.map((part, i) => (
            <Part
              key={partKey(part)}
              threadId={threadId}
              part={part}
              streaming={running && i === lastIndex}
            />
          ))}
          {running ? (
            <div data-testid="turn-running" className="flex items-center gap-2 text-text-muted">
              <Loader size={14} />
              <span>Thinking…</span>
            </div>
          ) : null}
          {turn.state === "failed" ? (
            <div data-testid="turn-error" className="text-danger">
              {turn.error ?? "The turn failed"}
            </div>
          ) : null}
          {turn.state === "interrupted" ? (
            <div data-testid="turn-interrupted" className="text-text-muted">
              {turn.interruptedBy === "app-restart" ? INTERRUPTED_BY_RESTART : INTERRUPTED_BY_USER}
            </div>
          ) : null}
        </MessageContent>
      </Message>
    </div>
  );
}
