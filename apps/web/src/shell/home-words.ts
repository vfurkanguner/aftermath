import { isGeneralProject, type ProjectKind, type Thread } from "@aftermath/contracts";

/*
 * Home v2 (the empty dock): the words and picks behind its status pill, its "Pick up where you
 * left off" cards and its terminal row. Pure, so they are unit-tested apart from the screen.
 */

/** How many chats "Pick up where you left off" shows. */
export const RECENT_LIMIT = 3;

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

/**
 * A "Pick up" card's words: its status ("Needs you", "Running", else the project's name) and its
 * activity line ("Wants your approval", "Working", else the worktree branch or "Idle").
 */
export const recentCardWords = (
  thread: Pick<Thread, "status" | "worktree">,
  projectName: string,
): { readonly status: string; readonly activity: string } => {
  if (thread.status === "awaiting-approval") return { status: "Needs you", activity: `Wants your approval · ${projectName}` };
  if (thread.status === "running") return { status: "Running", activity: `Working · ${projectName}` };
  const branch = thread.worktree?.branch;
  return { status: projectName, activity: branch === undefined ? "Idle" : `Idle · ${branch}` };
};

export interface RecentChat {
  readonly thread: Thread;
  readonly projectName: string;
}

/**
 * The owner's own chats last touched, newest first: root chats only. A card's chat, a sub-chat,
 * an unattended run and a hidden chat are the board's or another chat's, not something to pick up.
 */
export const recentChats = (
  projects: ReadonlyArray<{ readonly project: { readonly name: string; readonly kind?: ProjectKind }; readonly threads: ReadonlyArray<Thread> }>,
  limit = RECENT_LIMIT,
): RecentChat[] =>
  projects
    .flatMap(({ project, threads }) =>
      threads
        .filter((t) => !t.hidden && t.parentThreadId === null && t.card === undefined && t.unattended !== true)
        .map((thread) => ({ thread, projectName: isGeneralProject(project) ? "Daily thread" : project.name })),
    )
    .sort((a, b) => Date.parse(b.thread.updatedAt) - Date.parse(a.thread.updatedAt))
    .slice(0, limit);
