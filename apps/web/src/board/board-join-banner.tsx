import { BOARD_COLUMNS } from "@aftermath/contracts";
import { useState } from "react";
import { useBoardSelect } from "@/data/board";
import { joinSharedBoard, keepBoardLocal, useBoardSharing } from "@/data/board-sharing";
import { BoardJoinBannerView, offerOf } from "./board-join-banner-view";

/** Every card the board shows (the local cards a join brings along). */
const countShown = (lists: Readonly<Record<string, readonly string[]>>): number => BOARD_COLUMNS.reduce((n, column) => n + (lists[column]?.length ?? 0), 0);

/**
 * UI v2, Goal 5: when one of the owner's organizations shares a board for this project's git
 * remote, a banner under the toolbar offers it, with Join board / Keep local. Joining keeps every
 * local card. Nothing shows while the board is local with no offer, or already shared.
 */
export function BoardJoinBanner({ projectId }: { projectId: string }) {
  const offer = offerOf(useBoardSharing(projectId));
  const localCards = useBoardSelect(projectId, countShown);
  const [busy, setBusy] = useState(false);
  return (
    <BoardJoinBannerView
      offer={offer}
      localCards={localCards}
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
