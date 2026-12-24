import { type FormEvent, type KeyboardEvent, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ThreadConversation } from "@/chat/chat-area";
import { PendingApprovals } from "@/chat/pending-approvals";
import { getQuote, setQuote, useQuote, withQuote } from "@/chat/quote";
import { QuoteRow } from "@/chat/quote-menu";
import { ThreadEmpty } from "@/chat/thread-empty";
import { SubagentPage } from "@/chat/turn";
import { interrupt, queueMessage, send, useAgents, useThreadMeta } from "@/data/store";
import type { SideThreadRef } from "../side-tabs-store";

/** A sub-thread beside its parent: what it did, live, and a small place to write to it. */
export function SideThread({ thread: ref }: { thread: SideThreadRef }) {
  return (
    <div data-testid="side-thread" data-thread-id={ref.threadId} className="@container/panel flex h-full min-h-0 flex-col">
      {ref.toolCallId === undefined ? <OwnThread threadId={ref.threadId} /> : <SubagentPage threadId={ref.threadId} toolCallId={ref.toolCallId} />}
    </div>
  );
}

function OwnThread({ threadId }: { threadId: string }) {
  const thread = useThreadMeta(threadId);
  const agents = useAgents();
  if (thread === undefined) return <p className="m-auto text-ui-base text-text-muted">This thread is gone.</p>;
  const agentLabel = agents.find((a) => a.id === thread.agent)?.label ?? "The agent";
  const running = thread.status !== "idle";
  return (
    <div
      tabIndex={-1}
      className="flex min-h-0 flex-1 flex-col outline-none"
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !running || e.defaultPrevented || e.repeat || e.nativeEvent.isComposing) return;
        if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;
        e.preventDefault();
        void interrupt(threadId);
      }}
    >
      <ThreadConversation threadId={threadId} visible agentLabel={agentLabel} empty={thread.lastSeq === 0 ? <ThreadEmpty branch={thread.worktree?.branch ?? null} /> : null} composerHidden={false} />
      <div className="flex flex-col px-4 pb-4">
        <PendingApprovals threadId={threadId} agentLabel={agentLabel} />
        {thread.move === undefined ? <SmallComposer threadId={threadId} running={running} /> : null}
      </div>
    </div>
  );
}

function SmallComposer({ threadId, running }: { threadId: string; running: boolean }) {
  const [text, setText] = useState("");
  const quote = useQuote(threadId);
  const submit = async (e?: FormEvent): Promise<void> => {
    e?.preventDefault();
    const body = text.trim();
    if (body === "") return;
    const quoted = body.startsWith("/") ? null : getQuote(threadId);
    setText("");
    if (quoted !== null) setQuote(threadId, null);
    const sent = quoted === null ? body : withQuote(quoted, body);
    if (await (running ? queueMessage(threadId, sent) : send(threadId, sent))) return;
    // Not sent: the words come back, unless new ones were typed meanwhile.
    setText((t) => (t === "" ? body : t));
    if (quoted !== null) setQuote(threadId, quoted);
  };
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    void submit();
  };
  return (
    <form onSubmit={(e) => void submit(e)} className="rounded-card border border-control-ring bg-bg focus-within:border-text-muted">
      {quote === null ? null : <QuoteRow threadId={threadId} quote={quote} />}
      <div className="flex items-end gap-2 py-1.5 pr-1.5 pl-3.5">
        <textarea
          data-testid="side-thread-input"
          aria-label="Message this thread"
          placeholder="Message this thread"
          rows={1}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          className="field-sizing-content max-h-40 min-w-0 flex-1 resize-none self-center bg-transparent py-1 text-ui-md text-text outline-none placeholder:text-text-muted"
        />
        <Button type="submit" variant="chip" size="icon-sm" data-testid="side-thread-send" aria-label={running ? "Queue message" : "Send"} title={running ? "Queue message" : "Send"} disabled={text.trim() === ""}>
          <Icon name="enter" size="sm" aria-hidden />
        </Button>
      </div>
    </form>
  );
}
