import type { BoardCard } from "@aftermath/contracts";
import { type MouseEvent, memo, useCallback, useState } from "react";
import { resumeCard } from "@/data/board";
import { cn } from "@/lib/utils";

const BADGE_BASE = "inline-flex h-5 items-center gap-1 rounded px-1.5 text-[11px] leading-none";
const MUTED = "bg-surface-2 text-text-muted";

/** Stops a press on a nested control from starting a drag or opening the drawer. */
const stop = (e: { stopPropagation(): void }): void => e.stopPropagation();

function ResumeButton({ cardId }: { cardId: string }) {
  const [busy, setBusy] = useState(false);
  const onClick = useCallback(
    (e: MouseEvent) => {
      e.stopPropagation();
      if (busy) return;
      setBusy(true);
      void resumeCard(cardId).finally(() => setBusy(false));
    },
    [cardId, busy],
  );
  return (
    <button
      type="button"
      data-testid="card-resume"
      disabled={busy}
      onPointerDown={stop}
      onKeyDown={stop}
      onClick={onClick}
      className="h-5 rounded border border-border px-1.5 text-[11px] text-text hover:bg-surface-2 disabled:opacity-50"
    >
      Resume
    </button>
  );
}

/** The card's run badge, its mode chip and its image count. */
export const CardBadges = memo(function CardBadges({
  cardId,
  badge,
  queuePosition,
  permissionMode,
  imageCount,
}: {
  cardId: string;
  badge: BoardCard["badge"];
  queuePosition: number | null;
  permissionMode: BoardCard["permissionMode"];
  imageCount: number;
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
        <>
          <span data-testid="card-badge" data-kind="interrupted" className={cn(BADGE_BASE, MUTED)}>
            Interrupted
          </span>
          <ResumeButton cardId={cardId} />
        </>
      ) : badge === "failed" ? (
        <>
          <span data-testid="card-badge" data-kind="failed" className={cn(BADGE_BASE, "bg-danger/15 text-danger")}>
            Failed
          </span>
          <ResumeButton cardId={cardId} />
        </>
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
          title={`${imageCount} ${imageCount === 1 ? "image" : "images"}`}
          className={cn(BADGE_BASE, "text-text-muted")}
        >
          {`${imageCount} ${imageCount === 1 ? "image" : "images"}`}
        </span>
      ) : null}
    </div>
  );
});
