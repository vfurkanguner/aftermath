import { commentAnchor, commentPlace, type DiffFile, LINE_COMMENT_MAX, type LineComment, lineCommentsText } from "@aftermath/contracts";
import type { SelectedLineRange } from "@pierre/diffs";
import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { send, useAgents, useThreadMeta } from "@/data/store";
import { useThreadLease, useThreadSelector } from "@/data/use-thread";
import type { ThreadView } from "@/data/thread-view";
import { cn } from "@/lib/utils";
import { type DiffComments, type DiffStyle, FileDiffBody } from "@/review/file-diff";
import { cancelWriting, changeDraft, changeWriting, type Draft, deleteDraft, saveWriting, startWriting, useDrafts, useWriting, type Writing } from "./drafts";
import { type SentComment, sentComments } from "./sent-comments";

/*
 * A thread's comments under the lines of its diff: the ones waiting to be sent (to change or
 * delete), the ones the agent was sent with what became of each, and the box a new one is written
 * in. `CommentsOf` holds a thread's comments for the diffs inside it; `CommentedDiff` is a file's
 * diff with them, and with a "+" on each line's number to write one.
 */

interface Thread {
  readonly threadId: string;
  readonly agent: string;
  readonly drafts: ReadonlyArray<Draft>;
  readonly sent: ReadonlyArray<SentComment>;
  readonly writing: Writing | null;
}
const Comments = createContext<Thread | null>(null);

/** The repository the files inside are in, of a thread that changed several: their comments say so. */
export const CommentRepo = createContext<string | null>(null);
const pathIn = (repo: string | null, path: string): string => (repo === null ? path : `${repo}/${path}`);

const NO_QUEUE: ReadonlyArray<never> = [];
const same = (a: ReadonlyArray<SentComment>, b: ReadonlyArray<SentComment>): boolean => a.length === b.length && JSON.stringify(a) === JSON.stringify(b);

export function CommentsOf({ threadId, children }: { threadId: string; children: ReactNode }) {
  const drafts = useDrafts(threadId);
  const writing = useWriting(threadId);
  const meta = useThreadMeta(threadId);
  const queue = meta?.queue ?? NO_QUEUE;
  const agents = useAgents();
  const agent = agents.find((a) => a.id === meta?.agent)?.label ?? "The agent";
  useThreadLease(threadId);
  const sent = useThreadSelector(
    threadId,
    useCallback((view: ThreadView) => sentComments(view.turns, queue), [queue]),
    same,
  );
  const value = useMemo(() => ({ threadId, agent, drafts, sent, writing }), [threadId, agent, drafts, sent, writing]);
  return <Comments.Provider value={value}>{children}</Comments.Provider>;
}

type Note = { readonly kind: "draft"; readonly draft: Draft; readonly now: LineComment | null } | { readonly kind: "sent"; readonly comment: SentComment } | { readonly kind: "writing"; readonly writing: Writing };

const NO_DRAFTS: ReadonlyArray<Draft> = [];
const NO_SENT: ReadonlyArray<SentComment> = [];

export function CommentedDiff({ file, diffStyle, signs = false }: { file: DiffFile; diffStyle: DiffStyle; signs?: boolean }) {
  const thread = useContext(Comments);
  const path = pathIn(useContext(CommentRepo), file.path);
  const { patch } = file;
  const drafts = thread?.drafts ?? NO_DRAFTS;
  const sent = thread?.sent ?? NO_SENT;
  const writing = thread?.writing?.path === path ? thread.writing : null;
  // Where the box is, not what is typed in it: typing never draws the diff again.
  const spot = writing === null ? null : JSON.stringify([writing.side, writing.start, writing.end, writing.id]);
  const annotations = useMemo(() => {
    if (patch === null) return [];
    const lines = new Map<string, { side: "additions" | "deletions"; lineNumber: number; metadata: Note[] }>();
    const add = (side: LineComment["side"], line: number, note: Note): void => {
      const key = `${side}:${line}`;
      const at = lines.get(key) ?? { side: side === "old" ? "deletions" : "additions", lineNumber: line, metadata: [] };
      at.metadata.push(note);
      lines.set(key, at);
    };
    for (const comment of sent) {
      const at = comment.path === path ? commentAnchor(patch, comment) : null;
      if (at !== null) add(comment.side, at.line, { kind: "sent", comment });
    }
    for (const draft of drafts) {
      const at = draft.path === path && draft.id !== writing?.id ? commentAnchor(patch, draft) : null;
      if (at === null) continue;
      const end = { line: at.line, side: draft.side === "old" ? "deletions" : "additions" } as const;
      const now = at.changed ? commentPlace(patch, end, end) : null;
      add(draft.side, at.line, { kind: "draft", draft, now: now === null ? null : { ...draft, ...now } });
    }
    if (writing !== null) {
      const at = commentAnchor(patch, writing);
      if (at !== null) add(writing.side, at.line, { kind: "writing", writing });
    }
    return [...lines.values()];
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `spot` stands for `writing`
  }, [patch, path, sent, drafts, spot]);
  const threadId = thread?.threadId;
  const comments = useMemo((): DiffComments | undefined => {
    if (threadId === undefined || patch === null) return undefined;
    const [side, start, end] = spot === null ? [] : (JSON.parse(spot) as [LineComment["side"], number, number]);
    const lines = side === "old" ? "deletions" : "additions";
    return {
      annotations,
      selected: start === undefined || end === undefined ? null : { start, end, side: lines, endSide: lines },
      render: (notes) => <LineNotes notes={notes as ReadonlyArray<Note>} />,
      onAdd: (r: SelectedLineRange) => {
        const from = r.side ?? "additions";
        const at = commentPlace(patch, { line: r.start, side: from }, { line: r.end, side: r.endSide ?? from });
        if (at !== null) startWriting(threadId, { id: null, path, ...at, text: "" });
      },
    };
  }, [threadId, patch, path, annotations, spot]);
  return <FileDiffBody file={file} diffStyle={diffStyle} signs={signs} {...(comments === undefined ? {} : { comments })} />;
}

function LineNotes({ notes }: { notes: ReadonlyArray<Note> }) {
  const thread = useContext(Comments);
  if (thread === null) return null;
  const { threadId } = thread;
  return (
    <div className="flex max-w-140 flex-col gap-1.5 px-3 py-2 font-sans text-ui-base leading-5 text-text">
      {notes.map((n) =>
        n.kind === "writing" ? (
          <WritingBox key="writing" threadId={threadId} at={n.writing} />
        ) : n.kind === "draft" ? (
          <DraftNote key={n.draft.id} threadId={threadId} draft={n.draft} now={n.now} />
        ) : (
          <SentNote key={n.comment.id} threadId={threadId} agent={thread.agent} comment={n.comment} />
        ),
      )}
    </div>
  );
}

const NOTE = "rounded-card border border-sidebar-line bg-surface px-3 py-2";

function WritingBox({ threadId, at }: { threadId: string; at: Writing }) {
  const text = useWriting(threadId)?.text ?? "";
  const empty = text.trim() === "";
  return (
    <div data-testid="line-comment-editor" className={cn(NOTE, "border-control-ring")}>
      {at.start === at.end ? null : <p className="mb-1 text-ui-sm text-text-muted">{`Lines ${at.start} to ${at.end}`}</p>}
      <textarea
        autoFocus
        rows={2}
        maxLength={LINE_COMMENT_MAX}
        value={text}
        aria-label={`Comment on line ${at.end}`}
        placeholder="What should change here?"
        data-testid="line-comment-input"
        className="field-sizing-content block max-h-60 min-h-10 w-full resize-none bg-transparent text-text outline-none placeholder:text-text-muted"
        onChange={(e) => changeWriting(threadId, e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape") cancelWriting(threadId);
          else if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !empty) saveWriting(threadId);
          else return;
          e.preventDefault();
        }}
      />
      <div className="mt-2 flex justify-end gap-1.5">
        <Button type="button" variant="quiet" size="row" data-testid="line-comment-cancel" onClick={() => cancelWriting(threadId)}>
          Cancel
        </Button>
        <Button type="button" size="row" data-testid="line-comment-save" title="⌘↩" disabled={empty} onClick={() => saveWriting(threadId)}>
          {at.id === null ? "Add comment" : "Save"}
        </Button>
      </div>
    </div>
  );
}

const Words = ({ text }: { text: string }) => <p className="min-w-0 flex-1 break-words whitespace-pre-wrap">{text}</p>;

function DraftNote({ threadId, draft, now }: { threadId: string; draft: Draft; now: LineComment | null }) {
  const remove = () => deleteDraft(threadId, draft.id);
  return (
    <div data-testid="line-comment" data-state={now === null ? "draft" : "changed"} className={cn(NOTE, "group/note")}>
      {now === null ? null : (
        <p className="mb-1 flex items-center gap-1.5 text-ui-sm text-text-muted">
          <Icon name="history" size="sm" aria-hidden />
          This line changed after you wrote this
        </p>
      )}
      <div className="flex items-start gap-1">
        <Words text={draft.text} />
        <span className="-my-0.5 -mr-1.5 flex shrink-0 opacity-0 transition-opacity group-focus-within/note:opacity-100 group-hover/note:opacity-100 pointer-coarse:opacity-100">
          <Button type="button" variant="quiet" size="icon-xs" aria-label="Edit comment" data-testid="line-comment-edit" onClick={() => startWriting(threadId, draft)}>
            <Icon name="edit" size="sm" />
          </Button>
          {now === null ? (
            <Button type="button" variant="quiet" size="icon-xs" aria-label="Delete comment" data-testid="line-comment-delete" onClick={remove}>
              <Icon name="delete" size="sm" />
            </Button>
          ) : null}
        </span>
      </div>
      {now === null ? null : (
        <>
          <pre className="mt-2 overflow-x-auto rounded-md bg-s3-fill px-2 py-1 font-mono text-ui-sm text-text-muted line-through">{draft.code}</pre>
          <div className="mt-2.5 flex gap-1.5">
            <Button type="button" variant="chip" size="row" data-testid="line-comment-keep" onClick={() => changeDraft(threadId, draft.id, now)}>
              Send it anyway
            </Button>
            <Button type="button" variant="quiet" size="row" data-testid="line-comment-delete" onClick={remove}>
              Delete
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

const STATE_LINE = "mt-1 flex items-start gap-1.5 text-ui-sm leading-4.5 text-text-muted [&>svg]:mt-0.5";

function SentNote({ threadId, agent, comment: c }: { threadId: string; agent: string; comment: SentComment }) {
  const [answered, setAnswered] = useState(false);
  const { path, side, start, end, code } = c;
  const answer = async (text: string) => {
    setAnswered(true);
    // A message of its own, on the same lines: it does not wait for the owner's other comments.
    if (!(await send(threadId, lineCommentsText([{ path, side, start, end, code, text }], "")))) setAnswered(false);
  };
  return (
    <div data-testid="line-comment" data-state={c.state} className={cn(NOTE, c.state === "question" && "border-control-ring")}>
      <Words text={c.text} />
      {c.state === "question" ? (
        <div className="mt-2.5 border-t border-sidebar-line pt-2.5">
          <p className="flex items-start gap-2">
            <Icon name="ask" size="sm" aria-hidden className="mt-0.75 shrink-0 text-status-waiting" />
            <span data-testid="line-comment-answer">{c.answer}</span>
          </p>
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {c.choices.map((choice, i) => (
              <Button key={choice} type="button" variant={i === 0 ? "primary" : "chip"} size="row" disabled={answered} data-testid="line-comment-choice" onClick={() => void answer(choice)}>
                {choice}
              </Button>
            ))}
            <Button type="button" variant="quiet" size="row" disabled={answered} data-testid="line-comment-reply" onClick={() => startWriting(threadId, { id: null, path, side, start, end, code, text: "" })}>
              Reply
            </Button>
          </div>
        </div>
      ) : c.state === "done" ? (
        <p className={STATE_LINE}>
          <Icon name="check" size="sm" aria-hidden className="shrink-0 text-ok" />
          <span data-testid="line-comment-answer">{c.answer}</span>
        </p>
      ) : (
        <p className={STATE_LINE}>
          {c.state === "working" ? <Spinner className="size-3" /> : <Icon name={c.state === "queued" ? "clock" : c.state === "next" ? "todo" : "check"} size="sm" aria-hidden className="shrink-0" />}
          {c.state === "working" ? `${agent} is on this one` : c.state === "queued" ? "Sent when this turn ends" : c.state === "next" ? "Next" : "Sent"}
        </p>
      )}
    </div>
  );
}

/** How many comments a file has; a check once the agent dealt with every one. */
export function CommentCount({ path: file }: { path: string }) {
  const path = pathIn(useContext(CommentRepo), file);
  const thread = useContext(Comments);
  const drafts = thread?.drafts.filter((d) => d.path === path).length ?? 0;
  const sent = thread?.sent.filter((c) => c.path === path) ?? [];
  const count = drafts + sent.length;
  if (count === 0) return null;
  const done = drafts === 0 && sent.every((c) => c.state === "done");
  const words = done ? "Every comment is answered" : `${count} comment${count === 1 ? "" : "s"}`;
  return (
    <span data-testid="changes-comments" data-done={done || undefined} title={words} className="flex shrink-0 items-center gap-1 text-ui-sm text-text-muted tabular-nums">
      <Icon name={done ? "done" : "lineComment"} size="sm" role="img" aria-label={words} className={done ? "text-ok" : undefined} />
      {done ? null : <span aria-hidden="true">{count}</span>}
    </span>
  );
}
