import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Icon } from "@/components/ui/icon";
import { useThreadMeta } from "@/data/store";
import type { PeerAskedView } from "@/data/thread-view";
import { openThread } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { AgentPair, Exchange, useOpen } from "./consult-row";
import { announceReaderJump } from "./reveal";
import { useRowSize } from "./step-row";
import { ThreadToken } from "./token";
import { Fold } from "./turn-steps";

/*
 * The other end of `ConsultRow`: another chat asked about this one. One quiet line under the turn
 * that was last then; it opens to the question and the answer, its chat's name opens that chat.
 */

/** This many notes stay in view under a turn; the ones before them fold away. */
const SHOWN = 3;

function PeerAskedNote({ threadId, note }: { threadId: string; note: PeerAskedView }) {
  const from = useThreadMeta(note.threadId);
  const [open, setOpen] = useOpen(`asked:${threadId}:${note.seq}`);
  const size = useRowSize();
  const title = from?.title ?? note.title;
  const token = <ThreadToken title={title} agent={note.agent} />;
  return (
    <Collapsible open={open} onOpenChange={setOpen} data-rail="step" data-testid="peer-asked" className="not-prose flex w-full min-w-0 flex-col">
      <div className={cn("group/asked relative -mx-2 flex min-w-0 items-center rounded-lg px-2 text-ui-md text-text-muted transition-colors duration-(--motion-fast) hover:bg-s3-fill", size)}>
        <AgentPair from={note.agent} to={note.answeredBy} />
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="shrink-0">Asked by</span>
          {from === undefined ? (
            <span data-testid="peer-asked-from" className="flex min-w-0">
              {token}
            </span>
          ) : (
            <button
              type="button"
              data-testid="peer-asked-from"
              aria-label={`Open ${title}`}
              // Above the trigger, which covers the whole row.
              className="relative z-10 flex min-w-0 rounded-md outline-none transition-opacity duration-(--motion-fast) hover:opacity-80 focus-visible:ring-1 focus-visible:ring-ring"
              onClick={() => openThread(from.id, from.projectId)}
            >
              {token}
            </button>
          )}
          <CollapsibleTrigger
            data-testid="peer-asked-toggle"
            aria-label={`Question from ${title}`}
            onClick={(e) => announceReaderJump(e.currentTarget)}
            className="flex min-w-0 flex-1 shrink-[999] items-center gap-1.5 text-left outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-1 focus-visible:after:ring-ring focus-visible:after:ring-inset"
          >
            {open ? null : <span className="min-w-0 truncate">{note.question}</span>}
            <Icon
              name="chevronRight"
              size="auto"
              aria-hidden
              className={cn("size-3 shrink-0 transition-[rotate,opacity] duration-(--motion-fast) group-hover/asked:opacity-100 group-focus-within/asked:opacity-100", open ? "rotate-90" : "opacity-0")}
            />
          </CollapsibleTrigger>
        </span>
      </div>
      <CollapsibleContent>
        <Exchange
          asked={{ agent: note.answeredBy, question: note.question, answer: note.answer, partial: note.incomplete !== undefined }}
          from={note.agent}
          scopeId={`asked:${threadId}:${note.seq}`}
          why={note.incomplete}
        />
      </CollapsibleContent>
    </Collapsible>
  );
}

export function PeerAskedNotes({ threadId, asked }: { threadId: string; asked: readonly PeerAskedView[] }) {
  const earlier = asked.slice(0, -SHOWN);
  const draw = (notes: readonly PeerAskedView[]) => notes.map((n) => <PeerAskedNote key={n.seq} threadId={threadId} note={n} />);
  return (
    <div data-testid="peer-asked-notes" className="flex min-w-0 flex-col">
      {earlier.length === 0 ? null : (
        <Fold id={`asked:${threadId}:${asked[0]!.seq}`} testId="peer-asked-earlier" label={`${earlier.length} earlier ${earlier.length === 1 ? "question" : "questions"}`}>
          {draw(earlier)}
        </Fold>
      )}
      {draw(asked.slice(-SHOWN))}
    </div>
  );
}
