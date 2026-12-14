import type { AgentId, CardComment, CardDetail } from "@aftermath/contracts";
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { AgentMark } from "@/components/agent-mark";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import {
  AGENT_NAME,
  authorView,
  bodyParts,
  type CommentThread,
  commentThreads,
  commentsSummary,
  insertMention,
  matchMentions,
  type MentionOption,
  type MentionQuery,
  mentionAt,
  mentionOptions,
  shortSha,
} from "./comments-view";
import { relativeTime } from "./history-sections";

const COPY = {
  heading: "Comments",
  empty: "No comments yet",
  emptyHint: "Ask the agent something or leave a note for the team. Type @ to mention a person or an agent.",
  placeholder: "Comment, or @mention a person or an agent",
  replyPlaceholder: "Reply, or @mention a person or an agent",
  send: "Send comment",
  sendTitle: "Send (⌘↩)",
  reply: "Reply",
  replyingTo: "Replying to",
  cancelReply: "Cancel reply",
  mention: "Mention",
  mentions: "People and agents",
  picksUp: (agent: string) => `@${agent} picks it up on its next run`,
  mentionKind: { agent: "Agent", reviewer: "Reviewer", person: "Person" },
  commit: "Commit",
} as const;

/** Every minute, so "2 min ago" moves on while the tab is open. */
const useMinute = (): number => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  return now;
};

/** The agent's logo with its owner's avatar on its corner; a person's own avatar. */
function AuthorMark({ agent, person }: { readonly agent: AgentId | null; readonly person: string }) {
  if (agent === null) return <Avatar name={person} size="md" className="size-7" />;
  return (
    <span className="relative inline-flex size-7 shrink-0">
      <AgentMark kind={agent} className="size-7" />
      <Avatar name={person} size="xs" className="absolute -right-1 -bottom-1 size-4 ring-2 ring-surface" />
    </span>
  );
}

function CommentBody({ body }: { readonly body: string }) {
  return (
    <p className="m-0 text-ui-base break-words whitespace-pre-wrap text-text">
      {bodyParts(body).map((p, i) =>
        p.mention ? (
          <span key={i} data-testid="comment-mention" className="rounded-sm bg-tint/15 px-0.5 text-tint">
            {p.text}
          </span>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </p>
  );
}

function CommentRow({
  comment,
  ownerName,
  now,
  onReply,
}: {
  readonly comment: CardComment;
  readonly ownerName: string;
  readonly now: number;
  readonly onReply: (() => void) | null;
}) {
  const who = authorView(comment.author, ownerName);
  return (
    <article data-testid="card-comment" data-comment-id={comment.id} data-author={comment.author.kind} className="flex gap-3">
      <AuthorMark agent={who.agent} person={who.person} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <header className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-ui-base font-medium text-text">{who.name}</span>
          {who.tags.length > 0 ? (
            <span data-testid="comment-role" className="inline-flex gap-1">
              {who.tags.map((t) => (
                <span key={t} className="inline-flex h-4.5 items-center rounded-sm bg-surface-2 px-1.5 text-ui-xs text-text-muted">
                  {t}
                </span>
              ))}
            </span>
          ) : null}
          <time dateTime={comment.at} className="text-ui-sm text-text-muted tabular-nums">
            {relativeTime(comment.at, now)}
          </time>
        </header>
        <CommentBody body={comment.body} />
        {comment.commit !== null ? (
          <span
            data-testid="comment-commit"
            title={comment.commit.sha}
            className="inline-flex h-6 max-w-full items-center gap-1.5 self-start rounded-md bg-surface-2 px-2 text-ui-sm text-text-muted"
          >
            <Icon name="branch" size="sm" aria-hidden="true" />
            <span className="sr-only">{COPY.commit}</span>
            <span className="font-mono text-ui-xs">{shortSha(comment.commit.sha)}</span>
            {comment.commit.subject !== null ? <span className="min-w-0 truncate">{comment.commit.subject}</span> : null}
          </span>
        ) : null}
        {onReply !== null ? (
          <div className="mt-0.5 flex gap-3">
            <Button variant="ghost" size="xs" data-testid="comment-reply" className="font-normal text-text-muted" onClick={onReply}>
              <Icon name="reply" size="sm" aria-hidden="true" />
              {COPY.reply}
            </Button>
          </div>
        ) : null}
      </div>
    </article>
  );
}

function ThreadView({
  thread,
  ownerName,
  now,
  onReply,
}: {
  readonly thread: CommentThread;
  readonly ownerName: string;
  readonly now: number;
  readonly onReply: (c: CardComment) => void;
}) {
  return (
    <li data-testid="comment-thread" className="flex flex-col gap-4">
      <CommentRow comment={thread.comment} ownerName={ownerName} now={now} onReply={() => onReply(thread.comment)} />
      {thread.replies.length > 0 ? (
        <ol data-testid="comment-replies" className="m-0 flex list-none flex-col gap-4 p-0 pl-10">
          {thread.replies.map((r) => (
            <li key={r.id}>
              <CommentRow comment={r} ownerName={ownerName} now={now} onReply={null} />
            </li>
          ))}
        </ol>
      ) : null}
    </li>
  );
}

function MentionMenu({
  id,
  items,
  active,
  onChoose,
  onHover,
}: {
  readonly id: string;
  readonly items: ReadonlyArray<MentionOption>;
  readonly active: number;
  readonly onChoose: (m: MentionOption) => void;
  readonly onHover: (i: number) => void;
}) {
  return (
    <div
      id={id}
      role="listbox"
      aria-label={COPY.mentions}
      data-testid="comment-mention-menu"
      className="absolute bottom-full left-0 z-20 mb-2 flex max-h-60 w-64 max-w-full flex-col overflow-y-auto rounded-lg border border-border bg-surface p-1 shadow-lg"
    >
      {items.map((m, i) => (
        <div
          key={`${m.kind}:${m.handle}`}
          id={`${id}-${i}`}
          role="option"
          aria-selected={i === active}
          data-testid="comment-mention-option"
          data-kind={m.kind}
          className={cn(
            "flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-ui-base",
            i === active ? "bg-surface-2 text-text" : "text-text-muted",
          )}
          onMouseEnter={() => onHover(i)}
          onMouseDown={(e) => {
            e.preventDefault();
            onChoose(m);
          }}
        >
          {m.kind === "person" ? <Avatar name={m.label} size="xs" /> : <AgentMark kind="claude" className="size-5" />}
          <span className="min-w-0 flex-1 truncate">{m.label}</span>
          <span className="text-ui-xs text-text-muted">{COPY.mentionKind[m.kind]}</span>
        </div>
      ))}
    </div>
  );
}

/** Posts a comment (`parentId`: the comment it answers): the card's fresh detail, or the copy to show. */
export type PostComment = (
  body: string,
  parentId: string | null,
) => Promise<{ readonly detail: CardDetail } | { readonly error: string }>;

export interface CommentsSectionProps {
  readonly post: PostComment;
  readonly agent: AgentId;
  readonly comments: ReadonlyArray<CardComment>;
  /** The host owner's name ("Owner" when this window cannot know it): their comments and "for <owner>". */
  readonly ownerName: string;
  /** Who is writing in the composer (its avatar). */
  readonly viewerName: string;
  /** The card's fresh detail after a post. */
  readonly onDetail: (d: CardDetail) => void;
}

/**
 * The card drawer's Comments tab (UI v2, Goal 4; `docs/design/ui-v2/CardDrawer.dc.html`,
 * tab="comments"): threads of comments by people and agents (an agent's with its logo, its owner's
 * avatar and its role chips; a commit it attached), replies under their top comment, and the
 * composer pinned at the bottom of the tab. `@` opens the people and agents to mention; ⌘↩ sends.
 */
export function CommentsSection({ post, agent, comments, ownerName, viewerName, onDetail }: CommentsSectionProps) {
  const now = useMinute();
  const menuId = useId();
  const textRef = useRef<HTMLTextAreaElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const [text, setText] = useState("");
  const [replyTo, setReplyTo] = useState<CardComment | null>(null);
  const [mention, setMention] = useState<(MentionQuery & { active: number }) | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const threads = useMemo(() => commentThreads(comments), [comments]);
  const options = useMemo(() => mentionOptions(agent, ownerName, comments), [agent, ownerName, comments]);
  const matches = mention === null ? [] : matchMentions(options, mention.query);
  const menuOpen = mention !== null && matches.length > 0;
  const canSend = !sending && text.trim() !== "";

  // A new comment scrolls into view.
  const count = comments.length;
  const seen = useRef(count);
  useEffect(() => {
    if (count > seen.current) endRef.current?.scrollIntoView?.({ block: "nearest" });
    seen.current = count;
  }, [count]);

  const readMention = (value: string, caret: number) => {
    const at = mentionAt(value, caret);
    setMention(at === null ? null : { ...at, active: 0 });
  };

  const placeCaret = (caret: number) =>
    requestAnimationFrame(() => {
      const el = textRef.current;
      if (el === null) return;
      el.focus();
      el.setSelectionRange(caret, caret);
    });

  const choose = (m: MentionOption) => {
    if (mention === null) return;
    const next = insertMention(text, mention, m.handle);
    setText(next.text);
    setMention(null);
    placeCaret(next.caret);
  };

  /** The @ button: an `@` at the caret (after a space when needed), and the menu opens. */
  const startMention = () => {
    const el = textRef.current;
    const caret = el?.selectionStart ?? text.length;
    const before = text.slice(0, caret);
    const insert = before === "" || /\s$/.test(before) ? "@" : " @";
    const value = `${before}${insert}${text.slice(caret)}`;
    const at = caret + insert.length;
    setText(value);
    setMention({ start: at - 1, query: "", active: 0 });
    placeCaret(at);
  };

  const send = () => {
    if (!canSend) return;
    setSending(true);
    setError(null);
    void post(text, replyTo?.parentId ?? replyTo?.id ?? null).then((r) => {
      setSending(false);
      if ("error" in r) {
        setError(r.error);
        return;
      }
      setText("");
      setReplyTo(null);
      onDetail(r.detail);
    });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (menuOpen && mention !== null) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        setMention({ ...mention, active: (mention.active + step + matches.length) % matches.length });
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const pick = matches[mention.active];
        if (pick !== undefined) choose(pick);
        return;
      }
      if (e.key === "Escape") {
        // The menu closes; the drawer stays open.
        e.preventDefault();
        e.stopPropagation();
        setMention(null);
        return;
      }
    }
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      send();
      return;
    }
    if (e.key === "Escape" && replyTo !== null) {
      e.preventDefault();
      e.stopPropagation();
      setReplyTo(null);
    }
  };

  const startReply = (c: CardComment) => {
    setReplyTo(c);
    textRef.current?.focus();
  };

  const placeholder = replyTo !== null ? COPY.replyPlaceholder : COPY.placeholder;

  return (
    <div data-testid="card-comments" className="flex min-h-full flex-col">
      <div className="flex flex-1 flex-col gap-6 px-6 pt-5 pb-7">
        {threads.length === 0 ? (
          <EmptyState icon="chat" title={COPY.empty} description={COPY.emptyHint} />
        ) : (
          <section className="flex flex-col gap-3.5">
            <div className="flex items-center gap-2">
              <h3 className="m-0 flex-1 text-ui-sm font-semibold text-text-muted">{COPY.heading}</h3>
              <span data-testid="comments-summary" className="text-ui-sm text-text-muted">
                {commentsSummary(comments)}
              </span>
            </div>
            <ol className="m-0 flex list-none flex-col gap-4 p-0">
              {threads.map((t) => (
                <ThreadView key={t.comment.id} thread={t} ownerName={ownerName} now={now} onReply={startReply} />
              ))}
            </ol>
          </section>
        )}
        <div ref={endRef} />
      </div>

      <div data-testid="comment-composer" className="sticky bottom-0 flex flex-col gap-2 border-t border-border bg-surface px-6 pt-3 pb-4">
        {replyTo !== null ? (
          <div data-testid="comment-replying" className="flex items-center gap-2 pl-10 text-ui-sm text-text-muted">
            <Icon name="reply" size="sm" aria-hidden="true" />
            <span className="min-w-0 truncate">
              {COPY.replyingTo} <span className="font-medium text-text">{authorView(replyTo.author, ownerName).name}</span>
            </span>
            <Button variant="ghost" size="icon-xs" aria-label={COPY.cancelReply} onClick={() => setReplyTo(null)}>
              <Icon name="close" size="sm" />
            </Button>
          </div>
        ) : null}
        <div className="flex items-start gap-3">
          <Avatar name={viewerName} size="md" className="size-7" />
          <div className="relative flex min-w-0 flex-1 flex-col gap-2 rounded-card bg-bg px-3 py-2.5 ring-1 ring-border ring-inset focus-within:ring-ring">
            {menuOpen && mention !== null ? (
              <MentionMenu id={menuId} items={matches} active={mention.active} onChoose={choose} onHover={(i) => setMention({ ...mention, active: i })} />
            ) : null}
            <textarea
              ref={textRef}
              data-testid="comment-input"
              value={text}
              rows={1}
              placeholder={placeholder}
              aria-label={placeholder}
              role="combobox"
              aria-expanded={menuOpen}
              aria-controls={menuOpen ? menuId : undefined}
              aria-activedescendant={menuOpen && mention !== null ? `${menuId}-${mention.active}` : undefined}
              aria-autocomplete="list"
              className="field-sizing-content max-h-40 min-h-5 w-full resize-none border-0 bg-transparent p-0 text-ui-base text-text outline-none placeholder:text-text-muted"
              onChange={(e) => {
                setText(e.target.value);
                readMention(e.target.value, e.target.selectionStart);
              }}
              onSelect={(e) => readMention(e.currentTarget.value, e.currentTarget.selectionStart)}
              onBlur={() => setMention(null)}
              onKeyDown={onKeyDown}
            />
            <div className="flex items-center gap-1">
              <Button
                variant="ghost"
                size="icon-xs"
                data-testid="comment-mention-button"
                aria-label={COPY.mention}
                className="text-text-muted"
                onMouseDown={(e) => e.preventDefault()}
                onClick={startMention}
              >
                <Icon name="mention" size="sm" />
              </Button>
              <span className="min-w-0 flex-1 truncate text-ui-sm text-text-muted">{COPY.picksUp(AGENT_NAME[agent] ?? agent)}</span>
              <button
                type="button"
                data-testid="comment-send"
                aria-label={COPY.send}
                title={COPY.sendTitle}
                disabled={!canSend}
                onClick={send}
                className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg bg-tint-fill text-tint-foreground outline-none hover:bg-tint-fill/90 focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50"
              >
                <Icon name="arrowUp" size="sm" />
              </button>
            </div>
          </div>
        </div>
        {error !== null ? (
          <p role="alert" data-testid="comment-error" className="m-0 pl-10 text-ui-sm text-status-danger">
            {error}
          </p>
        ) : null}
      </div>
    </div>
  );
}
