import { type DockPanelParams, decodeDockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelProps } from "dockview-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { setExited } from "@/terminal/terminal-client";
import { call } from "@/data/connection";
import { TerminalLimitRelief } from "@/side/side-terminal-relief";
import { type TerminalExit, XtermView } from "@/terminal/xterm-view";
import {
  type AccountOpenFailure,
  actionOfTitle,
  forgetAccountOpen,
  hasAccountOpenRequest,
  isAccountOpenError,
  openAccountPty,
} from "./account-terminal-open";
import { focusTerminalIn, openAccountTerminal } from "./dock-store";

/** The size a PTY opens with is estimated from the panel; the view sends the measured one. */
const CELL_WIDTH_ESTIMATE_PX = 7.2;
const CELL_HEIGHT_ESTIMATE_PX = 15;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

const FAILURE_COPY: Record<AccountOpenFailure, string> = {
  "account-missing": "This account no longer exists",
  "account-invalid": "This account can no longer be used",
  limit: "Too many terminals open",
  unavailable: "The terminal could not be started",
  disconnected: "Not connected to the Aftermath server",
  error: "The terminal could not be opened",
};
const ENDED_COPY = "Terminal ended";
const REOPEN_LABEL = "Re-open";

type PanelState = "opening" | "live" | "ended" | "failed";

const estimate = (px: number, cell: number, fallback: number): number =>
  px > 0 ? Math.floor(px / cell) : fallback;

/**
 * An account's login or logout shell: one PTY running the agent's `auth <action>` with the
 * account's environment. Never shows or reads credentials: it is only a terminal. A panel
 * restored after a restart has no shell any more: it says so and offers a fresh one.
 */
export function AccountTerminalPanel(props: IDockviewPanelProps<DockPanelParams>) {
  const panelId = props.api.id;
  const decoded = useMemo(() => decodeDockPanelParams(props.params), [props.params]);
  const params = decoded?.kind === "account-terminal" ? decoded : null;
  const accountId = params?.accountId;
  const terminalId = params?.terminalId;
  const rootRef = useRef<HTMLDivElement>(null);
  const [failure, setFailure] = useState<AccountOpenFailure | null>(null);
  const [exit, setExit] = useState<TerminalExit | "gone" | null>(null);
  const action = actionOfTitle(props.api.title);

  // No PTY yet and one was asked for: open it (single-flight, so a StrictMode double mount
  // spawns one shell). A panel nobody asked for (a restored one) has no shell and opens none.
  useEffect(() => {
    if (accountId === undefined || terminalId !== undefined || !hasAccountOpenRequest(panelId))
      return;
    let cancelled = false;
    const root = rootRef.current;
    const cols = estimate(root?.clientWidth ?? 0, CELL_WIDTH_ESTIMATE_PX, DEFAULT_COLS);
    const rows = estimate(root?.clientHeight ?? 0, CELL_HEIGHT_ESTIMATE_PX, DEFAULT_ROWS);
    void openAccountPty(panelId, accountId, action, cols, rows).then((result) => {
      if (cancelled) return;
      if (isAccountOpenError(result)) {
        forgetAccountOpen(panelId);
        setFailure(result.reason);
        return;
      }
      props.api.updateParameters({
        kind: "account-terminal",
        accountId,
        terminalId: result.terminalId,
      });
      forgetAccountOpen(panelId);
    });
    return () => {
      cancelled = true;
    };
  }, [panelId, accountId, terminalId, action, props.api]);

  // Focus goes into xterm when the panel is activated, and when its view first mounts active.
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
      // A login or logout just ended: check the account as Check would, so Settings and the
      // composer show its new status and who it is now (opening this terminal cleared that).
      if (accountId !== undefined) void call((c) => c.CheckAccountLogin({ accountId }));
    },
    [panelId, accountId],
  );
  const onGone = useCallback(() => {
    setExit((prev) => (prev === null ? "gone" : prev));
    setExited(panelId, true);
    if (accountId !== undefined) void call((c) => c.CheckAccountLogin({ accountId }));
  }, [panelId, accountId]);
  const reopen = useCallback(() => {
    if (accountId === undefined) return;
    // The ended shell's panel closes (its PTY is dead; closing is idempotent on the server).
    props.api.close();
    openAccountTerminal(accountId, action);
  }, [accountId, action, props.api]);

  if (params === null) return null;
  // A panel with no shell, no request to open one and no failure is a restored, stale panel.
  const stale = terminalId === undefined && failure === null && !hasAccountOpenRequest(panelId);
  const state: PanelState =
    failure !== null
      ? "failed"
      : stale || exit !== null
        ? "ended"
        : terminalId === undefined
          ? "opening"
          : "live";
  const exitCode = exit !== null && exit !== "gone" ? exit.exitCode : null;

  return (
    <div
      ref={rootRef}
      data-testid="terminal-panel"
      data-kind="account"
      data-panel-id={panelId}
      data-account-id={accountId}
      data-terminal-id={terminalId}
      data-state={state}
      className="relative flex h-full min-h-0 flex-col bg-terminal-bg py-1 pl-2"
    >
      {terminalId !== undefined ? (
        <div className="min-h-0 flex-1">
          <XtermView terminalId={terminalId} onExit={onExit} onGone={onGone} />
        </div>
      ) : null}
      {state === "ended" || state === "failed" ? (
        <div
          data-testid="account-terminal-ended"
          className="absolute right-3 bottom-3 flex items-center gap-3 rounded border border-border bg-surface px-2.5 py-1 text-[12px] text-text-muted"
        >
          <span>
            {state === "failed" && failure !== null
              ? FAILURE_COPY[failure]
              : `${ENDED_COPY}${exitCode !== null ? ` (code ${exitCode})` : ""}`}
          </span>
          <button
            type="button"
            data-testid="account-terminal-reopen"
            onClick={reopen}
            className="h-6 rounded-md bg-surface-2 px-2.5 text-[12px] text-text hover:bg-border"
          >
            {REOPEN_LABEL}
          </button>
          {state === "failed" && failure === "limit" ? <TerminalLimitRelief onFreed={reopen} /> : null}
        </div>
      ) : null}
    </div>
  );
}
