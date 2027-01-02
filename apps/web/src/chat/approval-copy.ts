import { AGENT_CONSULT_TOOL, CONSULT_SERVER_NAME, PEER_ASK_TOOL, approvalAccess } from "@aftermath/contracts";
import { botAsk } from "@/bots/bot-words";
import { baseName, isCheckCommand, mcpWords, pathsOf, stringField } from "./steps";

/**
 * The visible line under "Always allow this folder": the folder it remembers (it can be a whole
 * repo), and that it grants writes there too, even on a read ask.
 */
export const folderLine = (folder: string): string =>
  `Remembers ${folder}: reads and writes there stop asking.`;

/**
 * The visible line under "Always allow all worktrees of this repo" (a Claude Code worktree's ask):
 * the `.claude/worktrees` folder it remembers, worktrees made later included.
 */
export const worktreesLine = (folder: string): string =>
  `All worktrees: remembers ${folder}, new worktrees included.`;

/** The line under an approval card's title: why the request needs an answer. */
export const reasonLine = (part: {
  reason: "ask-mode" | "outside-cwd" | "device-install";
  toolName: string;
  path: string | null;
}): string | null => {
  const path = part.path ?? "unknown path";
  if (part.reason === "outside-cwd") {
    const access = approvalAccess(part.toolName);
    return access === "run"
      ? `Runs a command touching ${path}`
      : access === "read"
        ? `Reads outside the project: ${path}`
        : `Writes outside the project: ${path}`;
  }
  // A sandboxed chat's install; the app then runs on this Mac, outside the sandbox.
  return part.reason === "device-install"
    ? `Installs this build on the device (it runs outside the sandbox): ${path}`
    : null;
};

/** A Bash call's bare command (the code line's `$ git status`); null for any other call. */
export const bashCommand = (part: { readonly toolName: string; readonly input: unknown }): string | null => {
  if (part.toolName !== "Bash" || typeof part.input !== "object" || part.input === null) return null;
  const command = (part.input as Record<string, unknown>).command;
  return typeof command === "string" && command.length > 0 ? command : null;
};

/** Commands that delete, publish, or run what they fetch: shown at once, whatever the words above say. */
const OPEN_AT_ONCE = /\b(?:rm|rmdir|sudo|dd|mkfs|shred|chmod|chown|kill|killall|pkill|launchctl|crontab|eval|osascript|security|scp|rsync|ssh)\b|\bgit\s+(?:push|reset|clean|checkout|restore|rebase|branch\s+-D)\b|\b(?:publish|deploy)\b|--force\b|\|\s*(?:ba|z)?sh\b|\b(?:curl|wget)\b|>\s*\/|\n/;

export interface AskWords {
  /** "Run the checks?" */
  readonly title: string;
  /** Under the title: the whole path a file call names. */
  readonly line: string | null;
  /** The line is written for people, not a path or a command. */
  readonly prose?: boolean;
  /** What allowing it lets happen, where that is not plain from the title. */
  readonly note?: string;
  /** What the toggle opens. */
  readonly details: "command" | "change" | "details";
  /** The details start open: the words alone are not enough to answer on. */
  readonly open: boolean;
}

const ASK_VERB: Readonly<Record<string, string>> = { Edit: "Edit", MultiEdit: "Edit", NotebookEdit: "Edit", Write: "Write", Read: "Read", LS: "Look in" };
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const question = (words: string): string => `${words.replace(/[.?!]+$/, "")}?`;

/**
 * A permission request as a question in plain words. A command is asked for by its own description
 * (the agent's words); without one, by what the command plainly is, and the command itself is shown.
 */
export const askWords = (part: { readonly toolName: string; readonly input: unknown }): AskWords => {
  const call = { name: part.toolName, input: part.input };
  const command = bashCommand(part);
  if (command !== null) {
    const description = stringField(call, "description");
    const open = description === undefined || OPEN_AT_ONCE.test(command);
    const title = description ?? (isCheckCommand(command) ? "Run the checks" : "Run this command");
    return { title: question(clip(title, 120)), line: null, details: "command", open };
  }
  const verb = ASK_VERB[part.toolName];
  const path = stringField(call, "file_path") ?? stringField(call, "notebook_path") ?? stringField(call, "path");
  if (verb !== undefined && path !== undefined) {
    const paths = pathsOf(call);
    return {
      title: question(paths.length > 1 ? `${verb} ${paths.length} files` : `${verb} ${baseName(path)}`),
      line: paths.length > 1 ? paths.join("\n") : path,
      details: verb === "Edit" || verb === "Write" ? "change" : "details",
      open: false,
    };
  }
  const url = stringField(call, "url");
  if (part.toolName === "WebFetch" && url !== undefined) return { title: "Open this web page?", line: url, details: "details", open: false };
  const query = stringField(call, "query");
  if (part.toolName === "WebSearch" && query !== undefined) return { title: question(`Search the web for “${clip(query, 80)}”`), line: null, details: "details", open: false };
  if (part.toolName === `mcp__${CONSULT_SERVER_NAME}__${AGENT_CONSULT_TOOL}`) {
    const target = stringField(call, "agent");
    const known = target !== undefined && target !== "other";
    const who = known ? target.charAt(0).toUpperCase() + target.slice(1) : "another agent";
    const q = stringField(call, "question");
    return { title: question(`Ask ${who}`), line: q === undefined ? null : clip(q, 280), note: `${known ? who : "It"} can read this project. It cannot change anything.`, details: "details", open: false };
  }
  if (part.toolName === `mcp__${CONSULT_SERVER_NAME}__${PEER_ASK_TOOL}`) {
    const q = stringField(call, "question");
    return { title: question("Ask another thread"), line: q === undefined ? null : clip(q, 280), note: "Its agent can read this project. It cannot change anything.", details: "details", open: false };
  }
  const own = botAsk(part.toolName, part.input);
  if (own !== null) return { title: own.title, line: own.line, prose: true, details: "details", open: false };
  // A tool this app has no words for: its own name, and what it is given.
  return { title: question(`Use ${part.toolName.startsWith("mcp__") ? mcpWords(part.toolName) : part.toolName}`), line: null, details: "details", open: true };
};
