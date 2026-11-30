import { useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { call } from "@/data/connection";
import { chatHasPanel, closeDockTerminalsOf, useDockState } from "@/dock/dock-store";
import { closeTerminal } from "@/terminal/terminal-client";
import { closeTab, sideTerminalTabs, subscribeSideTabs } from "./side-tabs-store";

/*
 * Column PTYs are held for as long as their tab exists, out of sight once their chat's dock tab
 * is closed, yet they count toward the server's terminal limit and keep a worktree from being
 * removed (final review I3). These make them reachable: a chat's terminals end on request (a
 * refused worktree removal offers it), and at the limit the column terminals of chats with no
 * dock tab are the first offered to close.
 */

/** How long a close may take to show in the server's terminal list. */
const CLOSE_SETTLE_MS = 5_000;
/** Between two looks at the server's terminal list while closes settle. */
const CLOSE_POLL_MS = 100;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The server's live terminals as `{terminalId, threadId}`, `null` when the call failed. */
const listTerminals = async (): Promise<
  readonly { readonly terminalId: string; readonly threadId: string | null }[] | null
> => {
  const r = await call((c) => c.ListTerminals({}));
  return r.ok ? r.value : null;
};

/** Waits (bounded) until no live terminal matches `gone`. */
const settle = async (
  gone: (t: { readonly terminalId: string; readonly threadId: string | null }) => boolean,
): Promise<void> => {
  const deadline = Date.now() + CLOSE_SETTLE_MS;
  for (;;) {
    const list = await listTerminals();
    if (list === null || !list.some(gone) || Date.now() >= deadline) return;
    await sleep(CLOSE_POLL_MS);
  }
};

/** Column terminal tabs whose chat has no dock panel now. */
const closedChatTerminals = () => sideTerminalTabs().filter((t) => !chatHasPanel(t.key));

/** Closes the column terminals of chats with no dock tab; resolves once the server let go of them. */
export const closeClosedChatTerminals = async (): Promise<number> => {
  const tabs = closedChatTerminals();
  const ids = new Set<string>();
  for (const t of tabs) {
    if (t.terminalId !== undefined) ids.add(t.terminalId);
    closeTab(t.key, t.tabId);
  }
  await settle((t) => ids.has(t.terminalId));
  return tabs.length;
};

/**
 * Ends every terminal of `threadId`: its column terminal tabs, its dock terminal panels, and any
 * PTY of that thread the server still lists. Resolves once the server lists none.
 */
export const closeChatTerminals = async (threadId: string): Promise<void> => {
  for (const t of sideTerminalTabs()) if (t.key === threadId) closeTab(t.key, t.tabId);
  closeDockTerminalsOf(threadId);
  const list = await listTerminals();
  for (const t of list ?? []) if (t.threadId === threadId) closeTerminal(t.terminalId);
  await settle((t) => t.threadId === threadId);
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
  const label = `Close ${count} side panel ${count === 1 ? "terminal" : "terminals"} of closed chats`;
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
