import type { BoardCard } from "@aftermath/contracts";
import { memo, useCallback, useState } from "react";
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
      className="h-6 min-w-6 rounded border border-border px-2 text-[11px] text-text hover:bg-surface-2 disabled:opacity-50"
    >
      Resume
    </button>
  );
}

const ACCOUNT_NEEDS_LOGIN = "Account needs login";
const WAITING_FOR_LOGIN = "Waiting for account login";

/** The card's run badge, its mode chip and its image count: text only, nothing interactive. */
export const CardBadges = memo(function CardBadges({
  badge,
  queuePosition,
  permissionMode,
  imageCount,
  failureReason,
  waitingFor,
}: {
  badge: BoardCard["badge"];
  queuePosition: number | null;
  permissionMode: BoardCard["permissionMode"];
  imageCount: number;
  failureReason: BoardCard["failureReason"];
  waitingFor: BoardCard["waitingFor"];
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
      {badge === "queued" && waitingFor === "account-login" ? (
        <span
          data-testid="card-waiting-for"
          data-kind="account-login"
          className={cn(BADGE_BASE, "border border-warn/50 text-warn")}
        >
          {WAITING_FOR_LOGIN}
        </span>
      ) : null}
      {badge === "failed" && failureReason === "account-login-required" ? (
        <span data-testid="card-account-badge" className={cn(BADGE_BASE, "bg-danger/15 text-danger")}>
          {ACCOUNT_NEEDS_LOGIN}
        </span>
      ) : null}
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
