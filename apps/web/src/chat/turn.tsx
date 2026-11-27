import { Loader } from "@/components/ai-elements/loader";
import { Message, MessageContent, MessageResponse } from "@/components/ai-elements/message";
import { Reasoning, ReasoningContent, ReasoningTrigger } from "@/components/ai-elements/reasoning";
import type { PartView, TurnState, TurnView } from "@/data/thread-view";
import { useState } from "react";
import { code } from "@streamdown/code";
import { TextOnlyImage } from "@/media/agent-media";
import { ApprovalCard } from "./approval-card";
import { ToolRow } from "./tool-row";

const streamdownPlugins = { code };
/** Until agent media is wired: an image in agent text renders as text, never loads. */
const textImageOnly = { img: TextOnlyImage };

const INTERRUPTED_BY_USER = "Interrupted";
const INTERRUPTED_BY_RESTART = "Interrupted — the app restarted";

function ReasoningPart({ text, streaming }: { text: string; streaming: boolean }) {
  // Frozen at mount: AI Elements auto-closes only while defaultOpen is true,
  // so a block that streamed live collapses once, and a historical one starts closed.
  const [openAtMount] = useState(streaming);
  return (
    <div data-testid="reasoning">
      <Reasoning isStreaming={streaming} defaultOpen={openAtMount}>
        <ReasoningTrigger />
        <ReasoningContent>{text}</ReasoningContent>
      </Reasoning>
    </div>
  );
}

function Part({
  threadId,
  part,
  streaming,
  agentLabel,
  turnState,
}: {
  threadId: string;
  part: PartView;
  streaming: boolean;
  agentLabel: string;
  turnState: TurnState;
}) {
  switch (part.kind) {
    case "text":
      return <MessageResponse plugins={streamdownPlugins} components={textImageOnly}>{part.text}</MessageResponse>;
    case "reasoning":
      return <ReasoningPart text={part.text} streaming={streaming} />;
    case "tool":
      return <ToolRow part={part} />;
    case "approval":
      return <ApprovalCard threadId={threadId} part={part} agentLabel={agentLabel} turnState={turnState} />;
    case "notice":
      return (
        <div data-testid="turn-notice" className="text-sm text-text-muted">
          {part.text}
        </div>
      );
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
    case "notice":
      return `notice:${part.seq}`;
  }
};

export function Turn({
  threadId,
  turn,
  agentLabel,
}: {
  threadId: string;
  turn: TurnView;
  agentLabel: string;
}) {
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
              agentLabel={agentLabel}
              turnState={turn.state}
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
