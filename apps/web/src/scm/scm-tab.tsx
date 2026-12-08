import { type DockPanelParams, decodeDockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelHeaderProps } from "dockview-react";
import { GitBranchIcon } from "lucide-react";
import { useProject } from "@/data/store";
import { DockTab } from "@/dock/dock-tab";

const TITLE_PREFIX = "Source Control";

/** The Source Control panel's dock tab: `Source Control · <project>`. */
export function ScmTab({ api, params }: IDockviewPanelHeaderProps<DockPanelParams>) {
  const p = decodeDockPanelParams(params);
  const projectId = p?.kind === "scm" ? p.projectId : "";
  const project = useProject(projectId);
  const title = project === undefined ? TITLE_PREFIX : `${TITLE_PREFIX} · ${project.name}`;
  return <DockTab api={api} title={title} icon={GitBranchIcon} attrs={{ "data-kind": "scm", "data-project-id": projectId || undefined }} />;
}
