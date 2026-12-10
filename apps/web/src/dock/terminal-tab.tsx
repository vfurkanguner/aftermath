import { type DockPanelParams, decodeDockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelHeaderProps } from "dockview-react";
import { SquareTerminalIcon } from "lucide-react";
import { useProject } from "@/data/store";
import { useTerminalExited, useTerminalInputLost } from "@/terminal/terminal-client";
import { DockTab } from "./dock-tab";

const TITLE_PREFIX = "Terminal";
const INPUT_LOST_HINT = "Some input could not be delivered";

/** A terminal's dock tab: `Terminal · <project>`, with a muted dot once its shell exited. */
export function TerminalTab({ api, params }: IDockviewPanelHeaderProps<DockPanelParams>) {
  const p = decodeDockPanelParams(params);
  const project = useProject(p?.kind === "terminal" ? p.projectId : "");
  const exited = useTerminalExited(api.id);
  const terminalId = p?.kind === "terminal" ? p.terminalId : undefined;
  const inputLost = useTerminalInputLost(terminalId);
  const given = p?.kind === "terminal" ? p.title : undefined;
  // The name the owner gave it (UI 6 Rename), else `Terminal · <project>`.
  const title = given ?? (project === undefined ? TITLE_PREFIX : `${TITLE_PREFIX} · ${project.name}`);

  return (
    <DockTab
      api={api}
      icon={SquareTerminalIcon}
      title={title}
      attrs={{
        "data-kind": "terminal",
        "data-terminal-id": terminalId,
        "data-input-lost": inputLost ? "true" : undefined,
      }}
      leading={
        inputLost ? (
          <span
            data-testid="dock-tab-input-lost"
            title={INPUT_LOST_HINT}
            aria-label={INPUT_LOST_HINT}
            className="size-1.5 shrink-0 rounded-full bg-danger"
          />
        ) : exited ? (
          <span
            data-testid="dock-tab-exited"
            className="size-1.5 shrink-0 rounded-full bg-text-muted opacity-60"
          />
        ) : null
      }
    />
  );
}
