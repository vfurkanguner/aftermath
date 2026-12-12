import { BOARD_JOIN_COPY, type BoardSharing, boardJoinTitle, type SharedBoard } from "@aftermath/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { joinSharedBoard, keepBoardLocal, useBoardSharing } from "@/data/board-sharing";

/** The board a banner offers: a local board's offer, else none (already shared, or nothing to join). */
export const offerOf = (sharing: BoardSharing | undefined): SharedBoard | null => (sharing?.mode === "local" ? sharing.offer : null);

/** The banner itself, from its offer (nothing without one). */
export function BoardJoinBannerView({
  offer,
  busy,
  onJoin,
  onKeepLocal,
}: {
  offer: SharedBoard | null;
  busy: boolean;
  onJoin: () => void;
  onKeepLocal: () => void;
}) {
  if (offer === null) return null;
  const title = boardJoinTitle(offer.orgName);
  return (
    <section data-testid="board-join-banner" data-board-id={offer.boardId} aria-label={title} className="px-4 pb-2">
      <div className="flex min-h-11 items-center gap-3 rounded-md border border-status-info-border bg-status-info-bg px-3 py-2 text-ui-sm text-text">
        <Icon name="cloud" size="sm" className="shrink-0 text-status-info" aria-hidden="true" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span data-testid="board-join-title" className="truncate font-medium" title={title}>
            {title}
          </span>
          <span data-testid="board-join-body" className="truncate text-ui-xs text-text-muted">
            {BOARD_JOIN_COPY.body}
          </span>
        </span>
        <Button type="button" variant="secondary" size="xs" data-testid="board-join-keep-local" disabled={busy} onClick={onKeepLocal}>
          {BOARD_JOIN_COPY.keepLocal}
        </Button>
        <Button type="button" size="xs" data-testid="board-join-join" disabled={busy} onClick={onJoin}>
          {BOARD_JOIN_COPY.join}
        </Button>
      </div>
    </section>
  );
}

/**
 * UI v2, Goal 5 (artboard `current-V2BoardJoin`): when one of the owner's organizations shares a
 * board for this project's git remote, a banner under the toolbar offers it: "Acme shares a board
 * for this repo" with Join board / Keep local. Joining keeps every local card. Nothing shows while
 * the board is local with no offer, or already shared.
 */
export function BoardJoinBanner({ projectId }: { projectId: string }) {
  const offer = offerOf(useBoardSharing(projectId));
  const [busy, setBusy] = useState(false);
  return (
    <BoardJoinBannerView
      offer={offer}
      busy={busy}
      onJoin={() => {
        if (offer === null) return;
        setBusy(true);
        void joinSharedBoard(projectId, offer.boardId).finally(() => setBusy(false));
      }}
      onKeepLocal={() => {
        if (offer !== null) void keepBoardLocal(projectId, offer.boardId);
      }}
    />
  );
}
