import { type DockPanelParams, decodeDockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelHeaderProps } from "dockview-react";
import { useProject } from "@/data/store";
import { useTerminalExited, useTerminalInputLost } from "@/terminal/terminal-client";
import { StatusGlyph } from "@/components/run-lamp";
import { DockTab } from "./dock-tab";

const TITLE_PREFIX = "Terminal";
const INPUT_LOST_HINT = "Some input could not be delivered";
const EXITED_HINT = "The shell exited";

/**
 * A terminal's dock tab: the terminal-window icon and `Terminal · <project>`; a failed glyph when
 * input was lost, a muted idle glyph once its shell exited (UI v2 status glyphs, not dots).
 */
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
      icon="terminal"
      showIcon
      title={title}
      attrs={{
        "data-kind": "terminal",
        "data-terminal-id": terminalId,
        "data-input-lost": inputLost ? "true" : undefined,
      }}
      leading={
        inputLost ? (
          <StatusGlyph state="failed" data-testid="dock-tab-input-lost" label={INPUT_LOST_HINT} />
        ) : exited ? (
          <StatusGlyph state="idle" data-testid="dock-tab-exited" label={EXITED_HINT} />
        ) : null
      }
    />
  );
}
