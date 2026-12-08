import { type DockPanelParams, decodeDockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelHeaderProps } from "dockview-react";
import { LayoutDashboardIcon } from "lucide-react";
import { useCardAwaitsApproval, useProject } from "@/data/store";
import { RunLamp } from "@/components/run-lamp";
import { DockTab } from "./dock-tab";

const TITLE_PREFIX = "Board";
const APPROVAL_HINT = "A card is waiting for your approval";

/** A board's dock tab: `Board · <project>`, with a dot while any of its cards needs approval. */
export function BoardTab({ api, params }: IDockviewPanelHeaderProps<DockPanelParams>) {
  const p = decodeDockPanelParams(params);
  const projectId = p?.kind === "board" ? p.projectId : "";
  const project = useProject(projectId);
  const needsApproval = useCardAwaitsApproval(projectId);
  const title = project === undefined ? TITLE_PREFIX : `${TITLE_PREFIX} · ${project.name}`;

  return (
    <DockTab
      api={api}
      icon={LayoutDashboardIcon}
      title={title}
      attrs={{ "data-kind": "board", "data-project-id": projectId || undefined }}
      leading={
        needsApproval ? (
          <RunLamp
            state="needs-you"
            data-testid="dock-tab-needs-approval"
            title={APPROVAL_HINT}
            aria-label={APPROVAL_HINT}
          />
        ) : null
      }
    />
  );
}
