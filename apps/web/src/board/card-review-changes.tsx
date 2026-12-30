import { type BoardCard, commentsWord, lineCommentsText } from "@aftermath/contracts";
import { type ReactNode, useEffect, useState } from "react";
import { clearDrafts, draftsNotSent, useDrafts, useDraftsUnsent, useWriting } from "@/comments/drafts";
import { DeleteComments } from "@/comments/composer-comments";
import { CommentCount, CommentedDiff, CommentsOf } from "@/comments/line-notes";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { moveCard } from "@/data/board";
import { useDiff } from "@/data/diff";
import { send } from "@/data/store";
import { cn } from "@/lib/utils";
import { mayHaveDiff } from "@/review/file-diff";
import { Counts, PathText } from "@/scm/git-diff-head";

/*
 * The owner's own review in the card drawer: the card's whole change, a comment on any line, then
 * either Approve (it goes on to the merge) or the comments back to the card's agent (its thread's
 * next message, which puts the card in progress again).
 */

/** Files opened from the start: enough to begin reading, not a wall. */
const OPEN_FILES = 3;

export function CardReviewChanges({ card, threadId, projectId, agent, visible, empty }: { card: BoardCard; threadId: string; projectId: string; agent: string; visible: boolean; /** In place of the files while there is no change. */ empty: ReactNode }) {
  // Moved in the board's list, not here: a card under review by an agent waits for that first.
  const mine = card.column === "review" && card.badge !== "reviewing" && card.badge !== "running" && card.badge !== "queued";
  return (
    <CommentsOf threadId={threadId}>
      <div data-testid="drawer-changes" className="flex flex-col gap-3.5">
        {mine ? <Ready cardId={card.id} threadId={threadId} /> : null}
        <Files threadId={threadId} projectId={projectId} visible={visible} empty={empty} />
        {mine ? <SendBack threadId={threadId} agent={agent} /> : null}
      </div>
    </CommentsOf>
  );
}

const BOX = "flex items-center gap-3 rounded-card border border-sidebar-line bg-surface";

function Ready({ cardId, threadId }: { cardId: string; threadId: string }) {
  const [busy, setBusy] = useState(false);
  const comments = useDrafts(threadId).length;
  return (
    <div data-testid="drawer-ready" className={cn(BOX, "py-2.5 pr-2.5 pl-3.5")}>
      <Icon name="review" size="md" aria-hidden className="shrink-0 text-text-muted" />
      <div className="min-w-0 flex-1">
        <p className="text-ui-base font-semibold text-text">Ready for your review</p>
        <p className="text-ui-sm text-text-muted">Comment on any line, then send it back.</p>
      </div>
      <Button
        type="button"
        variant={comments === 0 ? "primary" : "chip"}
        size="compact"
        data-testid="drawer-approve"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void moveCard(cardId, "done", 0).finally(() => setBusy(false));
        }}
      >
        Approve
      </Button>
    </div>
  );
}

function Files({ threadId, projectId, visible, empty }: { threadId: string; projectId: string; visible: boolean; empty: ReactNode }) {
  const { result, want } = useDiff(threadId, projectId, visible, true);
  /** The files whose fold the owner turned over. */
  const [turned, setTurned] = useState<ReadonlySet<string>>(() => new Set());
  const files = result?.state === "ok" ? result.files : [];
  const open = files.filter((f, i) => i < OPEN_FILES !== turned.has(f.path));
  const key = JSON.stringify(visible ? open.filter(mayHaveDiff).map((f) => f.path) : []);
  useEffect(() => {
    const paths = JSON.parse(key) as string[];
    for (const p of paths) want(p, true);
    return () => {
      for (const p of paths) want(p, false);
    };
  }, [key, want]);
  if (result === null) return visible ? <Spinner className="mx-auto my-4 text-text-muted" /> : null;
  if (files.length === 0) return empty;
  return files.map((f) => {
    const shown = open.includes(f);
    return (
      <section key={f.path} data-testid="drawer-changes-file" data-path={f.path} className="overflow-hidden rounded-card border border-sidebar-line bg-bg">
        <button
          type="button"
          aria-expanded={shown}
          className="flex h-9.5 w-full items-center gap-2 px-3 text-left font-mono text-ui-sm text-text -outline-offset-2"
          onClick={() => setTurned((s) => (s.has(f.path) ? new Set([...s].filter((p) => p !== f.path)) : new Set(s).add(f.path)))}
        >
          <Icon name={shown ? "chevronDown" : "chevronRight"} size="sm" aria-hidden className="shrink-0 text-text-muted" />
          <PathText path={f.path} className="flex-1" />
          <CommentCount path={f.path} />
          <Counts additions={f.additions} deletions={f.deletions} />
        </button>
        {shown ? <CommentedDiff file={f} diffStyle="unified" signs /> : null}
      </section>
    );
  });
}

function SendBack({ threadId, agent }: { threadId: string; agent: string }) {
  const drafts = useDrafts(threadId);
  const failed = useDraftsUnsent(threadId);
  const writing = useWriting(threadId) !== null;
  const [asking, setAsking] = useState(false);
  if (drafts.length === 0) return null;
  const back = async () => {
    clearDrafts(threadId);
    if (!(await send(threadId, lineCommentsText(drafts, "")))) draftsNotSent(threadId, drafts);
  };
  return (
    <div data-testid="drawer-send-back" className={cn(BOX, "sticky bottom-4 z-10 gap-2 border-control-ring py-2 pr-2 pl-3.5 text-ui-base text-text")}>
      <Icon name={failed === null ? "lineComment" : "warning"} size="sm" aria-hidden className={cn("shrink-0", failed === null ? "text-text-muted" : "text-warn")} />
      <span className="flex-1">{failed === null ? commentsWord(drafts.length) : `Not sent. Your ${drafts.length === 1 ? "comment is" : `${commentsWord(drafts.length)} are`} kept here.`}</span>
      <Button type="button" variant="quiet" size="compact" onClick={() => setAsking(true)}>
        Delete
      </Button>
      <Button type="button" size="compact" data-testid="drawer-send-back-go" disabled={writing} title={writing ? "Finish the comment you are writing first" : undefined} onClick={() => void back()}>
        {failed === null ? `Send back to ${agent}` : "Try again"}
      </Button>
      <DeleteComments threadId={threadId} agent={agent} count={drafts.length} open={asking} onClose={() => setAsking(false)} />
    </div>
  );
}
