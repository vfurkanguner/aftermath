import { followUpsGroupHeading } from "@aftermath/contracts";
import { memo } from "react";
import { useBoardCard, useFollowUpIds } from "@/data/board";
import { BacklogGroup, BacklogGroupRow } from "./backlog-group";
import { useBoardActions } from "./board-context";

/*
 * Follow-ups (2026-12-08): the Backlog's follow-up cards (the minor and nit findings of approved
 * reviews, `kind: "follow-up"`), folded into one group, closed by default, like Archived (the same
 * `BacklogGroup` shell). They are never auto-pulled: the weekly "Collect follow-ups" task gathers
 * them into one To do card. Each row opens the card.
 */

const FollowUpRow = memo(function FollowUpRow({ projectId, cardId }: { projectId: string; cardId: string }) {
  const card = useBoardCard(projectId, cardId);
  const { openDrawer } = useBoardActions();
  if (card === undefined) return null;
  return <BacklogGroupRow testId="board-follow-ups" cardId={cardId} title={card.title} onOpen={() => openDrawer(cardId)} />;
});

/** Nothing at all while the Backlog has no follow-up card. */
export const FollowUpsGroup = memo(function FollowUpsGroup({ projectId }: { projectId: string }) {
  const ids = useFollowUpIds(projectId);
  return (
    <BacklogGroup
      testId="board-follow-ups"
      ids={ids}
      heading={followUpsGroupHeading(ids.length)}
      icon="followUps"
      row={(id) => <FollowUpRow key={id} projectId={projectId} cardId={id} />}
    />
  );
});
