import { lineCommentsOf, type QueuedAttachment, type QueuedMessage, type QueuePauseReason, pagePicksOf, withoutNoteMarker } from "@aftermath/contracts";
import { fileIconOf } from "./attachment-kind";
import { resetTime } from "./turn-end";
import { arrivedOf, inQueue, type Leaving } from "./leaving";
import { LeavingFailed } from "./leaving-failed";
import { takeBack } from "./leaving-send";
import { useWaking } from "./thread-place";
import { StoredThumb } from "./attachment-thumb";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { sendQueuedNow } from "@/data/store";
import { Icon } from "@/components/ui/icon";

/** Why the queue stopped sending on its own, as the owner reads it above the composer. */
const PAUSED_COPY: Readonly<Record<QueuePauseReason, string>> = {
  failed: "Queue paused: the last turn failed.",
  interrupted: "Queue paused: the last turn was stopped.",
  // It could not be, or its start on another machine was cancelled.
  unsent: "Queue paused: the next message wasn't sent.",
};
/** Its attachments never expire while queued, but one can be removed elsewhere (another window). */
const UNSENT_FILES_COPY = "Queue paused: the next message wasn't sent. If an attachment is gone, edit or remove it.";
const pausedText = (reason: QueuePauseReason, files: boolean): string => (reason === "unsent" && files ? UNSENT_FILES_COPY : PAUSED_COPY[reason]);
const SEND_NOW_LABEL = "Send now";
const EMPTY_TEXT = "No text";
const attachmentCount = (n: number): string => `${n} attachment${n === 1 ? "" : "s"}`;

/** The one-line preview: the first non-empty line (the rest is cut by the row's width). */
const preview = (text: string): string => text.split(/\r?\n/).find((l) => l.trim() !== "")?.trim() ?? "";

/** Thumbnails shown per row; the rest is a "+N". */
const THUMBS_MAX = 3;
const THUMB_CLASS = "size-6 shrink-0 overflow-hidden rounded-sm ring-1 ring-inset ring-border";

/** One attachment of a queued message, at row height: an image or a video as its thumbnail, any other file (or one still loading) as its kind's icon. */
function QueuedThumb({ attachment }: { attachment: QueuedAttachment }) {
  const { kind, name } = attachment;
  const glyph = kind === "image" ? "image" : kind === "video" ? "video" : fileIconOf(kind, name);
  const tile = (
    <span data-testid="queued-message-thumb" data-kind={kind} title={name} className={`${THUMB_CLASS} flex items-center justify-center bg-surface-2 text-text-muted`}>
      <Icon name={glyph} size="sm" aria-hidden="true" />
    </span>
  );
  return kind === "image" || kind === "video" ? <StoredThumb kind={kind} attachmentId={attachment.id} name={name} testId="queued-message-thumb" className={THUMB_CLASS} fallback={tile} /> : tile;
}

/** It carries something selected on a page, or comments on changed lines. */
function CarriesMark({ text }: { text: string }) {
  const icon = pagePicksOf(text) !== null ? "select" : lineCommentsOf(text) !== null ? "lineComment" : null;
  return icon === null ? null : <Icon name={icon} size="sm" aria-hidden="true" className="-mr-1 shrink-0 text-text-muted" />;
}

const ROW_BUTTON_CLASS = "shrink-0 text-text-muted hover:text-text";
/** Edit and Remove, on a row. */
function RowActions({ onEdit, onRemove }: { onEdit: () => void; onRemove: () => void }) {
  return (
    <span className="flex shrink-0 items-center">
      <Tooltip>
        <TooltipTrigger asChild>
          <Button type="button" variant="ghost" size="icon-sm" data-testid="queued-message-edit" aria-label="Edit queued message" className={ROW_BUTTON_CLASS} onClick={onEdit}>
            <Icon name="edit" size="sm" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top">Edit</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button type="button" variant="ghost" size="icon-sm" data-testid="queued-message-remove" aria-label="Remove queued message" className={ROW_BUTTON_CLASS} onClick={onRemove}>
            <Icon name="close" size="sm" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top">Remove</TooltipContent>
      </Tooltip>
    </span>
  );
}

const UP_NEXT_LABEL = "Up next, sent when this turn ends";

/**
 * The thread's queue: what waits for the running turn, oldest first, one numbered line each, in a
 * card above the composer. Its header says when they go; when the queue paused (the turn before it
 * failed or was stopped) the header says that instead, with Send now. While a turn runs, the first
 * one's own Send now stops that turn and sends it (`canCutIn`: the turn is the owner's to stop).
 * While the machine they go to wakes the header says that, and they wait here for it.
 * Edit takes a message back into the composer (`onEdit`); Remove drops it (`onRemove`).
 */
export function QueuedMessages({
  threadId,
  queue,
  leaving,
  paused,
  resumesAt,
  canCutIn,
  onEdit,
  onRemove,
}: {
  threadId: string;
  queue: ReadonlyArray<QueuedMessage>;
  /** On their way to the queue of the machine that has the thread. */
  leaving: ReadonlyArray<Leaving>;
  paused: QueuePauseReason | undefined;
  /** The queue waits until then (ISO). */
  resumesAt: string | undefined;
  canCutIn: boolean;
  onEdit: (message: QueuedMessage) => void;
  onRemove: (message: QueuedMessage) => void;
}) {
  const waking = useWaking(threadId);
  const arrived = arrivedOf(leaving, [], queue);
  const coming = leaving.filter((m) => inQueue(m, waking !== null) && !arrived.some((a) => a.id === m.id));
  if (queue.length === 0 && coming.length === 0) return null;
  const why = paused === undefined ? "" : pausedText(paused, (queue[0]?.attachments ?? []).length > 0);
  return (
    <section
      data-testid="queued-messages"
      aria-label="Queued messages"
      className="mb-2 flex flex-col overflow-hidden rounded-card border border-sidebar-line bg-surface"
    >
      <header className="flex min-h-8.5 shrink-0 items-center gap-2 border-b border-sidebar-line pr-1.5 pl-3.5 text-ui-sm text-text-muted">
        {resumesAt !== undefined ? (
          <div data-testid="queue-waits" role="status" className="flex min-w-0 flex-1 items-center gap-2">
            <Icon name="clock" size="sm" aria-hidden="true" className="shrink-0" />
            <span className="min-w-0 flex-1 truncate">{`Goes on at ${resetTime(resumesAt) ?? "its time"}`}</span>
            <Button type="button" variant="ghost" size="compact" data-testid="queue-send-now" className="shrink-0 text-text" onClick={() => void sendQueuedNow(threadId)}>
              {SEND_NOW_LABEL}
            </Button>
          </div>
        ) : paused === undefined ? (
          UP_NEXT_LABEL
        ) : (
          <div data-testid="queue-paused" data-reason={paused} role="status" className="flex min-w-0 flex-1 items-center gap-2 text-warn">
            <Icon name="pause" size="sm" aria-hidden="true" className="shrink-0" />
            <span title={why} className="min-w-0 flex-1 truncate">
              {why}
            </span>
            <Button type="button" variant="ghost" size="compact" data-testid="queue-send-now" className="shrink-0 text-text" onClick={() => void sendQueuedNow(threadId)}>
              {SEND_NOW_LABEL}
            </Button>
          </div>
        )}
      </header>
      <ol className="flex flex-col divide-y divide-sidebar-line">
        {queue.map((message, index) => {
          const line = preview(withoutNoteMarker(message.text));
          return (
            <li
              key={message.id}
              data-testid="queued-message"
              data-queued-id={message.id}
              className="flex h-10 items-center gap-2.5 pr-1.5 pl-3.5 text-ui-base text-text"
            >
              <span aria-hidden="true" className="w-3 shrink-0 text-text-muted tabular-nums">
                {index + 1}
              </span>
              <CarriesMark text={message.text} />
              <span data-testid="queued-message-text" title={withoutNoteMarker(message.text)} className={cn("min-w-0 flex-1 truncate", line === "" && "text-text-muted")}>
                {line === "" ? EMPTY_TEXT : line}
              </span>
              {message.attachments.length > 0 ? (
                <span
                  data-testid="queued-message-attachments"
                  role="img"
                  aria-label={attachmentCount(message.attachments.length)}
                  className="flex shrink-0 items-center gap-1"
                >
                  {message.attachments.slice(0, THUMBS_MAX).map((a) => (
                    <QueuedThumb key={a.id} attachment={a} />
                  ))}
                  {message.attachments.length > THUMBS_MAX ? (
                    <span className="pl-0.5 text-ui-sm tabular-nums text-text-muted">+{message.attachments.length - THUMBS_MAX}</span>
                  ) : null}
                </span>
              ) : null}
              <div className="flex shrink-0 items-center">
                {index === 0 && paused === undefined && resumesAt === undefined && canCutIn ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="compact"
                    data-testid="queued-message-send-now"
                    title="Stops this turn and sends it now"
                    className="text-text-muted hover:text-text"
                    onClick={() => void sendQueuedNow(threadId, true)}
                  >
                    {SEND_NOW_LABEL}
                  </Button>
                ) : null}
                <RowActions onEdit={() => onEdit(message)} onRemove={() => onRemove(message)} />
              </div>
            </li>
          );
        })}
        {coming.map((message, index) => (
          <li key={message.id} data-testid="queued-message-leaving" className="flex h-10 items-center gap-2.5 pr-1.5 pl-3.5 text-ui-base text-text">
            <span aria-hidden="true" className="w-3 shrink-0 text-text-muted tabular-nums">
              {queue.length + index + 1}
            </span>
            <CarriesMark text={message.text} />
            <span className="min-w-0 flex-1 truncate">{preview(withoutNoteMarker(message.text)) || EMPTY_TEXT}</span>
            {message.failed === undefined ? (
              waking === null ? null : (
                <RowActions onEdit={() => void takeBack(threadId, message.id, true)} onRemove={() => void takeBack(threadId, message.id, false)} />
              )
            ) : (
              <div role="alert" title={message.failed.reason} className="flex shrink-0 items-center text-ui-sm text-danger-text">
                <span className="pr-1">Not sent</span>
                <LeavingFailed threadId={threadId} message={message} />
              </div>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}
