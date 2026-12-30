import { type AgentId, lineCommentsOf, pagePicksOf, type QueuedMessage } from "@aftermath/contracts";
import { useEffect, useMemo, useState } from "react";
import { SentLineComments } from "@/comments/composer-comments";
import { Message, MessageContent } from "@/components/ai-elements/message";
import { Icon } from "@/components/ui/icon";
import { useThreadMeta } from "@/data/store";
import type { TurnView } from "@/data/thread-view";
import { trimmedTurns } from "@/data/use-thread";
import { cn } from "@/lib/utils";
import { SentPicks } from "@/picks/picks-view";
import { fileIconOf } from "./attachment-kind";
import { StoredThumb } from "./attachment-thumb";
import { arrivedOf, inQueue, type Leaving, settleLeaving, useLeaving } from "./leaving";
import { LeavingFailed } from "./leaving-failed";
import { useMachines } from "./move-targets";
import { reachingWords } from "./moves";
import { splitQuote } from "./quote";
import { useWaking } from "./thread-place";
import { TurnRunning } from "./turn-chrome";

const THINKING = "Thinking";
/** Past this the machine is not simply answering: it is waking, or hard to reach. */
const SLOW_MS = 10_000;
const NO_QUEUE: ReadonlyArray<QueuedMessage> = [];

/**
 * Messages on their way to the thread's machine, under its last turn; those for the queue, and all
 * while that machine wakes, show there.
 * `turns`: the ones the list shows, not the newest there are: one that went before its turn is drawn
 * would leave the chat shorter for a moment, and the view jumps up.
 */
export function LeavingMessages({ threadId, turns }: { threadId: string; turns: ReadonlyArray<TurnView> }) {
  const messages = useLeaving(threadId);
  // Known before the first one is: it never shows here for a moment on its way to the queue.
  const waking = useWaking(threadId) !== null;
  return messages.length === 0 ? null : <OnTheirWay threadId={threadId} waking={waking} messages={messages} turns={turns} />;
}

function OnTheirWay({ threadId, waking, messages, turns }: { threadId: string; waking: boolean; messages: ReadonlyArray<Leaving>; turns: ReadonlyArray<TurnView> }) {
  const meta = useThreadMeta(threadId);
  const queue = meta?.queue ?? NO_QUEUE;
  // `turnsBefore` counts the turns a trimmed view lacks too.
  const arrived = useMemo(() => arrivedOf(messages, [...Array<string>(trimmedTurns(threadId)).fill(""), ...turns.map((t) => t.userText)], queue), [threadId, messages, turns, queue]);
  useEffect(() => {
    if (arrived.length > 0) settleLeaving(threadId, arrived);
  }, [threadId, arrived]);
  const shown = messages.filter((m) => !inQueue(m, waking) && !arrived.some((a) => a.id === m.id));
  const last = shown.findLast((m) => m.failed === undefined);
  if (shown.length === 0) return null;
  // Spaced as turns are (the list's 40 px, its own 20): a message that becomes its turn does not move.
  return (
    <div className={cn("flex flex-col gap-5", turns.length > 0 && "pt-2 in-data-[testid=side-thread]:pt-5")}>
      {shown.map((m, i) => (
        <div key={m.id} className={cn(i > 0 && "pt-5")}>
          <LeavingMessage threadId={threadId} message={m} />
        </div>
      ))}
      {last === undefined || meta === undefined || turns.at(-1)?.state === "running" ? null : <Thinking key={last.id} id={last.id} agent={meta.agent} hostId={meta.move?.peer?.hostId ?? null} />}
    </div>
  );
}

/** The agent's live line, as its turn shows it once the message is there. */
function Thinking({ id, agent, hostId }: { id: string; agent: AgentId; hostId: string | null }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(timer);
  }, []);
  const machine = useMachines(slow)?.find((m) => m.id === hostId);
  return <TurnRunning turnId={id} agent={agent} label={slow ? reachingWords(machine) : THINKING} />;
}

function LeavingMessage({ threadId, message }: { threadId: string; message: Leaving }) {
  // As its turn will show it: what was selected on a page (its pictures not again with the files), and comments on lines.
  const picked = pagePicksOf(message.text);
  const commented = lineCommentsOf(message.text);
  const { quote, text } = splitQuote(commented?.text ?? picked?.text ?? message.text);
  const pictures = new Set(picked?.picks.map((p) => (p.image ?? 0) - 1));
  const files = message.attachments.filter((_, i) => !pictures.has(i));
  return (
    <div data-testid="message-leaving" className="flex flex-col items-end gap-1">
      <Message from="user" className="w-fit max-w-[72%]">
        <MessageContent className="group-[.is-user]:rounded-xl group-[.is-user]:bg-s3-fill group-[.is-user]:px-3.5 group-[.is-user]:py-2.5 group-[.is-user]:leading-5.25">
          {picked === null ? null : <SentPicks picks={picked.picks} attachments={message.attachments} />}
          {files.length === 0 ? null : (
            <div className="mb-2 flex flex-wrap gap-2">
              {files.map((a) => (
                <LeavingFile key={a.id} file={a} />
              ))}
            </div>
          )}
          {commented === null ? null : <SentLineComments threadId={threadId} comments={commented.comments} />}
          {quote === null ? null : (
            <span className="flex items-start gap-2 text-ui-base text-text-muted">
              <Icon name="reply" size="sm" aria-hidden className="mt-0.5" />
              <span className="line-clamp-2 min-w-0">{quote}</span>
            </span>
          )}
          {text === "" ? null : <span className="whitespace-pre-wrap break-words">{text}</span>}
        </MessageContent>
      </Message>
      {message.failed === undefined ? null : (
        <div role="alert" data-testid="message-not-sent" className="flex max-w-[72%] items-center gap-1 text-ui-sm text-danger-text">
          <span className="min-w-0 break-words">Not sent. {message.failed.reason}</span>
          <LeavingFailed threadId={threadId} message={message} />
        </div>
      )}
    </div>
  );
}

function LeavingFile({ file }: { file: Leaving["attachments"][number] }) {
  const name = (
    <span className="flex items-center gap-1.5 text-ui-base text-text-muted">
      <Icon name={file.kind === "image" ? "image" : file.kind === "video" ? "video" : fileIconOf(file.kind ?? "file", file.name)} size="sm" aria-hidden />
      <span className="max-w-60 truncate">{file.name}</span>
    </span>
  );
  return file.kind === "image" || file.kind === "video" ? (
    <StoredThumb kind={file.kind} attachmentId={file.id} name={file.name} testId="message-leaving-thumb" className="size-20 overflow-hidden rounded-md" fallback={name} />
  ) : (
    name
  );
}
