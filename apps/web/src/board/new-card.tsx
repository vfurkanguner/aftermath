import { accountLabel, CARD_TITLE_MAX } from "@aftermath/contracts";
import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useAccounts } from "@/data/accounts";
import { createCard } from "@/data/board";
import { useAgents } from "@/data/store";
import { Icon } from "@/components/ui/icon";
import { unfilterFor, useNewCardRequest } from "./board-ui-store";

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
  // The toolbar's "New card" (UI 7) opens this form; only presses after mount count.
  const request = useNewCardRequest(projectId, column);
  const seenRequest = useRef(request);
  useEffect(() => {
    if (request === seenRequest.current) return;
    seenRequest.current = request;
    setEditing(true);
  }, [request]);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [accountId, setAccountId] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const kind = useAgents()[0]?.id;
  const accounts = (useAccounts() ?? []).filter((a) => a.kind === kind);
  // A removed or foreign choice falls back to the default account.
  const account = accounts.find((a) => a.id === accountId) ?? accounts.find((a) => a.isDefault) ?? accounts[0];

  const close = useCallback(() => {
    setEditing(false);
    setTitle("");
    setError(null);
    setAccountId(null);
    setPickerOpen(false);
  }, []);

  const submit = useCallback(async () => {
    const trimmed = title.trim();
    if (trimmed === "") {
      close();
      return;
    }
    setBusy(true);
    const r = await createCard(projectId, column, trimmed, account?.id);
    setBusy(false);
    if (r.ok) {
      // A new card the filter would hide looks lost: the filter goes, so the card shows.
      unfilterFor(projectId, r.card.title);
      close();
    } else setError(r.error);
  }, [title, projectId, column, account, close]);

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
        className="ml-auto flex size-6 items-center justify-center rounded-md text-text-muted hover:bg-surface-2 hover:text-text focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
      >
        <Icon name="add" size="sm" aria-hidden="true" />
      </button>
    );
  }
  return (
    <div className="-mx-1 basis-full pb-2">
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
          if (!busy && !pickerOpen && title.trim() === "") close();
        }}
        className="h-8 w-full rounded-md border border-border bg-surface-2 px-2 text-ui-base text-text outline-none placeholder:text-text-muted focus:border-text-muted"
      />
      {account === undefined ? null : (
        <div className="mt-1">
          <Select value={account.id} disabled={busy} onValueChange={setAccountId} onOpenChange={setPickerOpen}>
            <SelectTrigger data-testid="card-account" aria-label="Account" size="sm" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {accounts.map((a) => (
                <SelectItem key={a.id} value={a.id}>
                  {accountLabel(a)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
      {error !== null ? (
        <div data-testid="new-card-error" role="alert" className="mt-1 text-ui-xs text-danger">
          {error}
        </div>
      ) : null}
    </div>
  );
}
