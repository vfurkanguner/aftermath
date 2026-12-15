import { useCallback, useEffect, useRef, useState } from "react";
import { type ActiveChat, focusTerminalIn } from "@/dock/dock-store";
import {
  type TerminalFailReason,
  addKnownTerminalIds,
  closeTerminal,
  forgetOpen,
  isOpenError,
  openPtyFor,
  releasePanel,
} from "@/terminal/terminal-client";
import {
  TerminalOverlays,
  type TerminalState,
  estimateTerminalSize,
  useBusyHint,
} from "@/terminal/terminal-overlays";
import { type TerminalExit, XtermView } from "@/terminal/xterm-view";
import { SIDE_PANEL_ID } from "./ids";
import { startSideTerminalHolds } from "./side-terminal-holds";
import { TerminalLimitRelief } from "./side-terminal-relief";
import {
  type SideTab,
  allSideTerminalIds,
  keyOfTab,
  onTabClosed,
  setTabFailed,
  setTabTerminal,
} from "./side-tabs-store";

/*
 * A column terminal tab (side panels, Task 3): one PTY per tab, in the chat's checkout (the server
 * resolves the working directory from the project and thread, as for a dock terminal). The view
 * mounts only while its tab is the active chat's active tab; the PTY lives until the tab closes.
 */

/** The open's single-flight key: a column tab's PTY never shares one with a dock panel. */
const openKey = (tabId: string): string => `side:${tabId}`;

/**
 * A tab whose open failed keeps its failure until it closes, whether its view is mounted or not:
 * coming back to the chat shows the failure again and never retries on its own (a retry is the
 * owner's: close the tab, open a new one).
 */
const failedOpens = new Map<string, TerminalFailReason>();

let hooked = false;
/**
 * Once, before the first column PTY is opened: the stray sweep of a retried open spares every
 * terminal a column tab holds, and a closed tab ends its PTY (or the one its open still waits
 * for). Not at module load: this module sits in an import cycle with the tab store (store ->
 * kinds -> this), so the store's bindings may not exist yet when this module is evaluated.
 */
const hookLifecycle = (): void => {
  if (hooked) return;
  hooked = true;
  addKnownTerminalIds(allSideTerminalIds);
  startSideTerminalHolds();
  onTabClosed((tab) => {
    failedOpens.delete(tab.id);
    releasePanel(openKey(tab.id), tab.terminalId);
    if (tab.terminalId !== undefined) closeTerminal(tab.terminalId);
  });
};

export function SideTerminal({ chat, tab }: { chat: ActiveChat; tab: SideTab }) {
  const terminalId = tab.terminalId;
  const rootRef = useRef<HTMLDivElement>(null);
  const [failure, setFailure] = useState<TerminalFailReason | null>(
    () => failedOpens.get(tab.id) ?? null,
  );
  const [exit, setExit] = useState<TerminalExit | "gone" | null>(null);
  const { busy, onInputRefused } = useBusyHint();
  /** Bumped to open again after the limit's offer freed terminals. */
  const [attempt, setAttempt] = useState(0);
  const projectId = chat.projectId;
  const threadId = chat.threadId;

  // No PTY yet: open one for the chat that asked. The answer lands in this tab whether or not the
  // view is still mounted (a chat switch mid-open unmounts it), wherever its set lives by then (a
  // draft promoted meanwhile); a tab closed meanwhile has its PTY closed by the close hook.
  useEffect(() => {
    if (terminalId !== undefined || failedOpens.has(tab.id)) return;
    hookLifecycle();
    let unmounted = false;
    const key = openKey(tab.id);
    const { cols, rows } = estimateTerminalSize(rootRef.current);
    const params = {
      kind: "terminal" as const,
      projectId,
      ...(threadId === null ? {} : { threadId }),
    };
    void openPtyFor(key, params, cols, rows).then((result) => {
      if (isOpenError(result)) {
        forgetOpen(key);
        // Kept only while the tab exists: a tab closed meanwhile records nothing.
        const owner = keyOfTab(tab.id);
        if (owner !== null) {
          failedOpens.set(tab.id, result.reason);
          setTabFailed(owner, tab.id, true);
        }
        if (!unmounted) setFailure(result.reason);
        return;
      }
      const owner = keyOfTab(tab.id);
      if (owner === null) return;
      setTabTerminal(owner, tab.id, result.terminalId, result.shell);
      forgetOpen(key);
    });
    return () => {
      unmounted = true;
    };
  }, [tab.id, terminalId, projectId, threadId, attempt]);

  const retry = useCallback(() => {
    failedOpens.delete(tab.id);
    const owner = keyOfTab(tab.id);
    if (owner !== null) setTabFailed(owner, tab.id, false);
    setFailure(null);
    setAttempt((n) => n + 1);
  }, [tab.id]);

  // A new terminal id (never in practice) starts over.
  useEffect(() => {
    setExit(null);
  }, [terminalId]);

  // The keyboard goes into the shell when the view appears while the column has the focus (a card
  // just chosen, a tab clicked), or nothing has it.
  useEffect(() => {
    if (terminalId === undefined) return;
    const frame = requestAnimationFrame(() => {
      const root = rootRef.current;
      const active = document.activeElement;
      const columnFocused =
        active === null ||
        active === document.body ||
        document.getElementById(SIDE_PANEL_ID)?.contains(active) === true;
      if (root !== null && columnFocused) focusTerminalIn(root);
    });
    return () => cancelAnimationFrame(frame);
  }, [terminalId]);

  const onExit = useCallback((e: TerminalExit) => setExit(e), []);
  const onGone = useCallback(() => setExit((prev) => (prev === null ? "gone" : prev)), []);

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
      data-testid="side-terminal"
      data-tab-id={tab.id}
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
