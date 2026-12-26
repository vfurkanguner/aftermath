/*
 * Home v2 (the empty dock): the words behind its status pill and its terminal row. Pure, so they are unit-tested apart from the screen.
 */

/**
 * The status pill's parts, `["3 agents at work", "2 need you"]`: the first reads in the text
 * colour, the rest muted. Empty while nothing runs and nothing waits (no pill).
 */
export const statusPillParts = (running: number, needsYou: number): string[] => {
  const parts: string[] = [];
  if (running > 0) parts.push(`${running} ${running === 1 ? "agent" : "agents"} at work`);
  if (needsYou > 0) parts.push(`${needsYou} ${needsYou === 1 ? "needs" : "need"} you`);
  return parts;
};

/** "3 agents at work · 2 need you"; null while nothing runs and nothing waits (no pill). */
export const statusPillText = (running: number, needsYou: number): string | null => {
  const parts = statusPillParts(running, needsYou);
  return parts.length === 0 ? null : parts.join(" · ");
};

/** "1 session from your terminal"; null when there is none (no row). */
export const terminalRowText = (sessions: number): string | null =>
  sessions <= 0 ? null : `${sessions} ${sessions === 1 ? "session" : "sessions"} from your terminal`;

/** The terminal row's muted detail: "Claude Code · 1h" (the newest session's last write). */
export const terminalRowDetail = (ago: string | null): string => (ago === null ? "Claude Code" : `Claude Code · ${ago}`);
