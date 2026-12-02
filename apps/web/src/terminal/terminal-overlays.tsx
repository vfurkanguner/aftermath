import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import type { TerminalFailReason } from "./terminal-client";

/*
 * What every terminal surface (a dock terminal panel, a side column terminal tab) shows over its
 * xterm: the "busy" hint after refused input, the "exited" badge and the failure copy. One copy
 * of each, so the two surfaces never drift apart.
 */

/** The size a PTY opens with is estimated from its box; the view sends the measured one. */
const CELL_WIDTH_ESTIMATE_PX = 7.2;
const CELL_HEIGHT_ESTIMATE_PX = 15;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
/** How long the "Terminal busy" hint stays after input was refused. */
const BUSY_HINT_MS = 2_000;

export const TERMINAL_FAILURE_COPY: Record<TerminalFailReason, string> = {
  "cwd-missing": "Project folder is missing",
  limit: "Too many terminals open",
  "spawn-failed": "The shell could not be started",
  "helper-not-executable": "The terminal helper is not executable",
  "project-missing": "Project not found",
  "owner-only": "Only the owner can open a terminal on this Mac",
  error: "The terminal could not be opened",
};

export type TerminalState = "opening" | "live" | "exited" | "failed";

const estimate = (px: number, cell: number, fallback: number): number =>
  px > 0 ? Math.floor(px / cell) : fallback;

/** The cols and rows a PTY opens with, estimated from the element it will be drawn in. */
export const estimateTerminalSize = (root: HTMLElement | null): { cols: number; rows: number } => ({
  cols: estimate(root?.clientWidth ?? 0, CELL_WIDTH_ESTIMATE_PX, DEFAULT_COLS),
  rows: estimate(root?.clientHeight ?? 0, CELL_HEIGHT_ESTIMATE_PX, DEFAULT_ROWS),
});

/** `busy` is true for a while after the view refused input; `onInputRefused` starts it. */
export const useBusyHint = (): { busy: boolean; onInputRefused: () => void } => {
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  const onInputRefused = useCallback(() => {
    setBusy(true);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      setBusy(false);
    }, BUSY_HINT_MS);
  }, []);
  return { busy, onInputRefused };
};

/** The overlays of one terminal surface, by its state. */
export function TerminalOverlays({
  state,
  busy,
  exitCode,
  failure,
  failureAction,
}: {
  state: TerminalState;
  busy: boolean;
  exitCode: number | null;
  failure: TerminalFailReason | null;
  /** Shown under the failure copy (the limit's offer to close hidden terminals). */
  failureAction?: ReactNode;
}) {
  return (
    <>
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
        <div className="flex flex-1 flex-col items-center justify-center gap-3">
          <div data-testid="terminal-failed" className="text-[13px] text-text-muted">
            {TERMINAL_FAILURE_COPY[failure]}
          </div>
          {failureAction}
        </div>
      ) : null}
    </>
  );
}
