import { type DockPanelParams, decodeDockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelHeaderProps } from "dockview-react";
import { XIcon } from "lucide-react";
import { type MouseEvent, useEffect, useState } from "react";
import { useProject } from "@/data/store";
import { useTerminalExited } from "@/terminal/terminal-client";

const TITLE_PREFIX = "Terminal";
const MIDDLE_BUTTON = 1;

/** A terminal's dock tab: `Terminal · <project>`, a muted dot once it exited, a close button. */
export function TerminalTab({ api, params }: IDockviewPanelHeaderProps<DockPanelParams>) {
  const [active, setActive] = useState(api.isActive);
  useEffect(() => {
    setActive(api.isActive);
    const sub = api.onDidActiveChange((e) => setActive(e.isActive));
    return () => sub.dispose();
  }, [api]);

  const p = decodeDockPanelParams(params);
  const project = useProject(p?.projectId ?? "");
  const exited = useTerminalExited(api.id);
  const title = project === undefined ? TITLE_PREFIX : `${TITLE_PREFIX} · ${project.name}`;

  const close = (e: MouseEvent): void => {
    e.preventDefault();
    e.stopPropagation();
    api.close();
  };

  return (
    <div
      data-testid="dock-tab"
      data-kind="terminal"
      data-panel-id={api.id}
      data-terminal-id={p?.kind === "terminal" ? p.terminalId : undefined}
      data-active={active ? "true" : "false"}
      title={title}
      className="group/tab flex h-full max-w-[220px] items-center gap-2 pr-1.5 pl-3 text-[13px]"
      onMouseDown={(e) => {
        // No autoscroll cursor on a middle press.
        if (e.button === MIDDLE_BUTTON) e.preventDefault();
      }}
      onAuxClick={(e) => {
        if (e.button === MIDDLE_BUTTON) close(e);
      }}
    >
      {exited ? (
        <span
          data-testid="dock-tab-exited"
          className="size-1.5 shrink-0 rounded-full bg-text-muted opacity-60"
        />
      ) : null}
      <span className="min-w-0 flex-1 truncate">{title}</span>
      <button
        type="button"
        data-testid="dock-tab-close"
        aria-label="Close tab"
        className="flex size-5 shrink-0 items-center justify-center rounded text-text-muted hover:bg-surface-2 hover:text-text"
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={close}
      >
        <XIcon className="size-3.5" />
      </button>
    </div>
  );
}
