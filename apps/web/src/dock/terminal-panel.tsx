import { type DockPanelParams, decodeDockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelProps } from "dockview-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type TerminalFailReason,
  forgetOpen,
  isOpenError,
  openPtyFor,
  setExited,
  setTerminalFailed,
} from "@/terminal/terminal-client";
import {
  TerminalOverlays,
  type TerminalState,
  estimateTerminalSize,
  useBusyHint,
} from "@/terminal/terminal-overlays";
import { type TerminalExit, XtermView } from "@/terminal/xterm-view";
import { TerminalLimitRelief } from "@/side/side-terminal-relief";
import { focusTerminalIn } from "./dock-store";

/** One dock panel: one PTY, opened on first mount and attached from then on. */
export function TerminalPanel(props: IDockviewPanelProps<DockPanelParams>) {
  const panelId = props.api.id;
  const decoded = useMemo(() => decodeDockPanelParams(props.params), [props.params]);
  const params = decoded?.kind === "terminal" ? decoded : null;
  const terminalId = params?.terminalId;
  const rootRef = useRef<HTMLDivElement>(null);
  const [failure, setFailure] = useState<TerminalFailReason | null>(null);
  const [exit, setExit] = useState<TerminalExit | "gone" | null>(null);
  const { busy, onInputRefused } = useBusyHint();
  /** Bumped to open again after the limit's offer freed terminals. */
  const [attempt, setAttempt] = useState(0);

  // No PTY yet: open one (single-flight, so a StrictMode double mount spawns one shell).
  useEffect(() => {
    if (params === null || terminalId !== undefined) return;
    let cancelled = false;
    const { cols, rows } = estimateTerminalSize(rootRef.current);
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
  }, [panelId, params, terminalId, props.api, attempt]);

  // The tab menu tells a shell that failed to open from one still starting.
  useEffect(() => {
    setTerminalFailed(panelId, failure !== null);
    return () => setTerminalFailed(panelId, false);
  }, [panelId, failure]);

  const retry = useCallback(() => {
    setFailure(null);
    setAttempt((n) => n + 1);
  }, []);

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
    failure !== null
      ? "failed"
      : terminalId === undefined
        ? "opening"
        : exit !== null
          ? "exited"
          : "live";
  const exitCode = exit !== null && exit !== "gone" ? exit.exitCode : null;

  return (
    <div
      ref={rootRef}
      data-testid="terminal-panel"
      data-panel-id={panelId}
      data-project-id={params.projectId}
      data-terminal-id={terminalId}
      data-state={state}
      className="relative flex h-full min-h-0 flex-col bg-terminal-bg py-1 pl-2"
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
      <TerminalOverlays
        state={state}
        busy={busy}
        exitCode={exitCode}
        failure={failure}
        failureAction={failure === "limit" ? <TerminalLimitRelief onFreed={retry} /> : null}
      />
    </div>
  );
}
