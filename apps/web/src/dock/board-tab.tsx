import { type DockPanelParams, decodeDockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelHeaderProps } from "dockview-react";
import { useCardAwaitsApproval, useCardRunsLive, useProject } from "@/data/store";
import { StatusGlyph } from "@/components/run-lamp";
import { DockTab } from "./dock-tab";

const LABEL = "Board";
const APPROVAL_HINT = "A card is waiting for your approval";
const liveHint = (n: number): string => `${n} ${n === 1 ? "card is" : "cards are"} running now`;

/**
 * A board's dock tab (UI v2, DockTabs.dc.html): the kanban icon, "Board", and a muted mono count:
 * the project's cards whose agent is working right now (a card chat running or waiting for
 * approval), read from the workspace stream so it stays live while the board is hidden. Nothing
 * at zero. The project's name stays in the tooltip. A needs-you glyph while any card waits for
 * approval.
 */
export function BoardTab({ api, params }: IDockviewPanelHeaderProps<DockPanelParams>) {
  const p = decodeDockPanelParams(params);
  const projectId = p?.kind === "board" ? p.projectId : "";
  const project = useProject(projectId);
  const needsApproval = useCardAwaitsApproval(projectId);
  const live = useCardRunsLive(projectId);
  const title = project === undefined ? LABEL : `${LABEL} · ${project.name}`;

  return (
    <DockTab
      api={api}
      icon="board"
      showIcon
      label={LABEL}
      title={title}
      attrs={{ "data-kind": "board", "data-project-id": projectId || undefined }}
      leading={
        needsApproval ? (
          <StatusGlyph state="needs-you" data-testid="dock-tab-needs-approval" label={APPROVAL_HINT} />
        ) : null
      }
      trailing={
        live > 0 ? (
          <span
            data-testid="dock-tab-board-count"
            title={liveHint(live)}
            aria-label={liveHint(live)}
            className="shrink-0 font-mono text-ui-xs text-text-muted tabular-nums"
          >
            {live}
          </span>
        ) : null
      }
    />
  );
}
