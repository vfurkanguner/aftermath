import {
  type BoardCard,
  CARD_PRIORITIES,
  CARD_PRIORITY_LABELS,
  CARD_TYPE_COPY,
  CARD_TYPE_LABELS,
  CARD_TYPES,
  type CardPriority,
  type CardType,
  priorityOf,
} from "@aftermath/contracts";
import { useState } from "react";
import { Icon } from "@/components/ui/icon";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { setCardFields } from "@/data/board";
import { DetailRow } from "./detail-row";
import { FIELDS_COPY, PRIORITY_ICON, priorityTitle, TYPE_ICON } from "./fields-view";

/*
 * Card fields (2026-12-12): the card's priority and type, set by the owner here (and from the
 * card's menu); a bug card's recorded regression test. The dispatcher starts To do cards by
 * priority, then order.
 */

const UNSET = "unset";

export function PriorityRow({ card }: { card: BoardCard }) {
  const [busy, setBusy] = useState(false);
  const priority = priorityOf(card);
  const onChange = (v: string) => {
    if (busy || v === priority) return;
    setBusy(true);
    void setCardFields(card.id, { priority: v as CardPriority }).finally(() => setBusy(false));
  };
  return (
    <DetailRow icon={PRIORITY_ICON[priority]} label={FIELDS_COPY.priority} data-testid="drawer-meta-priority">
      <div className="flex w-full min-w-0 flex-col gap-1">
        <Select value={priority} disabled={busy} onValueChange={onChange}>
          <SelectTrigger
            data-testid="drawer-priority"
            data-priority={priority}
            aria-label={FIELDS_COPY.priority}
            size="sm"
            className="h-8 w-full px-2.5 text-ui-base"
          >
            <span className="min-w-0 flex-1 truncate text-left">
              <SelectValue />
            </span>
          </SelectTrigger>
          <SelectContent>
            {CARD_PRIORITIES.map((p) => (
              <SelectItem key={p} value={p} data-testid="drawer-priority-option" data-priority={p}>
                <span className="inline-flex items-center gap-2">
                  <Icon name={PRIORITY_ICON[p]} size="sm" aria-hidden="true" />
                  {CARD_PRIORITY_LABELS[p]}
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {card.agedPriority !== undefined ? (
          <span data-testid="drawer-priority-aged" className="text-ui-sm text-text-muted">
            {priorityTitle(priority, card.agedPriority)}
          </span>
        ) : null}
      </div>
    </DetailRow>
  );
}

export function TypeRow({ card }: { card: BoardCard }) {
  const [busy, setBusy] = useState(false);
  const type = card.type ?? null;
  const onChange = (v: string) => {
    const next = v === UNSET ? null : (v as CardType);
    if (busy || next === type) return;
    setBusy(true);
    void setCardFields(card.id, { type: next }).finally(() => setBusy(false));
  };
  return (
    <DetailRow icon={type === null ? "card" : TYPE_ICON[type]} label={FIELDS_COPY.type} data-testid="drawer-meta-type">
      <div className="flex w-full min-w-0 flex-col gap-1">
        <Select value={type ?? UNSET} disabled={busy} onValueChange={onChange}>
          <SelectTrigger
            data-testid="drawer-type"
            data-type={type ?? ""}
            aria-label={FIELDS_COPY.type}
            size="sm"
            className="h-8 w-full px-2.5 text-ui-base"
          >
            <span className="min-w-0 flex-1 truncate text-left">
              <SelectValue />
            </span>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={UNSET} data-testid="drawer-type-option" data-type="">
              {FIELDS_COPY.typeUnset}
            </SelectItem>
            {CARD_TYPES.map((t) => (
              <SelectItem key={t} value={t} data-testid="drawer-type-option" data-type={t} title={CARD_TYPE_COPY[t]}>
                <span className="inline-flex items-center gap-2">
                  <Icon name={TYPE_ICON[t]} size="sm" aria-hidden="true" />
                  {CARD_TYPE_LABELS[t]}
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <span className="text-ui-sm text-text-muted">{type === null ? FIELDS_COPY.typeUnsetHint : CARD_TYPE_COPY[type]}</span>
      </div>
    </DetailRow>
  );
}

/** A bug card's regression test: what its agent recorded (agent output, shown as text only). */
export function BugTestRow({ card }: { card: BoardCard }) {
  if (card.type !== "bug") return null;
  const proof = card.bugProof;
  return (
    <DetailRow icon="test" label={FIELDS_COPY.bugTest} data-testid="drawer-meta-bug-test">
      {proof === undefined ? (
        <span data-testid="drawer-bug-test-missing" className="text-ui-sm text-status-warning">
          {FIELDS_COPY.bugTestMissing}
        </span>
      ) : (
        <div data-testid="drawer-bug-test" className="flex w-full min-w-0 flex-col gap-1 text-ui-sm">
          <span className="break-words font-mono text-text">{proof.testFile}</span>
          <span className="break-words text-text-muted">{proof.testName}</span>
          <span className="break-words font-mono text-text-muted">{proof.command}</span>
          <span className="text-text-muted">{FIELDS_COPY.failedBefore}</span>
          <pre className="max-h-32 overflow-auto rounded bg-surface-2 p-1.5 font-mono text-ui-xs whitespace-pre-wrap">{proof.failedBefore}</pre>
          <span className="text-text-muted">{FIELDS_COPY.passedAfter}</span>
          <pre className="max-h-32 overflow-auto rounded bg-surface-2 p-1.5 font-mono text-ui-xs whitespace-pre-wrap">{proof.passedAfter}</pre>
        </div>
      )}
    </DetailRow>
  );
}
