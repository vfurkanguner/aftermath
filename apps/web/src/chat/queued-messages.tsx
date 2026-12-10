import type { MediaSource, QueuedAttachment, QueuedMessage, QueuePauseReason } from "@aftermath/contracts";
import { fileIconOf } from "./attachment-kind";
import { useMemo } from "react";
import { mediaLoadFailed, useMediaGrant } from "@/media/grants";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { sendQueuedNow } from "@/data/store";
import { Icon } from "@/components/ui/icon";

/** Why the queue stopped sending on its own, as the owner reads it above the composer. */
const PAUSED_COPY: Readonly<Record<QueuePauseReason, string>> = {
  failed: "Queue paused: the last turn failed.",
  interrupted: "Queue paused: the last turn was stopped.",
  // Its attachments never expire while queued, but one can be removed elsewhere (another window).
  unsent: "Queue paused: the next message couldn't be sent (an attachment may be gone). Edit or remove it.",
};
const SEND_NOW_LABEL = "Send now";
const EMPTY_TEXT = "No text";
const attachmentCount = (n: number): string => `${n} attachment${n === 1 ? "" : "s"}`;

/** The one-line preview: the first non-empty line (the rest is cut by the row's width). */
const preview = (text: string): string => text.split(/\r?\n/).find((l) => l.trim() !== "")?.trim() ?? "";

/** Thumbnails shown per row; the rest is a "+N". */
const THUMBS_MAX = 3;
const THUMB_CLASS = "size-6 shrink-0 overflow-hidden rounded-[5px] ring-1 ring-inset ring-border";

/**
 * One attachment of a queued message, at row height: an image as its thumbnail (granted like any
 * attachment: a pending one is its uploader's), a video or any other file as its kind's icon tile. Until the grant arrives,
 * or if it never does, the tile shows the kind's icon.
 */
function QueuedThumb({ attachment }: { attachment: QueuedAttachment }) {
  const isImage = attachment.kind === "image";
  const source = useMemo(
    (): MediaSource | null => (isImage ? { kind: "attachment", attachmentId: attachment.id } : null),
    [isImage, attachment.id],
  );
  const grant = useMediaGrant(source);
  if (isImage && grant.state === "ready") {
    return (
      <img
        data-testid="queued-message-thumb"
        data-kind="image"
        src={grant.src}
        alt={attachment.name}
        title={attachment.name}
        onError={() => source !== null && mediaLoadFailed(source, grant.src)}
        className={`${THUMB_CLASS} object-cover`}
      />
    );
  }
  const glyph = isImage ? "image" : attachment.kind === "video" ? "video" : fileIconOf(attachment.kind, attachment.name);
  return (
    <span
      data-testid="queued-message-thumb"
      data-kind={attachment.kind}
      title={attachment.name}
      className={`${THUMB_CLASS} flex items-center justify-center bg-surface-2 text-text-muted`}
    >
      <Icon name={glyph} size="sm" aria-hidden="true" />
    </span>
  );
}

const ROW_BUTTON_CLASS =
  "size-7 shrink-0 text-text-muted opacity-0 transition-opacity hover:text-text focus-visible:opacity-100 group-hover/queued:opacity-100 group-focus-within/queued:opacity-100";
const UP_NEXT_LABEL = "Up next";
const UP_NEXT_HINT = "Sends when this turn ends";

/**
 * The thread's queue: what waits for the running turn, oldest first, one numbered line each. A
 * tray docked on the composer's top edge (like the pending approvals; above them when both show,
 * one step narrower, so the two read as stacked tabs). Its header says these are up next and when
 * they go; when the queue paused (the turn before it failed or was stopped) the header says that
 * instead, with Send now. Edit takes a message back into the composer (`onEdit`); Remove drops it
 * (`onRemove`); both show on the row's hover or focus.
 */
export function QueuedMessages({
  threadId,
  queue,
  paused,
  onEdit,
  onRemove,
}: {
  threadId: string;
  queue: ReadonlyArray<QueuedMessage>;
  paused: QueuePauseReason | undefined;
  onEdit: (message: QueuedMessage) => void;
  onRemove: (message: QueuedMessage) => void;
}) {
  if (queue.length === 0) return null;
  return (
    <section
      data-testid="queued-messages"
      aria-label="Queued messages"
      className="mx-3 flex flex-col overflow-hidden rounded-t-2xl border border-b-0 border-border bg-surface/60 [&:has(+[data-testid=pending-approvals])]:mx-6"
    >
      <header className="flex h-8 shrink-0 items-center gap-2 pr-1.5 pl-4 text-[12px]">
        {paused === undefined ? (
          <>
            <Icon name="queue" size="sm" aria-hidden="true" className="shrink-0 text-text-muted" />
            <span className="font-medium text-text">{UP_NEXT_LABEL}</span>
            <span
              data-testid="queued-count"
              className="rounded-full bg-surface-2 px-1.5 text-[11px] leading-[18px] tabular-nums text-text-muted"
            >
              {queue.length}
            </span>
            <span className="min-w-0 flex-1 truncate text-text-muted">{UP_NEXT_HINT}</span>
          </>
        ) : (
          <div
            data-testid="queue-paused"
            data-reason={paused}
            role="status"
            className="flex min-w-0 flex-1 items-center gap-2 text-warn"
          >
            <Icon name="pause" size="sm" aria-hidden="true" className="shrink-0" />
            <span title={PAUSED_COPY[paused]} className="min-w-0 flex-1 truncate">
              {PAUSED_COPY[paused]}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="queue-send-now"
              className="h-6 shrink-0 gap-1 px-2 text-[12px] text-text"
              onClick={() => void sendQueuedNow(threadId)}
            >
              <Icon name="sendNow" size="sm" aria-hidden="true" />
              {SEND_NOW_LABEL}
            </Button>
          </div>
        )}
      </header>
      <ol className="flex flex-col border-t border-border/60 py-1">
        {queue.map((message, index) => {
          const line = preview(message.text);
          return (
            <li
              key={message.id}
              data-testid="queued-message"
              data-queued-id={message.id}
              className="group/queued flex h-9 items-center gap-2.5 pr-1.5 pl-3 text-[13px]"
            >
              <span
                aria-hidden="true"
                className={cn(
                  "flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] tabular-nums",
                  // The next to go stands out from the ones behind it.
                  index === 0 ? "bg-text/90 font-medium text-bg" : "bg-surface-2 text-text-muted",
                )}
              >
                {index + 1}
              </span>
              <span
                data-testid="queued-message-text"
                title={message.text}
                className={line === "" ? "min-w-0 flex-1 truncate text-text-muted" : "min-w-0 flex-1 truncate text-text"}
              >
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
                    <span className="pl-0.5 text-[12px] tabular-nums text-text-muted">
                      +{message.attachments.length - THUMBS_MAX}
                    </span>
                  ) : null}
                </span>
              ) : null}
              <div className="flex shrink-0 items-center">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      data-testid="queued-message-edit"
                      aria-label="Edit queued message"
                      className={ROW_BUTTON_CLASS}
                      onClick={() => onEdit(message)}
                    >
                      <Icon name="edit" size="sm" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top">Edit</TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      data-testid="queued-message-remove"
                      aria-label="Remove queued message"
                      className={ROW_BUTTON_CLASS}
                      onClick={() => onRemove(message)}
                    >
                      <Icon name="close" size="sm" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top">Remove</TooltipContent>
                </Tooltip>
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
