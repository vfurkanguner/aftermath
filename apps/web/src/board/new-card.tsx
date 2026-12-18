import { accountLabel, CARD_TITLE_MAX } from "@aftermath/contracts";
import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from "react";
import { AccountAvatar } from "@/components/agent-mark";
import { Combobox } from "@/components/ui/combobox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { selectAccount, useAccounts } from "@/data/accounts";
import { createCard, useBoardCard, useGoalIds } from "@/data/board";
import { useAgents } from "@/data/store";
import { Icon } from "@/components/ui/icon";
import { newCardRequestGoal, unfilterFor, useNewCardRequest } from "./board-ui-store";

/** Goals 2: the goal picker's "no goal" (a Select item needs a non-empty value). */
const NO_GOAL = "none";
const NO_GOAL_LABEL = "No goal";

/** A goal's title in the picker, live. */
function GoalOption({ projectId, goalId }: { projectId: string; goalId: string }) {
  const goal = useBoardCard(projectId, goalId);
  return <>{goal?.title ?? ""}</>;
}

/**
 * `+` in the Backlog and To Do headers: an inline title input. Enter creates the card at the top
 * of the column; Escape (or an empty title) cancels. Goals 2: an optional goal picker, while the
 * board has goals; the goal drawer's "Add card to this goal" opens the form with it filled in.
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
    setGoalId(newCardRequestGoal(projectId, column) ?? null);
    setEditing(true);
  }, [request, projectId, column]);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [accountId, setAccountId] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const goals = useGoalIds(projectId);
  const [goalId, setGoalId] = useState<string | null>(null);
  // A goal that is gone (deleted, archived) is no choice any more.
  const goal = goalId !== null && goals.includes(goalId) ? goalId : null;
  const kind = useAgents()[0]?.id;
  const accounts = (useAccounts() ?? []).filter((a) => a.kind === kind);
  // A removed or foreign choice falls back to the default account.
  const account = accounts.find((a) => a.id === accountId) ?? accounts.find((a) => a.isDefault) ?? accounts[0];

  const close = useCallback(() => {
    setEditing(false);
    setTitle("");
    setError(null);
    setAccountId(null);
    setGoalId(null);
    setPickerOpen(false);
  }, []);

  const submit = useCallback(async () => {
    const trimmed = title.trim();
    if (trimmed === "") {
      close();
      return;
    }
    setBusy(true);
    const r = await createCard(projectId, column, trimmed, account?.id, goal === null ? {} : { parentId: goal });
    setBusy(false);
    if (r.ok) {
      // A new card the filters would hide looks lost: the filters go, so the card shows.
      unfilterFor(projectId, r.card.title, r.card.parentId, r.card);
      close();
    } else setError(r.error);
  }, [title, projectId, column, account, goal, close]);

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
        onBlur={(e) => {
          // Focus moving to the form's own pickers (the account combobox opens on click, after this blur) keeps it open.
          const to = e.relatedTarget instanceof Node ? e.relatedTarget : null;
          if (to !== null && e.currentTarget.parentElement?.contains(to) === true) return;
          if (!busy && !pickerOpen && title.trim() === "") close();
        }}
        className="h-8 w-full rounded-md border border-border bg-surface-2 px-2 text-ui-base text-text outline-none placeholder:text-text-muted focus:border-text-muted"
      />
      {account === undefined ? null : (
        <div className="mt-1">
          <Combobox
            data-testid="card-account"
            aria-label="Account"
            size="sm"
            className="w-full"
            value={account.id}
            disabled={busy}
            options={accounts.map((a) => ({ value: a.id, label: accountLabel(a), icon: <AccountAvatar name={accountLabel(a)} seed={a.id} className="size-4 text-ui-xs" /> }))}
            searchPlaceholder="Search accounts…"
            onValueChange={(id) => {
              setAccountId(id);
              // The card sheet's pick is the owner's "last selected account" too (the Usage chip, new chats).
              selectAccount(id);
            }}
            onOpenChange={setPickerOpen}
          />
        </div>
      )}
      {goals.length > 0 || goal !== null ? (
        <div className="mt-1">
          <Select
            value={goal ?? NO_GOAL}
            disabled={busy}
            onValueChange={(v) => setGoalId(v === NO_GOAL ? null : v)}
            onOpenChange={setPickerOpen}
          >
            <SelectTrigger data-testid="new-card-goal" data-goal-id={goal ?? undefined} aria-label="Goal" size="sm" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NO_GOAL}>{NO_GOAL_LABEL}</SelectItem>
              {goals.map((id) => (
                <SelectItem key={id} value={id}>
                  <GoalOption projectId={projectId} goalId={id} />
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : null}
      {error !== null ? (
        <div data-testid="new-card-error" role="alert" className="mt-1 text-ui-xs text-danger">
          {error}
        </div>
      ) : null}
    </div>
  );
}
