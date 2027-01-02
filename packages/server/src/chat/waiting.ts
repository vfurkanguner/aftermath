import { basename } from "node:path";
import { ADD_REPO_TOOL, BOT_TOOLS, botTool, addRepoAsk, COMPUTER_ACCESS_TOOL, DEVICE_INSTALL_TOOL, PLAN_TOOL, QUESTION_TOOL, type ThreadWaiting } from "@aftermath/contracts";

/*
 * What a waiting thread asks of the owner, in a few plain words, for the "Needs you" list: a pending
 * request said without opening its thread. Pure.
 */

const TEXT_MAX = 160;
/** A longer call is read and answered in its thread: the list never offers to allow what it cut. */
export const WAITING_DETAIL_MAX = 600;

const clip = (text: string): string => (text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX - 1)}…` : text);
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
/** "Push 3 commits" → "push 3 commits"; "SSH into it" stays. */
const lowerFirst = (text: string): string => (/^[A-Z][a-z]/.test(text) ? `${text[0]!.toLowerCase()}${text.slice(1)}` : text);

const field = (input: unknown, key: string): string | undefined => {
  if (typeof input !== "object" || input === null) return undefined;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
};

const firstQuestion = (input: unknown): string | undefined => {
  if (typeof input !== "object" || input === null) return undefined;
  const questions = (input as Record<string, unknown>).questions;
  return Array.isArray(questions) ? field(questions[0], "question") : undefined;
};

const FILE_VERB: Readonly<Record<string, string>> = { Edit: "edit", MultiEdit: "edit", NotebookEdit: "edit", Write: "write", Read: "read", LS: "look in" };

/** What a bot asks with its own tools: the number may come as words. */
const botWants = (toolName: string, input: unknown): string | undefined => {
  const raw = (input as { readonly number?: unknown } | null)?.number;
  const at = typeof raw === "number" || typeof raw === "string" ? `#${raw}` : "an issue";
  const title = field(input, "title");
  switch (toolName) {
    case botTool(BOT_TOOLS.label):
      return `label ${at}`;
    case botTool(BOT_TOOLS.close):
      return `close ${at}`;
    case botTool(BOT_TOOLS.comment):
      return `write on ${at}`;
    case botTool(BOT_TOOLS.answerSlack):
      return "answer in Slack";
    case botTool(BOT_TOOLS.work):
      return title === undefined ? "start on something" : `start on “${oneLine(title)}”`;
    case botTool(BOT_TOOLS.handOver):
      return title === undefined ? "hand something over" : `hand over “${oneLine(title)}”`;
    case botTool(BOT_TOOLS.useKey):
      return `use your ${oneLine(field(input, "key") ?? "")} key: ${oneLine(field(input, "what") ?? `${String((input as { readonly method?: unknown }).method)} ${field(input, "path") ?? ""}`)}`;
    default:
      return undefined;
  }
};

const wants = (what: string, detail?: string): Omit<ThreadWaiting, "requestId"> => ({
  kind: "approval",
  text: clip(`Wants to ${what}`),
  ...(detail === undefined || detail.length > WAITING_DETAIL_MAX ? {} : { detail }),
});

export const waitingWords = (toolName: string, input: unknown): Omit<ThreadWaiting, "requestId"> => {
  if (toolName === QUESTION_TOOL) return { kind: "question", text: clip(oneLine(firstQuestion(input) ?? "Has a question for you")) };
  if (toolName === PLAN_TOOL) return { kind: "plan", text: "Has a plan for you to read" };
  if (toolName === COMPUTER_ACCESS_TOOL) return wants("use apps on this Mac");
  if (toolName === ADD_REPO_TOOL) return wants(`change ${addRepoAsk(input).repo} too`);
  if (toolName === DEVICE_INSTALL_TOOL) return wants("install a build on a device");
  const bot = botWants(toolName, input);
  if (bot !== undefined) return wants(bot);
  const command = field(input, "command");
  if (toolName === "Bash" && command !== undefined) {
    const description = field(input, "description");
    return wants(description === undefined ? "run a command" : lowerFirst(oneLine(description)).replace(/[.]+$/, ""), command);
  }
  const path = field(input, "file_path") ?? field(input, "notebook_path") ?? field(input, "path");
  const verb = FILE_VERB[toolName];
  if (verb !== undefined && path !== undefined) return wants(`${verb} ${basename(path)}`, path);
  const url = field(input, "url");
  if (toolName === "WebFetch" && url !== undefined) return wants("open a web page", url);
  const query = field(input, "query");
  if (toolName === "WebSearch" && query !== undefined) return wants("search the web", query);
  return wants(`use ${toolName.startsWith("mcp__") ? toolName.split("__").slice(1).join(" ").replace(/[-_]+/g, " ") : toolName}`);
};
