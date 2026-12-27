import { type Artifact, awaitsReply, DESIGN_NOBODY, DESIGN_NOTE_MAX, type DesignComment, type DesignComments, DesignFollower, targetText } from "@aftermath/contracts";
import { Schema } from "effect";
import { type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { AgentLogoMark } from "@/components/agent-logo";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { Textarea } from "@/components/ui/textarea";
import { call } from "@/data/connection";
import { useAgents, useThreadMeta } from "@/data/store";
import { cn } from "@/lib/utils";
import { agoText } from "@/scm/scm-view";

/*
 * What the owner says on a design's canvas: comments pinned to its screens, which the agent that
 * follows the design answers by changing it, and the box a comment or a request is written in.
 */

export const NOTE_COPY = {
  saveFailed: "Couldn't save the comment. Try again.",
  sendFailed: "Couldn't reach the agent. Try again.",
  empty: "Click anywhere to comment.",
} as const;

/** How long a sent comment may look unanswered before it is offered again: its turn's start and end arrive apart. */
const SETTLE_MS = 2_000;
const isFollower = Schema.is(DesignFollower);

export const useAgentLabel = (): ((agent: string) => string) => {
  const agents = useAgents();
  return (agent) => agents.find((a) => a.id === agent)?.label ?? agent;
};

/** A text box that sends on Enter (Shift-Enter: a new line), kept as written when sending fails. */
export function NoteBox({
  label,
  placeholder,
  submit,
  hint,
  failure,
  autoFocus = false,
  testId,
  passes,
  onSend,
  onCancel,
}: {
  label: string;
  placeholder: string;
  submit: string;
  hint?: ReactNode;
  failure: string;
  autoFocus?: boolean;
  testId: string;
  /** Keys the canvas under it gets while the box is empty. */
  passes?: (e: KeyboardEvent) => boolean;
  onSend: (text: string) => Promise<boolean>;
  onCancel?: () => void;
}) {
  const [text, setText] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "failed">("idle");
  const box = useRef<HTMLTextAreaElement>(null);
  // Before the next key: one pressed as the box is made anew would go nowhere.
  useLayoutEffect(() => {
    if (autoFocus) box.current?.focus();
  }, [autoFocus]);
  const send = async (): Promise<void> => {
    if (text.trim() === "" || state === "sending") return;
    setState("sending");
    const ok = await onSend(text.trim());
    setState(ok ? "idle" : "failed");
    if (ok) setText("");
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (text === "" && !e.nativeEvent.isComposing && passes?.(e) === true) return;
    e.stopPropagation();
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape" && onCancel !== undefined) onCancel();
    else if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void send();
    }
  };
  return (
    <div data-testid={testId} className="flex flex-col gap-2">
      <Textarea ref={box} {...(passes !== undefined && text === "" ? { "data-canvas-keys": "" } : {})} aria-label={label} placeholder={placeholder} value={text} maxLength={DESIGN_NOTE_MAX} onChange={(e) => setText(e.target.value)} onKeyDown={onKeyDown} className="max-h-40 min-h-9 resize-none" />
      {state === "failed" ? (
        <p role="alert" className="text-ui-sm text-status-danger">
          {failure}
        </p>
      ) : null}
      <div className="flex items-center gap-2">
        <span className="flex min-w-0 flex-1 items-center gap-1.5 truncate text-ui-sm text-text-muted">{hint}</span>
        {text.trim() === "" && hint === undefined ? null : (
          <Button type="button" size="xs" disabled={text.trim() === "" || state === "sending"} onClick={() => void send()}>
            {submit}
          </Button>
        )}
      </div>
    </div>
  );
}

/** `Codex will edit this`, or that nobody will. */
export function FollowerHint({ follower }: { follower: DesignFollower }) {
  const labelOf = useAgentLabel();
  if (follower === DESIGN_NOBODY) return <>Nobody follows the comments</>;
  return (
    <>
      <AgentLogoMark agent={follower} size="sm" />
      {labelOf(follower)} will edit this
    </>
  );
}

function FollowerMenu({ artifact, follower }: { artifact: Artifact; follower: DesignFollower }) {
  const agents = useAgents();
  const labelOf = useAgentLabel();
  const pick = (value: string): void => {
    if (!isFollower(value)) return;
    void call((c) => c.SetDesignFollower({ id: artifact.id, follower: value })).then((r) => {
      if (!r.ok) pushNoticeToast("Couldn't change who follows the comments.");
    });
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="secondary" size="xs" data-testid="design-follower" disabled={artifact.threadId === null} title={artifact.threadId === null ? "This design's chat was deleted" : undefined}>
          {follower === DESIGN_NOBODY ? "Nobody" : (
            <>
              <AgentLogoMark agent={follower} size="sm" />
              {labelOf(follower)}
            </>
          )}
          <Icon name="chevronDown" size="sm" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        <DropdownMenuRadioGroup value={follower} onValueChange={pick}>
          {agents.map((a) => (
            <DropdownMenuRadioItem key={a.id} value={a.id} data-testid="design-follower-item" icon={<AgentLogoMark agent={a.id} size="md" />}>
              {a.label}
            </DropdownMenuRadioItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuRadioItem value={DESIGN_NOBODY} data-testid="design-follower-item">
            Nobody
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** What the last message waits for: nothing, the agent, or the owner sending it (again). */
const useWaiting = (artifact: Artifact, comment: DesignComment, follower: DesignFollower): "no" | "agent" | "send" => {
  const thread = useThreadMeta(artifact.threadId);
  const waits = awaitsReply(comment);
  const busy = thread?.status !== undefined && thread.status !== "idle";
  const queued = thread?.queue?.some((m) => m.text.includes(comment.id)) === true;
  const quiet = waits && comment.sent && !busy && !queued;
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    setSettled(false);
    if (!quiet) return;
    const timer = window.setTimeout(() => setSettled(true), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [quiet, comment.messages.length]);
  if (!waits || follower === DESIGN_NOBODY) return "no";
  return !comment.sent || (quiet && settled) ? "send" : "agent";
};

export function Pin({ comment, className }: { comment: Pick<DesignComment, "number"> & { readonly open: boolean }; className?: string }) {
  return (
    <span
      className={cn(
        "flex size-6 items-center justify-center rounded-full rounded-bl-sm border-2 border-white text-ui-sm font-medium tabular-nums shadow-menu",
        comment.open ? "bg-tint-fill text-tint-foreground" : "bg-neutral-200 text-neutral-900",
        className,
      )}
    >
      {comment.number}
    </span>
  );
}

function CommentRow({
  artifact,
  comment,
  follower,
  selected,
  onSelect,
  onVersion,
}: {
  artifact: Artifact;
  comment: DesignComment;
  follower: DesignFollower;
  selected: boolean;
  onSelect: () => void;
  onVersion: (version: number) => void;
}) {
  const labelOf = useAgentLabel();
  const waiting = useWaiting(artifact, comment, follower);
  const [sending, setSending] = useState(false);
  const row = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (selected) row.current?.scrollIntoView({ block: "nearest" });
  }, [selected]);
  const now = Date.now();
  const place = comment.target === null || comment.target.label === "" ? comment.screenName : `${comment.target.label} in ${comment.screenName}`;
  const act = (run: Parameters<typeof call>[0], failure: string): Promise<void> =>
    call(run).then((r) => {
      if (!r.ok) pushNoticeToast(failure);
    });
  return (
    <li ref={row} data-testid="design-comment" data-number={comment.number} data-resolved={comment.resolved} className={cn("border-b border-border px-4 py-3", selected && "bg-surface-2/40")}>
      <div className="flex items-center gap-2">
        <button type="button" onClick={onSelect} aria-current={selected} title={comment.target === null ? undefined : targetText(comment.target)} className="flex min-w-0 flex-1 items-center gap-2 rounded-md text-left text-ui-sm text-text-muted outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <Pin comment={{ number: comment.number, open: awaitsReply(comment) }} className="size-5 border-0 shadow-none" />
          <span className="truncate">{place}</span>
        </button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid="design-comment-resolve"
          aria-label={comment.resolved ? `Reopen comment ${comment.number}` : `Resolve comment ${comment.number}`}
          title={comment.resolved ? "Reopen" : "Resolve"}
          onClick={() => void act((c) => c.ResolveDesignComment({ commentId: comment.id, resolved: !comment.resolved }), "Couldn't change the comment.")}
        >
          <Icon name={comment.resolved ? "undo" : "check"} />
        </Button>
      </div>
      <ol className="mt-2 flex flex-col gap-3 pl-7">
        {comment.messages.map((m) => (
          <li key={m.id} data-testid="design-comment-message" data-author={m.agent ?? "owner"} className="text-ui-base">
            <div className="flex items-center gap-1.5 text-ui-sm text-text-muted">
              {m.agent === null ? null : <AgentLogoMark agent={m.agent} size="sm" />}
              <span className="font-medium text-text">{m.agent === null ? "You" : labelOf(m.agent)}</span>
              {agoText(m.createdMs, now)}
            </div>
            <p className="mt-0.5 break-words whitespace-pre-wrap text-text">{m.text}</p>
            {m.version === null ? null : (
              <button type="button" data-testid="design-comment-version" onClick={() => onVersion(m.version!)} className="mt-1 rounded-sm text-ui-sm text-text-muted outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-ring">
                See version {m.version}
              </button>
            )}
          </li>
        ))}
      </ol>
      {waiting === "agent" ? (
        <p role="status" data-testid="design-comment-working" className="mt-2 flex items-center gap-1.5 pl-7 text-ui-sm text-text-muted">
          <AgentLogoMark agent={follower === DESIGN_NOBODY ? "claude" : follower} size="sm" />
          {labelOf(follower)} is on it
        </p>
      ) : waiting === "send" ? (
        <div className="mt-2 pl-7">
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="design-comment-send"
            disabled={sending}
            onClick={() => {
              setSending(true);
              void act((c) => c.SendDesignComment({ commentId: comment.id }), NOTE_COPY.sendFailed).finally(() => setSending(false));
            }}
          >
            Ask {labelOf(follower)}
          </Button>
        </div>
      ) : null}
      {selected && !comment.resolved && waiting !== "agent" ? (
        <div className="mt-3 pl-7">
          <NoteBox
            testId="design-comment-reply"
            label={`Reply to comment ${comment.number}`}
            placeholder="Reply"
            submit="Reply"
            failure={NOTE_COPY.saveFailed}
            onSend={async (text) => (await call((c) => c.ReplyDesignComment({ commentId: comment.id, text }))).ok}
          />
        </div>
      ) : null}
    </li>
  );
}

export function CommentsPanel({
  artifact,
  notes,
  selected,
  onSelect,
  onVersion,
}: {
  artifact: Artifact;
  notes: DesignComments;
  selected: string | null;
  onSelect: (id: string) => void;
  onVersion: (version: number) => void;
}) {
  const [showResolved, setShowResolved] = useState(false);
  const newestFirst = notes.comments.toReversed();
  const open = newestFirst.filter((c) => !c.resolved);
  const resolved = newestFirst.filter((c) => c.resolved);
  const rows = (list: readonly DesignComment[]) =>
    list.map((c) => <CommentRow key={c.id} artifact={artifact} comment={c} follower={notes.follower} selected={selected === c.id} onSelect={() => onSelect(c.id)} onVersion={onVersion} />);
  return (
    <aside data-testid="design-comments" aria-label="Comments" className="flex h-2/5 min-h-0 shrink-0 flex-col border-t border-border @3xl/design:h-auto @3xl/design:w-80 @3xl/design:border-t-0 @3xl/design:border-l">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-4">
        <h2 className="flex-1 text-ui-base font-medium text-text">Comments</h2>
        <span className="text-ui-sm text-text-muted">Followed by</span>
        <FollowerMenu artifact={artifact} follower={notes.follower} />
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {open.length === 0 ? <p className="p-4 text-ui-sm text-text-muted">{NOTE_COPY.empty}</p> : <ul>{rows(open)}</ul>}
        {resolved.length === 0 ? null : (
          <>
            <button type="button" data-testid="design-resolved" aria-expanded={showResolved} onClick={() => setShowResolved((s) => !s)} className="w-full px-4 py-3 text-left text-ui-sm text-text-muted outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
              {resolved.length} resolved
            </button>
            {showResolved ? <ul>{rows(resolved)}</ul> : null}
          </>
        )}
      </div>
    </aside>
  );
}
