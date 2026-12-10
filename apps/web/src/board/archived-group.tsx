import { archivedHeading, RESTORE_LABEL } from "@aftermath/contracts";
import { memo, useState } from "react";
import { setCardArchived, useArchivedIds, useBoardCard } from "@/data/board";
import { useBoardActions } from "./board-context";
import { Icon } from "@/components/ui/icon";

/*
 * Archived (2026-12-07): the Backlog's archived cards (the owner's Archive, or a cancel from the
 * owner's chat), folded into one group at the bottom of the column, closed by default. A cancelled
 * card asks nothing of the owner, so it is never in "Needs you". Each row opens the card (its
 * history is kept) and offers "Restore to Backlog": the only way back, and it starts nothing.
 */

const ArchivedRow = memo(function ArchivedRow({ projectId, cardId }: { projectId: string; cardId: string }) {
  const card = useBoardCard(projectId, cardId);
  const { openDrawer } = useBoardActions();
  const [busy, setBusy] = useState(false);
  if (card === undefined) return null;
  return (
    <li data-testid="board-archived-row" data-card-id={cardId} className="flex min-w-0 items-center gap-2 py-0.5 text-[12px]">
      <button
        type="button"
        data-testid="board-archived-open"
        onClick={() => openDrawer(cardId)}
        className="h-6 min-w-0 flex-1 truncate text-left text-text-muted hover:text-text hover:underline"
        title={card.title}
      >
        {card.title}
      </button>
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
    </li>
  );
});

/** Nothing at all while the Backlog has no archived card. */
export const ArchivedGroup = memo(function ArchivedGroup({ projectId }: { projectId: string }) {
  const ids = useArchivedIds(projectId);
  const [open, setOpen] = useState(false);
  if (ids.length === 0) return null;
  const chevron = open ? "chevronDown" : "chevronRight";
  const heading = archivedHeading(ids.length);
  return (
    <section
      data-testid="board-archived"
      data-count={ids.length}
      data-open={open ? "true" : "false"}
      aria-label={heading}
      className="mx-2 mb-2 shrink-0 rounded-md border border-border px-2 py-0.5"
    >
      <button
        type="button"
        data-testid="board-archived-toggle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex h-7 w-full items-center gap-1.5 text-left text-[12px] text-text-muted hover:text-text"
      >
        <Icon name="archive" size="sm" className="shrink-0" aria-hidden="true" />
        <span data-testid="board-archived-title">{heading}</span>
        <Icon name={chevron} size="sm" className="ml-auto shrink-0" aria-hidden="true" />
      </button>
      {open ? (
        <ul className="max-h-48 overflow-y-auto">
          {ids.map((id) => (
            <ArchivedRow key={id} projectId={projectId} cardId={id} />
          ))}
        </ul>
      ) : null}
    </section>
  );
});
