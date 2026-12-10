import { archivedHeading, RESTORE_LABEL } from "@aftermath/contracts";
import { memo, useState } from "react";
import { setCardArchived, useArchivedIds, useBoardCard } from "@/data/board";
import { BacklogGroup, BacklogGroupRow } from "./backlog-group";
import { useBoardActions } from "./board-context";

/*
 * Archived (2026-12-07): the Backlog's archived cards (the owner's Archive, or a cancel from the
 * owner's chat), folded into one group at the bottom of the column, closed by default (the shared
 * `BacklogGroup` shell). A cancelled card asks nothing of the owner, so it is never in "Needs
 * you". Each row opens the card (its history is kept) and offers "Restore to Backlog": the only
 * way back, and it starts nothing.
 */

const ArchivedRow = memo(function ArchivedRow({ projectId, cardId }: { projectId: string; cardId: string }) {
  const card = useBoardCard(projectId, cardId);
  const { openDrawer } = useBoardActions();
  const [busy, setBusy] = useState(false);
  if (card === undefined) return null;
  return (
    <BacklogGroupRow testId="board-archived" cardId={cardId} title={card.title} onOpen={() => openDrawer(cardId)}>
      <button
        type="button"
        data-testid="board-archived-restore"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void setCardArchived(cardId, false).finally(() => setBusy(false));
        }}
        className="h-6 shrink-0 rounded border border-border px-2 text-[11px] text-text hover:bg-surface-2 disabled:opacity-50"
      >
        {RESTORE_LABEL}
      </button>
    </BacklogGroupRow>
  );
});

/** Nothing at all while the Backlog has no archived card. */
export const ArchivedGroup = memo(function ArchivedGroup({ projectId }: { projectId: string }) {
  const ids = useArchivedIds(projectId);
  return (
    <BacklogGroup
      testId="board-archived"
      ids={ids}
      heading={archivedHeading(ids.length)}
      icon="archive"
      row={(id) => <ArchivedRow key={id} projectId={projectId} cardId={id} />}
    />
  );
});
