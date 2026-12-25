import { useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { call } from "@/data/connection";
import { chatHasPanel, closeDockTerminalsOf, useDockState } from "@/dock/dock-store";
import { closeTerminal } from "@/terminal/terminal-client";
import { closeTab, panelTabs, sideTerminalTabs, subscribeSideTabs } from "./side-tabs-store";

/*
 * Column PTYs are held for as long as their tab exists, even once their chat's dock tab
 * is closed, and they count toward the server's terminal limit and keep a worktree from being
 * removed (final review I3). These make them reachable: a chat's terminals end on request (a
 * refused worktree removal offers it), and at the limit the column terminals of chats with no
 * dock tab are the first offered to close.
 */

/** The server's live terminals as `{terminalId, threadId}`, `null` when the call failed. */
const listTerminals = async (): Promise<
  readonly { readonly terminalId: string; readonly threadId: string | null }[] | null
> => {
  const r = await call((c) => c.ListTerminals({}));
  return r.ok ? r.value : null;
};

/**
 * Resolves once the server has let go of every one of `ids`. `CloseTerminal` answers only after
 * the shell is gone (until then it still counts toward the terminal limit), while `ListTerminals`
 * hides a terminal as soon as its close starts: waiting for the list to drop it reopened at the
 * limit under load, before the shells had exited (full run 3, side-terminal-limit-offers-close).
 * A close of a terminal already closing waits for the same end; one already gone answers at once.
 */
const closedOnServer = async (ids: Iterable<string>): Promise<void> => {
  await Promise.all([...ids].map((terminalId) => call((c) => c.CloseTerminal({ terminalId }))));
};

/** Column terminal tabs whose chat has no dock panel now, less the one the column shows. */
const closedChatTerminals = () => sideTerminalTabs().filter((t) => !chatHasPanel(t.key) && t.tabId !== panelTabs().activeId);

/** Closes the column terminals of chats with no dock tab; resolves once the server let go of them. */
export const closeClosedChatTerminals = async (): Promise<number> => {
  const tabs = closedChatTerminals();
  const ids = new Set<string>();
  for (const t of tabs) {
    if (t.terminalId !== undefined) ids.add(t.terminalId);
    closeTab(t.key, t.tabId);
  }
  await closedOnServer(ids);
  return tabs.length;
};

/**
 * Ends every terminal of `threadId`: its column terminal tabs, its dock terminal panels, and any
 * PTY of that thread the server still lists. Resolves once the server has let go of all of them
 * (listed before anything closes, since a closing terminal leaves the list at once).
 */
export const closeChatTerminals = async (threadId: string): Promise<void> => {
  const ids = new Set<string>();
  for (const t of (await listTerminals()) ?? []) if (t.threadId === threadId) ids.add(t.terminalId);
  for (const t of sideTerminalTabs()) {
    if (t.key !== threadId) continue;
    if (t.terminalId !== undefined) ids.add(t.terminalId);
    closeTab(t.key, t.tabId);
  }
  closeDockTerminalsOf(threadId);
  for (const id of ids) closeTerminal(id);
  await closedOnServer(ids);
};

const countSnapshot = (): number => closedChatTerminals().length;

/**
 * Shown under "Too many terminals open": offers to close the column terminals of closed chats,
 * then hands over to `onFreed` (the failed surface opens again). Nothing when there are none.
 */
export function TerminalLimitRelief({ onFreed }: { onFreed: () => void }) {
  // The count follows both the tab sets and the dock (a chat's tab opening or closing).
  useDockState();
  const count = useSyncExternalStore(subscribeSideTabs, countSnapshot);
  const [busy, setBusy] = useState(false);
  if (count === 0) return null;
  const label = `Close ${count} side panel ${count === 1 ? "terminal" : "terminals"} of closed threads`;
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      data-testid="terminal-limit-relief"
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void closeClosedChatTerminals().then(() => {
          setBusy(false);
          onFreed();
        });
      }}
    >
      {label}
    </Button>
  );
}
