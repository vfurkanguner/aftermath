import { call } from "@/data/connection";
import { getThreadMeta } from "@/data/store";
import { getSideLayout, toggleRight } from "@/side/side-layout-store";
import { openTabOfKind, setTabTerminal } from "@/side/side-tabs-store";

/*
 * AFT-644: when an SSH host needs the owner (a password or second factor, or the chat's agent to be
 * signed in there), the machine picker opens a terminal in the chat's side panel with the command
 * typed at the prompt, never run: the owner reads it and presses Return (the `terminal_open` way).
 * Credentials are never copied: the owner signs in on the remote themselves.
 */

/** The shell's prompt needs a moment before typed text lands on it (as `terminal_open` waits). */
const PROMPT_DELAY_MS = 600;
const START = { cols: 100, rows: 30 } as const;

/** The command a host's sign-in needs, per agent: ssh there and run the agent's own login. */
const LOGIN: Readonly<Record<string, string>> = { claude: "claude auth login", codex: "codex login", antigravity: "agy login --no-browser", muse: "muse login" };
export const signInCommand = (alias: string, agent: string): string => `ssh -t ${alias} ${LOGIN[agent] ?? LOGIN.claude}`;

/** `ssh <alias>`, for a host that asks for a password or a second factor. */
export const sshCommand = (alias: string): string => `ssh ${alias}`;

/** Whether the chat can hold a terminal (one in a project: the shell starts in its folder). */
export const canOpenTerminal = (threadId: string): boolean => (getThreadMeta(threadId)?.projectId ?? null) !== null;

/** Opens a terminal in the chat's side panel with `command` typed at its prompt. */
export const openTerminalWith = async (threadId: string, command: string): Promise<boolean> => {
  const projectId = getThreadMeta(threadId)?.projectId ?? null;
  if (projectId === null) return false;
  const opened = await call((c) => c.OpenTerminal({ projectId, threadId, ...START }));
  if (!opened.ok) return false;
  const { terminalId } = opened.value;
  const tabId = openTabOfKind(threadId, "terminal");
  setTabTerminal(threadId, tabId, terminalId);
  if (!getSideLayout().rightOpen) toggleRight();
  setTimeout(() => void call((c) => c.WriteTerminal({ terminalId, data: command })), PROMPT_DELAY_MS);
  return true;
};
