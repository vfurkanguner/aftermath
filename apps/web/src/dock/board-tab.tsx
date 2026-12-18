import { type DockPanelParams, decodeDockPanelParams, isBoardIcon } from "@aftermath/contracts";
import type { IDockviewPanelHeaderProps } from "dockview-react";
import { useCardAwaitsApproval, useCardRunsLive, useProject } from "@/data/store";
import { StatusGlyph } from "@/components/run-lamp";
import { DockTab } from "./dock-tab";

const LABEL = "Board";
const APPROVAL_HINT = "A card is waiting for your approval";
const liveHint = (n: number): string => `${n} ${n === 1 ? "card is" : "cards are"} running now`;

/**
 * A board's dock tab (UI v2, DockTabs.dc.html): the board's icon (its P8a icon, else the kanban
 * icon) and its project's name ("Board" until the workspace knows it), and a muted mono count:
 * the project's cards whose agent is working right now (a card chat running or waiting for
 * approval), read from the workspace stream so it stays live while the board is hidden. Nothing
 * at zero; on the shown tab, a small neutral pill. A needs-you glyph while any card waits for
 * approval.
 */
export function BoardTab({ api, params }: IDockviewPanelHeaderProps<DockPanelParams>) {
  const p = decodeDockPanelParams(params);
  const projectId = p?.kind === "board" ? p.projectId : "";
  const project = useProject(projectId);
  const needsApproval = useCardAwaitsApproval(projectId);
  const live = useCardRunsLive(projectId);
  const label = project?.name ?? LABEL;
  const title = project === undefined ? LABEL : `${LABEL} · ${project.name}`;

  return (
    <DockTab
      api={api}
      icon={isBoardIcon(project?.icon) ? project.icon : "board"}
      showIcon
      label={label}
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
            // On the shown tab, a small neutral pill: 16 px tall, 5 px insets, the hover wash.
            className="shrink-0 font-mono text-ui-xs text-text-muted tabular-nums group-data-[shown=true]/tab:inline-flex group-data-[shown=true]/tab:h-4 group-data-[shown=true]/tab:items-center group-data-[shown=true]/tab:rounded-md group-data-[shown=true]/tab:bg-sidebar-hover group-data-[shown=true]/tab:px-1.25"
          >
            {live}
          </span>
        ) : null
      }
    />
  );
}
