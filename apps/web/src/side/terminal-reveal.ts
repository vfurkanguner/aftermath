import { terminalIdOfToolResult } from "@aftermath/contracts";
import type { RevealTarget } from "./side-reveal";
import { appendBackgroundTab, setTabTerminal, sideTabsOf } from "./side-tabs-store";

/**
 * The Terminal tab a `terminal_open` call opened (card AFT-548): the chat's tab already attached to
 * the terminal its result names, else a new background tab attached to it (its view attaches to
 * the running shell, as a restored tab does, and opens none of its own). Null when the result names
 * no terminal.
 */
export const terminalRevealTarget: RevealTarget = (chatKey, c) => {
  const terminalId = terminalIdOfToolResult(c.output);
  if (terminalId === null) return null;
  const existing = sideTabsOf(chatKey).find((t) => t.kind === "terminal" && t.terminalId === terminalId);
  if (existing !== undefined) return existing.id;
  const tabId = appendBackgroundTab(chatKey, "terminal");
  setTabTerminal(chatKey, tabId, terminalId);
  return tabId;
};
