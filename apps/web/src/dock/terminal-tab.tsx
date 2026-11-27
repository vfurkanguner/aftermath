import { type DockPanelParams, decodeDockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelHeaderProps } from "dockview-react";
import { useProject } from "@/data/store";
import { useTerminalExited } from "@/terminal/terminal-client";
import { DockTab } from "./dock-tab";

const TITLE_PREFIX = "Terminal";

/** A terminal's dock tab: `Terminal · <project>`, with a muted dot once its shell exited. */
export function TerminalTab({ api, params }: IDockviewPanelHeaderProps<DockPanelParams>) {
  const p = decodeDockPanelParams(params);
  const project = useProject(p?.projectId ?? "");
  const exited = useTerminalExited(api.id);
  const title = project === undefined ? TITLE_PREFIX : `${TITLE_PREFIX} · ${project.name}`;

  return (
    <DockTab
      api={api}
      title={title}
      attrs={{
        "data-kind": "terminal",
        "data-terminal-id": p?.kind === "terminal" ? p.terminalId : undefined,
      }}
      leading={
        exited ? (
          <span
            data-testid="dock-tab-exited"
            className="size-1.5 shrink-0 rounded-full bg-text-muted opacity-60"
          />
        ) : null
      }
    />
  );
}
