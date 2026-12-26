import type { CardWorkflowView } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { useBoardCard } from "@/data/board";
import { call } from "@/data/connection";
import { CardWorkflowDetails, hasWorkflowContent } from "./workflow-view";

/**
 * Fetches `GetCardWorkflow` for the open card and renders its workflow details inside `CardDrawer`'s
 * Overview › Details list. Renders nothing when no workflow data exists for the card.
 */
export function WorkflowSection({
  projectId,
  cardId,
  refreshKey,
}: {
  readonly projectId: string;
  readonly cardId: string;
  readonly refreshKey?: string;
}) {
  const [view, setView] = useState<CardWorkflowView | null>(null);
  const parent = useBoardCard(projectId, view?.stackedOn?.parentCardId ?? "");

  useEffect(() => {
    let active = true;
    void call((c) => c.GetCardWorkflow({ cardId })).then((res) => {
      if (!active) return;
      if (res.ok) setView(res.value);
    });
    return () => {
      active = false;
    };
  }, [cardId, refreshKey]);

  if (view === null || !hasWorkflowContent(view)) return null;
  return <CardWorkflowDetails view={view} parentTitle={parent?.title} />;
}
