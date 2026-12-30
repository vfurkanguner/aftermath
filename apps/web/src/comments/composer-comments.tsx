import { commentsWord, type LineComment } from "@aftermath/contracts";
import { useState } from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { splitPath } from "@/scm/scm-view";
import { showInChanges } from "@/side/changes/open-changes";
import { clearDrafts, deleteDraft, useDrafts, useDraftsUnsent } from "./drafts";

/*
 * Comments on changed lines around the composer: the chip that says how many go with the next
 * message, the list behind it, the note when they could not be sent, and how the sent message
 * shows them.
 */

const linesText = (c: LineComment): string => (c.start === c.end ? `line ${c.start}` : `lines ${c.start} to ${c.end}`);
const nameOf = (c: LineComment): string => splitPath(c.path).name;

/** Comments never sent are lost for good: the last question before they go. */
export function DeleteComments({ threadId, agent, count, open, onClose }: { threadId: string; agent: string; count: number; open: boolean; onClose: () => void }) {
  return (
    <ConfirmDialog
      open={open}
      title={`Delete ${commentsWord(count)}?`}
      description={`${agent} has not seen ${count === 1 ? "it" : "them"} yet.`}
      confirmLabel="Delete"
      cancelLabel={count === 1 ? "Keep it" : "Keep them"}
      danger
      testId="line-comments-delete-confirm"
      onCancel={onClose}
      onConfirm={() => {
        onClose();
        clearDrafts(threadId);
      }}
    />
  );
}

export function CommentsChip({ threadId, agent, open, onOpen }: { threadId: string; agent: string; open: boolean; onOpen: (open: boolean) => void }) {
  const count = useDrafts(threadId).length;
  const [asking, setAsking] = useState(false);
  if (count === 0) return null;
  return (
    <div className="flex w-full px-3 pt-3">
      <span data-testid="composer-comments" data-count={count} className="inline-flex h-7.5 items-center rounded-md bg-s3-fill text-ui-base text-text">
        <button
          type="button"
          data-testid="composer-comments-open"
          aria-expanded={open}
          className="flex h-full items-center gap-1.5 rounded-l-md pr-1 pl-2.5 outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => onOpen(!open)}
        >
          <Icon name="lineComment" size="sm" aria-hidden className="text-text-muted" />
          {commentsWord(count)}
        </button>
        <Button type="button" variant="quiet" size="icon-xs" className="mr-0.5" data-testid="composer-comments-delete" aria-label="Delete all comments" title="Delete all" onClick={() => setAsking(true)}>
          <Icon name="close" size="sm" aria-hidden />
        </Button>
      </span>
      <DeleteComments threadId={threadId} agent={agent} count={count} open={asking} onClose={() => setAsking(false)} />
    </div>
  );
}

const CARD = "mb-2 overflow-hidden rounded-card border border-sidebar-line bg-surface";

export function CommentsAbove({ threadId, agent, open, onRetry }: { threadId: string; agent: string; open: boolean; onRetry: () => void }) {
  const drafts = useDrafts(threadId);
  const failed = useDraftsUnsent(threadId);
  const [asking, setAsking] = useState(false);
  if (drafts.length === 0) return null;
  return (
    <>
      {open ? (
        <section data-testid="composer-comments-list" aria-label="Comments" className={CARD}>
          <header className="flex h-8.5 items-center border-b border-sidebar-line pr-1.5 pl-3.5 text-ui-sm text-text-muted">
            <span className="flex-1">{drafts.length === 1 ? "Sent with your next message" : `${commentsWord(drafts.length)}, sent together`}</span>
            <Button type="button" variant="quiet" size="row" onClick={() => setAsking(true)}>
              Delete all
            </Button>
          </header>
          <ul className="flex max-h-60 flex-col divide-y divide-sidebar-line overflow-y-auto">
            {drafts.map((d) => (
              <li key={d.id} data-testid="composer-comments-row" className="flex h-10 shrink-0 items-center gap-2.5 pr-1.5 pl-3.5 text-ui-base text-text">
                <button type="button" title={d.text} className="flex h-full min-w-0 flex-1 items-center gap-2.5 text-left outline-offset-2" onClick={() => showInChanges(threadId, d.path)}>
                  <span className="min-w-0 flex-1 truncate">{d.text}</span>
                  <span className="max-w-1/2 shrink-0 truncate text-ui-sm text-text-muted">{`${nameOf(d)}, ${linesText(d)}`}</span>
                </button>
                <Button type="button" variant="quiet" size="icon-xs" aria-label="Delete comment" onClick={() => deleteDraft(threadId, d.id)}>
                  <Icon name="close" size="sm" aria-hidden />
                </Button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {failed !== null ? (
        <div data-testid="composer-comments-failed" role="alert" className={`${CARD} flex items-center gap-3 py-2.5 pr-2.5 pl-3.5`}>
          <Icon name="warning" size="md" aria-hidden className="shrink-0 text-warn" />
          <div className="min-w-0 flex-1">
            <p className="text-ui-base font-semibold text-text">{failed === "offline" ? "Not sent, no connection" : "Not sent"}</p>
            <p className="text-ui-sm text-text-muted">{`Your ${drafts.length === 1 ? "comment is" : `${commentsWord(drafts.length)} are`} kept here.`}</p>
          </div>
          <Button type="button" variant="chip" size="compact" data-testid="composer-comments-retry" onClick={onRetry}>
            Try again
          </Button>
        </div>
      ) : null}
      <DeleteComments threadId={threadId} agent={agent} count={drafts.length} open={asking} onClose={() => setAsking(false)} />
    </>
  );
}

/** A sent message's comments: where each is, then its words. Pressed, its file opens at the change. */
export function SentLineComments({ threadId, comments }: { threadId: string; comments: ReadonlyArray<LineComment> }) {
  const oneFile = comments.every((c) => c.path === comments[0]?.path);
  return (
    <ul data-testid="message-comments" className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
      {comments.map((c, i) => (
        <li key={i} className="contents">
          <button type="button" title={c.path} className="max-w-48 truncate text-left text-ui-sm leading-5.25 text-text-muted hover:text-text" onClick={() => showInChanges(threadId, c.path)}>
            {oneFile ? `${c.start === c.end ? "Line" : "Lines"} ${c.start}${c.start === c.end ? "" : `–${c.end}`}` : `${nameOf(c)}:${c.start}`}
          </button>
          <span className="break-words whitespace-pre-wrap">{c.text}</span>
        </li>
      ))}
    </ul>
  );
}
