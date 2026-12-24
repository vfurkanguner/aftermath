import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { editMessage } from "@/data/store";
import type { ThreadView } from "@/data/thread-view";
import { useThreadSelector } from "@/data/use-thread";
import { announceMessageSent } from "./sent-signal";
import { changeEdit, endEdit, type MessageEdit } from "./turn-editing";

/** What sending the edit can do about the files changed since: `none` changed, all can go back, or not. */
export const undoSince = (view: Pick<ThreadView, "turns">, turnId: string): "none" | "can" | "cannot" => {
  const from = view.turns.findIndex((t) => t.turnId === turnId);
  if (from === -1) return "none";
  const changed = view.turns.slice(from).filter((t) => t.changes !== undefined && t.undone === undefined);
  return changed.length === 0 ? "none" : changed.every((t) => t.changes!.undo) ? "can" : "cannot";
};

/** The sent message as a field: sending it takes back what followed (dimmed below meanwhile). */
export function MessageEditor({ threadId, edit, attachments }: { threadId: string; edit: MessageEdit; attachments: number }) {
  const since = useThreadSelector(threadId, useCallback((view: ThreadView) => undoSince(view, edit.turnId), [edit.turnId]));
  const [sending, setSending] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = field.current;
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const ready = (edit.text.trim() !== "" || attachments > 0) && !sending;
  const submit = async (): Promise<void> => {
    if (!ready) return;
    setSending(true);
    const sent = await editMessage(threadId, edit.turnId, edit.text.trim(), since === "can" && edit.undo);
    if (sent) {
      endEdit(threadId);
      announceMessageSent(threadId);
    } else setSending(false);
  };
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      endEdit(threadId);
    } else if (e.key === "Enter" && !e.shiftKey && e.target === field.current) {
      e.preventDefault();
      void submit();
    }
  };
  return (
    <div data-testid="message-editor" onKeyDown={onKeyDown} className="flex w-full max-w-[72%] flex-col gap-3 rounded-card border border-control-ring bg-surface p-3.5">
      <Textarea
        ref={field}
        aria-label="Edit message"
        data-testid="message-editor-text"
        value={edit.text}
        disabled={sending}
        onChange={(e) => changeEdit(threadId, { text: e.target.value })}
        className="max-h-60 min-h-0 resize-none rounded-none border-0 bg-transparent p-0 text-ui-md leading-5.5 shadow-none field-sizing-content focus-visible:ring-0"
      />
      <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
        {since === "can" ? (
          <label className="mr-auto flex items-center gap-2 text-ui-base text-text-muted">
            <Switch size="sm" data-testid="message-editor-undo" checked={edit.undo} disabled={sending} onCheckedChange={(undo) => changeEdit(threadId, { undo })} />
            Undo the changes made since
          </label>
        ) : since === "cannot" ? (
          <span data-testid="message-editor-kept" className="mr-auto text-ui-base text-text-muted">
            Files changed since stay as they are.
          </span>
        ) : null}
        <Button data-testid="message-editor-cancel" variant="quiet" size="sm" disabled={sending} onClick={() => endEdit(threadId)}>
          Cancel
        </Button>
        <Button data-testid="message-editor-send" variant="primary" size="sm" disabled={!ready} onClick={() => void submit()}>
          Send again
        </Button>
      </div>
    </div>
  );
}
