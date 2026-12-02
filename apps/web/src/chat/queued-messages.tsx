import type { QueuedMessage, QueuePauseReason } from "@aftermath/contracts";
import { PaperclipIcon, PencilIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { sendQueuedNow } from "@/data/store";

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

const ROW_BUTTON_CLASS = "size-7 shrink-0 text-text-muted hover:text-text";

/**
 * The thread's queue, just above its composer: what waits for the running turn, oldest first, one
 * line each. Edit takes a message back into the composer (`onEdit`); Remove drops it
 * (`onRemove`). When the queue paused (the turn before it failed or was stopped) it says so, with
 * Send now.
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
    <div
      data-testid="queued-messages"
      aria-label="Queued messages"
      className="mb-2 flex flex-col rounded-xl border border-border bg-surface py-1"
    >
      {paused === undefined ? null : (
        <div
          data-testid="queue-paused"
          data-reason={paused}
          role="status"
          className="flex items-center gap-2 border-b border-border px-3 pb-1 text-[13px] text-text-muted"
        >
          <span title={PAUSED_COPY[paused]} className="min-w-0 flex-1 truncate">
            {PAUSED_COPY[paused]}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="queue-send-now"
            className="h-7 shrink-0 px-2 text-[13px] text-text"
            onClick={() => void sendQueuedNow(threadId)}
          >
            {SEND_NOW_LABEL}
          </Button>
        </div>
      )}
      <ol className="flex flex-col">
        {queue.map((message) => {
          const line = preview(message.text);
          return (
            <li
              key={message.id}
              data-testid="queued-message"
              data-queued-id={message.id}
              className="flex h-8 items-center gap-2 pl-3 pr-1 text-[13px]"
            >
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
                  aria-label={attachmentCount(message.attachments.length)}
                  className="flex shrink-0 items-center gap-1 text-text-muted"
                >
                  <PaperclipIcon className="size-3.5" aria-hidden="true" />
                  {message.attachments.length}
                </span>
              ) : null}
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
                    <PencilIcon className="size-3.5" />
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
                    <XIcon className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">Remove</TooltipContent>
              </Tooltip>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
