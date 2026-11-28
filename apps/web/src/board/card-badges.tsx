import type { BoardCard } from "@aftermath/contracts";
import { memo, useCallback, useState } from "react";
import { useAccounts } from "@/data/accounts";
import { resumeCard } from "@/data/board";
import { cn } from "@/lib/utils";

const BADGE_BASE = "inline-flex h-5 items-center gap-1 rounded px-1.5 text-[11px] leading-none";
const MUTED = "bg-surface-2 text-text-muted";

/** Resume of an interrupted or failed card (`card-resume`); a sibling of the card's handle. */
export function CardResume({ cardId }: { cardId: string }) {
  const [busy, setBusy] = useState(false);
  const onClick = useCallback(() => {
    if (busy) return;
    setBusy(true);
    void resumeCard(cardId).finally(() => setBusy(false));
  }, [cardId, busy]);
  return (
    <button
      type="button"
      data-testid="card-resume"
      disabled={busy}
      onClick={onClick}
      className="h-5 rounded border border-border px-1.5 text-[11px] text-text hover:bg-surface-2 disabled:opacity-50"
    >
      Resume
    </button>
  );
}

const ACCOUNT_NEEDS_LOGIN = "Account needs login";

/**
 * A failed card whose account needs login says so. The board snapshot carries no `last_error`,
 * so this reads the account's status (kept by the same login failure) through the shared list.
 */
function AccountNeedsLogin({ accountId }: { accountId: string }) {
  const needs = useAccounts()?.find((a) => a.id === accountId)?.status === "needs-login";
  if (!needs) return null;
  return (
    <span data-testid="card-account-badge" className={cn(BADGE_BASE, "bg-danger/15 text-danger")}>
      {ACCOUNT_NEEDS_LOGIN}
    </span>
  );
}

/** The card's run badge, its mode chip and its image count: text only, nothing interactive. */
export const CardBadges = memo(function CardBadges({
  badge,
  queuePosition,
  permissionMode,
  imageCount,
  accountId,
}: {
  badge: BoardCard["badge"];
  queuePosition: number | null;
  permissionMode: BoardCard["permissionMode"];
  imageCount: number;
  accountId: string;
}) {
  if (badge === null && permissionMode === "auto" && imageCount === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5">
      {badge === "starting" ? (
        <span data-testid="card-badge" data-kind="starting" className={cn(BADGE_BASE, MUTED)}>
          Starting…
        </span>
      ) : badge === "queued" ? (
        <span data-testid="card-badge" data-kind="queued" className={cn(BADGE_BASE, MUTED)}>
          {queuePosition === null ? "Queued" : `Queued #${queuePosition}`}
        </span>
      ) : badge === "running" ? (
        <span data-testid="card-badge" data-kind="running" className={cn(BADGE_BASE, MUTED, "text-text")}>
          <span aria-hidden="true" className="board-running-dot size-1.5 rounded-full bg-ok" />
          Running
        </span>
      ) : badge === "needs-approval" ? (
        <span
          data-testid="card-badge"
          data-kind="needs-approval"
          className={cn(BADGE_BASE, "bg-accent text-accent-foreground ring-1 ring-text-muted/40")}
        >
          Needs approval
        </span>
      ) : badge === "interrupted" ? (
        <span data-testid="card-badge" data-kind="interrupted" className={cn(BADGE_BASE, MUTED)}>
          Interrupted
        </span>
      ) : badge === "failed" ? (
        <span data-testid="card-badge" data-kind="failed" className={cn(BADGE_BASE, "bg-danger/15 text-danger")}>
          Failed
        </span>
      ) : null}
      {badge === "failed" ? <AccountNeedsLogin accountId={accountId} /> : null}
      {permissionMode !== "auto" ? (
        <span data-testid="card-mode-chip" className={cn(BADGE_BASE, "border border-border text-text-muted")}>
          {permissionMode}
        </span>
      ) : null}
      {imageCount > 0 ? (
        <span
          data-testid="card-image-count"
          data-count={imageCount}
          className={cn(BADGE_BASE, "text-text-muted")}
        >
          {`${imageCount} ${imageCount === 1 ? "image" : "images"}`}
        </span>
      ) : null}
    </div>
  );
});
