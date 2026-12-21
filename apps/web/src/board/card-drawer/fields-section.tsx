import {
  ACCEPTANCE_GATE_HINT,
  ACCEPTANCE_GATE_LABEL,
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
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { approveAcceptanceTests, setAcceptanceGate, setCardFields } from "@/data/board";
import { DETAIL_TRIGGER, DETAIL_TRIGGER_BOX, DetailRow } from "./detail-row";
import { acceptanceState, FIELDS_COPY, PRIORITY_ICON, priorityTitle, TYPE_ICON } from "./fields-view";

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
    <DetailRow label={FIELDS_COPY.priority} data-testid="drawer-meta-priority">
      <div className="flex min-w-0 flex-col items-start gap-1">
        <span className={DETAIL_TRIGGER_BOX}>
        <Select value={priority} disabled={busy} onValueChange={onChange}>
          <SelectTrigger
            data-testid="drawer-priority"
            data-priority={priority}
            aria-label={FIELDS_COPY.priority}
            title={CARD_PRIORITY_LABELS[priority]}
            size="sm"
            className={DETAIL_TRIGGER}
          >
            <span className="min-w-0 truncate text-left">
              <SelectValue />
            </span>
          </SelectTrigger>
          <SelectContent>
            {CARD_PRIORITIES.map((p) => (
              <SelectItem key={p} value={p} data-testid="drawer-priority-option" data-priority={p}>
                <span className="inline-flex min-w-0 items-center gap-2">
                  <Icon name={PRIORITY_ICON[p]} size="sm" aria-hidden="true" />
                  <span className="truncate">{CARD_PRIORITY_LABELS[p]}</span>
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        </span>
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
    <DetailRow label={FIELDS_COPY.type} data-testid="drawer-meta-type">
      <div className="flex min-w-0 flex-col items-start gap-1">
        <span className={DETAIL_TRIGGER_BOX}>
        <Select value={type ?? UNSET} disabled={busy} onValueChange={onChange}>
          <SelectTrigger
            data-testid="drawer-type"
            data-type={type ?? ""}
            aria-label={FIELDS_COPY.type}
            title={type === null ? FIELDS_COPY.typeUnsetHint : `${CARD_TYPE_LABELS[type]}: ${CARD_TYPE_COPY[type]}`}
            size="sm"
            className={DETAIL_TRIGGER}
          >
            <span className="min-w-0 truncate text-left">
              <SelectValue />
            </span>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={UNSET} data-testid="drawer-type-option" data-type="">
              {FIELDS_COPY.typeUnset}
            </SelectItem>
            {CARD_TYPES.map((t) => (
              <SelectItem key={t} value={t} data-testid="drawer-type-option" data-type={t} title={CARD_TYPE_COPY[t]}>
                <span className="inline-flex min-w-0 items-center gap-2">
                  <Icon name={TYPE_ICON[t]} size="sm" aria-hidden="true" />
                  <span className="truncate">{CARD_TYPE_LABELS[t]}</span>
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        </span>
        {type === null ? <span className="text-ui-sm text-text-muted">{FIELDS_COPY.typeUnsetHint}</span> : null}
      </div>
    </DetailRow>
  );
}

/**
 * AFT-609: a feature or bug card's acceptance tests (agent output, shown as text only), at a glance:
 * each test's name and what it checks; the owner's gate (wait for the OK before the code change)
 * and the OK itself.
 */
export function AcceptanceRow({ card }: { card: BoardCard }) {
  const [busy, setBusy] = useState(false);
  if (card.type !== "feature" && card.type !== "bug") return null;
  const acceptance = card.acceptance;
  const gate = card.acceptanceGate === true;
  const state = acceptanceState(card);
  const run = (action: () => Promise<boolean>) => {
    if (busy) return;
    setBusy(true);
    void action().finally(() => setBusy(false));
  };
  return (
    <DetailRow label={FIELDS_COPY.acceptance} data-testid="drawer-meta-acceptance">
      <div className="flex w-full min-w-0 flex-col gap-1.5 text-ui-sm">
        {acceptance === undefined ? (
          <span data-testid="drawer-acceptance-none" className="text-text-muted">
            {FIELDS_COPY.acceptanceNone}
          </span>
        ) : (
          <>
            <span data-testid="drawer-acceptance-state" data-approved={acceptance.approvedAt !== null} className="inline-flex items-center gap-2">
              <Icon
                name={acceptance.approvedAt !== null ? "check" : "warning"}
                size="sm"
                className={acceptance.approvedAt !== null ? "shrink-0 text-status-success" : "shrink-0 text-text-muted"}
                aria-hidden="true"
              />
              {state}
            </span>
            <ol data-testid="drawer-acceptance-tests" className="flex list-decimal flex-col gap-1 pl-4">
              {acceptance.tests.map((t, i) => (
                <li key={i} data-testid="drawer-acceptance-test" className="min-w-0">
                  <span className="break-words text-text">{t.name}</span>
                  <span className="block break-words text-text-muted">{t.checks}</span>
                  <span className="block break-words font-mono text-ui-xs text-text-muted">{`${t.kind} · ${t.file}`}</span>
                </li>
              ))}
            </ol>
            {acceptance.approvedAt === null ? (
              <Button
                data-testid="drawer-acceptance-approve"
                size="sm"
                variant="outline"
                className="w-fit"
                disabled={busy}
                onClick={() => run(() => approveAcceptanceTests(card.id))}
              >
                {FIELDS_COPY.acceptanceApprove}
              </Button>
            ) : null}
          </>
        )}
        <label className="inline-flex items-center gap-2 text-text-muted" title={ACCEPTANCE_GATE_HINT}>
          <Switch
            data-testid="drawer-acceptance-gate"
            checked={gate}
            disabled={busy}
            aria-label={ACCEPTANCE_GATE_LABEL}
            onCheckedChange={(on) => run(() => setAcceptanceGate(card.id, on))}
          />
          {FIELDS_COPY.acceptanceGate}
        </label>
      </div>
    </DetailRow>
  );
}

/** A bug card's regression test: what its agent recorded (agent output, shown as text only). */
export function BugTestRow({ card }: { card: BoardCard }) {
  if (card.type !== "bug") return null;
  const proof = card.bugProof;
  return (
    <DetailRow label={FIELDS_COPY.bugTest} data-testid="drawer-meta-bug-test">
      {proof === undefined ? (
        <span data-testid="drawer-bug-test-missing" className="inline-flex min-w-0 items-start gap-2 text-ui-sm text-status-warning">
          <Icon name="warning" size="sm" className="mt-0.5 shrink-0" aria-hidden="true" />
          {FIELDS_COPY.bugTestMissing}
        </span>
      ) : (
        <div data-testid="drawer-bug-test" className="flex w-full min-w-0 flex-col gap-1">
          <span className="inline-flex items-center gap-2">
            <Icon name="check" size="sm" className="shrink-0 text-status-success" aria-hidden="true" />
            {FIELDS_COPY.bugTestRecorded}
          </span>
          {/* What the agent recorded, as text only, one click away. */}
          <details className="text-ui-sm">
            <summary className="w-fit cursor-pointer rounded text-text-muted hover:text-text focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none">
              {FIELDS_COPY.bugTestShow}
            </summary>
            <div className="mt-1 flex flex-col gap-1">
              <span className="break-words font-mono text-text">{proof.testFile}</span>
              <span className="break-words text-text-muted">{proof.testName}</span>
              <span className="break-words font-mono text-text-muted">{proof.command}</span>
              <span className="text-text-muted">{FIELDS_COPY.failedBefore}</span>
              <pre className="max-h-32 overflow-auto rounded bg-s3-fill p-1.5 font-mono text-ui-xs whitespace-pre-wrap">{proof.failedBefore}</pre>
              <span className="text-text-muted">{FIELDS_COPY.passedAfter}</span>
              <pre className="max-h-32 overflow-auto rounded bg-s3-fill p-1.5 font-mono text-ui-xs whitespace-pre-wrap">{proof.passedAfter}</pre>
            </div>
          </details>
        </div>
      )}
    </DetailRow>
  );
}
