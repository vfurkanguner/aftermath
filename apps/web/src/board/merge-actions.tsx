import type { CardMerge } from "@aftermath/contracts";
import { useCallback, useState } from "react";
import { Textarea } from "@/components/ui/textarea";
import { closeMergedCard, mergeCard, moveCard, revertCardMerge } from "@/data/board";
import { ConfirmDialog } from "./confirm-dialog";
import {
  MARK_MERGED_AND_CLOSE,
  MERGE,
  REMOVE_FROM_MERGE_QUEUE,
  MERGING_BUTTON,
  REVERT,
  REVERT_CONFIRM,
  REVERT_REASON_LABEL,
  REVERT_TITLE,
  revertText,
} from "./merge-view";

const BUTTON_CLASS =
  "h-6 min-w-6 rounded-md border border-sidebar-line px-2 text-ui-xs text-text outline-none hover:bg-s3-fill focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50";

/** C3 §4 Merge (`card-merge`): a Done card the queue does not hold joins it as the owner's. */
export function CardMergeButton({ cardId }: { cardId: string }) {
  const [busy, setBusy] = useState(false);
  const onClick = useCallback(() => {
    if (busy) return;
    setBusy(true);
    void mergeCard(cardId).finally(() => setBusy(false));
  }, [cardId, busy]);
  return (
    <button type="button" data-testid="card-merge" disabled={busy} onClick={onClick} className={BUTTON_CLASS}>
      {busy ? MERGING_BUTTON : MERGE}
    </button>
  );
}

/**
 * AFT-561: a card in Merge the queue holds or refused: "Remove from merge queue" (`card-unqueue`,
 * back to Code Review) and "Mark merged and close" (`card-close-merged`, to Done; the server
 * allows it only when the card's branch is already on its base).
 */
export function CardLeaveMergeQueueButtons({ cardId }: { cardId: string }) {
  const [busy, setBusy] = useState(false);
  const run = useCallback(
    (action: () => Promise<unknown>) => {
      if (busy) return;
      setBusy(true);
      void action().finally(() => setBusy(false));
    },
    [busy],
  );
  return (
    <>
      <button
        type="button"
        data-testid="card-unqueue"
        disabled={busy}
        onClick={() => run(() => moveCard(cardId, "review", 0))}
        className={BUTTON_CLASS}
      >
        {REMOVE_FROM_MERGE_QUEUE}
      </button>
      <button
        type="button"
        data-testid="card-close-merged"
        disabled={busy}
        onClick={() => run(() => closeMergedCard(cardId))}
        className={BUTTON_CLASS}
      >
        {MARK_MERGED_AND_CLOSE}
      </button>
    </>
  );
}

/**
 * C3 §3 Revert (`card-revert`) on a merged card, after a confirmation with an optional reason
 * (it goes on the "Fix: …" card the revert opens in Todo).
 */
export function CardRevertButton({ cardId, merge }: { cardId: string; merge: CardMerge }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("");
  const onConfirm = useCallback(() => {
    if (busy) return;
    setBusy(true);
    void revertCardMerge(cardId, reason).then((ok) => {
      setBusy(false);
      if (ok) {
        setConfirming(false);
        setReason("");
      }
    });
  }, [cardId, reason, busy]);
  return (
    <>
      <button
        type="button"
        data-testid="card-revert"
        disabled={busy}
        onClick={() => setConfirming(true)}
        className={BUTTON_CLASS}
      >
        {REVERT}
      </button>
      <ConfirmDialog
        open={confirming}
        title={REVERT_TITLE}
        description={revertText(merge.mergedSha)}
        confirmLabel={REVERT_CONFIRM}
        danger
        busy={busy}
        testId="card-revert-confirm"
        onConfirm={onConfirm}
        onCancel={() => {
          if (!busy) setConfirming(false);
        }}
      >
        <label className="flex flex-col gap-1">
          <span className="text-ui-sm text-text">{REVERT_REASON_LABEL}</span>
          <Textarea
            data-testid="card-revert-reason"
            value={reason}
            disabled={busy}
            rows={3}
            className="text-ui-sm md:text-ui-sm"
            onChange={(e) => setReason(e.target.value)}
          />
        </label>
      </ConfirmDialog>
    </>
  );
}
