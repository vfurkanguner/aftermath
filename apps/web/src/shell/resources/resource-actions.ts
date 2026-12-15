import type { ResourceGroup } from "@aftermath/contracts";
import { call } from "@/data/connection";
import { interrupt } from "@/data/store";
import { openThread, revealTerminal } from "@/dock/dock-store";
import { openCardTarget } from "@/spotlight/openers";
import { closeTerminal } from "@/terminal/terminal-client";
import { groupActions } from "./resources-model";

/*
 * What a Resources row's Stop and Reveal do: the stops the board and the chat already use (the
 * board's StopCard, the chat's InterruptTurn), a terminal's own close, and for an orphan the
 * server's verified stop (`StopOrphanProcess`: only while it is still that orphan). No raw kill.
 */

/** Stops what `g` is; resolves once the server answered. */
export const stopGroup = async (g: ResourceGroup): Promise<void> => {
  const { stop } = groupActions(g);
  switch (stop) {
    case "card":
      if (g.cardId !== null) {
        // The board's own stop (toast on failure); loaded on demand so the shell stays light.
        const { stopCard } = await import("@/data/board");
        await stopCard(g.cardId);
      }
      return;
    case "turn":
      if (g.threadId !== null) await interrupt(g.threadId);
      return;
    case "orphan":
      await call((c) => c.StopOrphanProcess({ pid: g.rootPid, startedAt: g.startedAt }));
      return;
    case "terminal":
      if (g.terminalId !== null) closeTerminal(g.terminalId);
      return;
    case null:
      return;
  }
};

/** Opens `g`'s card or chat, or shows its terminal's panel. */
export const revealGroup = (g: ResourceGroup): void => {
  const { reveal } = groupActions(g);
  if (reveal === "card" && g.cardId !== null && g.projectId !== null) openCardTarget(g.cardId, g.projectId);
  else if (reveal === "chat" && g.threadId !== null && g.projectId !== null) openThread(g.threadId, g.projectId);
  else if (reveal === "terminal" && g.terminalId !== null) revealTerminal(g.terminalId);
};

/** Whether Reveal can do anything for `g` (a terminal with no panel in this window cannot). */
export const canReveal = (g: ResourceGroup): boolean => {
  const { reveal } = groupActions(g);
  if (reveal === "card" || reveal === "chat") return g.projectId !== null;
  return reveal === "terminal";
};
