import { CARD_TITLE_MAX } from "@aftermath/contracts";
import { Plus } from "lucide-react";
import { type KeyboardEvent, useCallback, useState } from "react";
import { createCard } from "@/data/board";

/**
 * `+` in the Backlog and To Do headers: an inline title input. Enter creates the card at the top
 * of the column; Escape (or an empty title) cancels.
 */
export function NewCard({
  projectId,
  column,
  label,
}: {
  projectId: string;
  column: "backlog" | "todo";
  label: string;
}) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const close = useCallback(() => {
    setEditing(false);
    setTitle("");
    setError(null);
  }, []);

  const submit = useCallback(async () => {
    const trimmed = title.trim();
    if (trimmed === "") {
      close();
      return;
    }
    setBusy(true);
    const r = await createCard(projectId, column, trimmed);
    setBusy(false);
    if (r.ok) close();
    else setError(r.error);
  }, [title, projectId, column, close]);

  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.nativeEvent.isComposing) return;
      if (e.key === "Enter") {
        e.preventDefault();
        if (!busy) void submit();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    },
    [busy, submit, close],
  );

  if (!editing) {
    return (
      <button
        type="button"
        data-testid="new-card"
        aria-label={`New card in ${label}`}
        onClick={() => setEditing(true)}
        className="flex size-6 items-center justify-center rounded text-text-muted hover:bg-surface-2 hover:text-text"
      >
        <Plus className="size-4" aria-hidden="true" />
      </button>
    );
  }
  return (
    <div className="absolute inset-x-2 top-full z-10 mt-1">
      <input
        data-testid="new-card-input"
        aria-label={`New card title in ${label}`}
        autoFocus
        value={title}
        maxLength={CARD_TITLE_MAX}
        disabled={busy}
        placeholder="Card title"
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={onKeyDown}
        onBlur={() => {
          if (!busy && title.trim() === "") close();
        }}
        className="h-8 w-full rounded-md border border-border bg-surface-2 px-2 text-[13px] text-text outline-none placeholder:text-text-muted focus:border-text-muted"
      />
      {error !== null ? (
        <div data-testid="new-card-error" role="alert" className="mt-1 text-[11px] text-danger">
          {error}
        </div>
      ) : null}
    </div>
  );
}
