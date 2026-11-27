import { type DockPanelParams, decodeDockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelProps } from "dockview-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type TerminalFailReason,
  forgetOpen,
  isOpenError,
  openPtyFor,
  setExited,
} from "@/terminal/terminal-client";
import { type TerminalExit, XtermView } from "@/terminal/xterm-view";
import { focusTerminalIn } from "./dock-store";

/** The size a PTY opens with is estimated from the panel; the view sends the measured one. */
const CELL_WIDTH_ESTIMATE_PX = 7.2;
const CELL_HEIGHT_ESTIMATE_PX = 15;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
/** How long the "Terminal busy" hint stays after input was refused. */
const BUSY_HINT_MS = 2_000;

const FAILURE_COPY: Record<TerminalFailReason, string> = {
  "cwd-missing": "Project folder is missing",
  limit: "Too many terminals open",
  "spawn-failed": "The shell could not be started",
  "helper-not-executable": "The terminal helper is not executable",
  "project-missing": "Project not found",
  error: "The terminal could not be opened",
};

type TerminalState = "opening" | "live" | "exited" | "failed";

const estimate = (px: number, cell: number, fallback: number): number =>
  px > 0 ? Math.floor(px / cell) : fallback;

/** One dock panel: one PTY, opened on first mount and attached from then on. */
export function TerminalPanel(props: IDockviewPanelProps<DockPanelParams>) {
  const panelId = props.api.id;
  const decoded = useMemo(() => decodeDockPanelParams(props.params), [props.params]);
  const params = decoded?.kind === "terminal" ? decoded : null;
  const terminalId = params?.terminalId;
  const rootRef = useRef<HTMLDivElement>(null);
  const [failure, setFailure] = useState<TerminalFailReason | null>(null);
  const [exit, setExit] = useState<TerminalExit | "gone" | null>(null);
  const [busy, setBusy] = useState(false);
  const busyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (busyTimer.current !== null) clearTimeout(busyTimer.current);
    },
    [],
  );
  const onInputRefused = useCallback(() => {
    setBusy(true);
    if (busyTimer.current !== null) clearTimeout(busyTimer.current);
    busyTimer.current = setTimeout(() => {
      busyTimer.current = null;
      setBusy(false);
    }, BUSY_HINT_MS);
  }, []);

  // No PTY yet: open one (single-flight, so a StrictMode double mount spawns one shell).
  useEffect(() => {
    if (params === null || terminalId !== undefined) return;
    let cancelled = false;
    const root = rootRef.current;
    const cols = estimate(root?.clientWidth ?? 0, CELL_WIDTH_ESTIMATE_PX, DEFAULT_COLS);
    const rows = estimate(root?.clientHeight ?? 0, CELL_HEIGHT_ESTIMATE_PX, DEFAULT_ROWS);
    void openPtyFor(panelId, params, cols, rows).then((result) => {
      if (cancelled) return;
      if (isOpenError(result)) {
        forgetOpen(panelId);
        setFailure(result.reason);
        return;
      }
      props.api.updateParameters({ ...params, terminalId: result.terminalId });
      forgetOpen(panelId);
    });
    return () => {
      cancelled = true;
    };
  }, [panelId, params, terminalId, props.api]);

  // A new terminal id (never in practice) starts over.
  useEffect(() => {
    setExit(null);
  }, [terminalId]);

  // Focus goes into xterm when the panel is activated, and when its view first mounts active.
  // A tab click activates the panel on pointerdown, then focuses the tab itself: the focus waits
  // a frame so the keyboard ends up in xterm.
  useEffect(() => {
    let frame: number | null = null;
    const focus = (): void => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = null;
        const root = rootRef.current;
        if (root !== null && props.api.isActive) focusTerminalIn(root);
      });
    };
    if (terminalId !== undefined && props.api.isActive) focus();
    const sub = props.api.onDidActiveChange((e) => {
      if (e.isActive) focus();
    });
    return () => {
      sub.dispose();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [props.api, terminalId]);

  const onExit = useCallback(
    (e: TerminalExit) => {
      setExit(e);
      setExited(panelId, true);
    },
    [panelId],
  );
  const onGone = useCallback(() => {
    setExit((prev) => (prev === null ? "gone" : prev));
    setExited(panelId, true);
  }, [panelId]);

  if (params === null) return null;
  const state: TerminalState =
    failure !== null ? "failed" : terminalId === undefined ? "opening" : exit !== null ? "exited" : "live";
  const exitCode = exit !== null && exit !== "gone" ? exit.exitCode : null;

  return (
    <div
      ref={rootRef}
      data-testid="terminal-panel"
      data-panel-id={panelId}
      data-project-id={params.projectId}
      data-terminal-id={terminalId}
      data-state={state}
      className="relative flex h-full min-h-0 flex-col bg-[#0d0d0d] py-1 pl-2"
    >
      {terminalId !== undefined ? (
        <div className="min-h-0 flex-1">
          <XtermView
            terminalId={terminalId}
            onExit={onExit}
            onGone={onGone}
            onInputRefused={onInputRefused}
          />
        </div>
      ) : null}
      {busy && state === "live" ? (
        <div
          data-testid="terminal-busy"
          className="absolute top-2 right-3 rounded border border-border bg-surface px-2.5 py-1 text-[12px] text-text-muted"
        >
          Terminal busy: input not sent
        </div>
      ) : null}
      {state === "exited" ? (
        <div
          data-testid="terminal-exited"
          className="absolute right-3 bottom-3 rounded border border-border bg-surface px-2.5 py-1 text-[12px] text-text-muted"
        >
          {`Terminal exited${exitCode !== null ? ` (code ${exitCode})` : ""}`}
        </div>
      ) : null}
      {state === "failed" && failure !== null ? (
        <div className="flex flex-1 items-center justify-center">
          <div data-testid="terminal-failed" className="text-[13px] text-text-muted">
            {FAILURE_COPY[failure]}
          </div>
        </div>
      ) : null}
    </div>
  );
}
