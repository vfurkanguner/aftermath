import { followUpsGroupHeading } from "@aftermath/contracts";
import { memo, useState } from "react";
import { useBoardCard, useFollowUpIds } from "@/data/board";
import { useBoardActions } from "./board-context";
import { Icon } from "@/components/ui/icon";

/*
 * Follow-ups (2026-12-08): the Backlog's follow-up cards (the minor and nit findings of approved
 * reviews, `kind: "follow-up"`), folded into one group, closed by default, like Archived. They are
 * never auto-pulled: the weekly "Collect follow-ups" task gathers them into one To do card. Each row
 * opens the card.
 */

const FollowUpRow = memo(function FollowUpRow({ projectId, cardId }: { projectId: string; cardId: string }) {
  const card = useBoardCard(projectId, cardId);
  const { openDrawer } = useBoardActions();
  if (card === undefined) return null;
  return (
    <li data-testid="board-follow-ups-row" data-card-id={cardId} className="flex min-w-0 items-center gap-2 py-0.5 text-ui-sm">
      <button
        type="button"
        data-testid="board-follow-ups-open"
        onClick={() => openDrawer(cardId)}
        className="h-6 min-w-0 flex-1 truncate text-left text-text-muted hover:text-text hover:underline"
        title={card.title}
      >
        {card.title}
      </button>
    </li>
  );
});

/** Nothing at all while the Backlog has no follow-up card. */
export const FollowUpsGroup = memo(function FollowUpsGroup({ projectId }: { projectId: string }) {
  const ids = useFollowUpIds(projectId);
  const [open, setOpen] = useState(false);
  if (ids.length === 0) return null;
  const chevron = open ? "chevronDown" : "chevronRight";
  const heading = followUpsGroupHeading(ids.length);
  return (
    <section
      data-testid="board-follow-ups"
      data-count={ids.length}
      data-open={open ? "true" : "false"}
      aria-label={heading}
      className="mx-2 mb-2 shrink-0 rounded-md border border-border px-2 py-0.5"
    >
      <button
        type="button"
        data-testid="board-follow-ups-toggle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex h-7 w-full items-center gap-1.5 text-left text-ui-sm text-text-muted hover:text-text"
      >
        <Icon name="followUps" size="sm" className="shrink-0" aria-hidden="true" />
        <span data-testid="board-follow-ups-title">{heading}</span>
        <Icon name={chevron} size="sm" className="ml-auto shrink-0" aria-hidden="true" />
      </button>
      {open ? (
        <ul className="max-h-48 overflow-y-auto">
          {ids.map((id) => (
            <FollowUpRow key={id} projectId={projectId} cardId={id} />
          ))}
        </ul>
      ) : null}
    </section>
  );
});
