import { ADD_REPO_TOOL, addRepoAsk } from "@aftermath/contracts";
import { botStep } from "@/bots/bot-words";
import type { IconName } from "@/components/ui/icon-names";
import type { PartView } from "@/data/thread-view";
import { isConsultTool } from "./consult";
import { editDiff } from "./edit-diff";
import { baseName, type BatchKind, batchText, describedStep, hostOf, isCheckCommand, mcpWords, pathsOf, plainCommand, quoted, stepState, type StepState, stepText, stringField, type ToolPart } from "./steps";
import { toolSummary } from "./tool-summary";

/*
 * A step as its row draws it: the kind of work (an icon), what was done (`label`) and to what
 * (`detail`, quieter, cut with "…"). Only what the call carries; `stepText` is the same in one
 * sentence, for the places with room for one.
 */

export interface StepWords {
  readonly icon: IconName;
  readonly label: string;
  readonly detail?: string | undefined;
  /** Lines an edit added and removed. */
  readonly diff?: DiffCount | undefined;
}
export interface DiffCount {
  readonly added: number;
  readonly removed: number;
}

/** What `@aftermath/agent-acp` names a call whose kind has no tool of ours: its title is in the input. */
const UNKNOWN_TOOL = "Tool";

const ICON: Readonly<Record<string, IconName>> = {
  Bash: "terminal",
  Read: "fileText",
  NotebookRead: "fileText",
  LS: "fileText",
  Edit: "edit",
  MultiEdit: "edit",
  NotebookEdit: "edit",
  Write: "edit",
  Grep: "search",
  Glob: "search",
  WebSearch: "web",
  WebFetch: "web",
  Think: "thought",
  Skill: "skills",
};
const BATCH_ICON: Readonly<Record<BatchKind, IconName>> = { read: "fileText", edit: "edit", search: "search", command: "terminal" };
export const stepIcon = (name: string): IconName => (name.startsWith("mcp__") ? "mcp" : (ICON[name] ?? "tool"));

const pick = (state: StepState, running: string, done: string, failed: string): string => (state === "running" ? running : state === "done" ? done : failed);

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** One line, so a script of many reads as its first. */
const oneLine = (text: string | undefined): string | undefined => {
  const line = text?.split("\n").find((l) => l.trim() !== "")?.trim();
  return line === undefined || line === "" ? undefined : line;
};

/** Counted once per call: an input never changes, and a long write is many lines. */
const counts = new WeakMap<object, DiffCount | null>();
const diffOf = (part: ToolPart): DiffCount | undefined => {
  if (part.isError || typeof part.input !== "object" || part.input === null) return undefined;
  let count = counts.get(part.input);
  if (count === undefined) {
    const diff = editDiff(part);
    count = diff === null ? null : { added: diff.added, removed: diff.removed };
    counts.set(part.input, count);
  }
  return count ?? undefined;
};
const sumDiffs = (parts: readonly ToolPart[]): DiffCount | undefined => {
  const all = parts.flatMap((p) => diffOf(p) ?? []);
  return all.length === 0 ? undefined : { added: all.reduce((n, d) => n + d.added, 0), removed: all.reduce((n, d) => n + d.removed, 0) };
};

// Built from its code: a control character in a pattern is easy to lose in an edit.
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g");

/** "1 failed, 47 passed", where a check's output counts them. */
export const checkCounts = (raw: string): string | undefined => {
  const output = raw.replace(ANSI, "");
  // The last count is the total: a runner prints files first, then tests.
  const last = (words: string): number => Number([...output.matchAll(new RegExp(`\\b(\\d+) (?:${words})\\b`, "gi"))].at(-1)?.[1] ?? 0);
  const failed = last("failed|failing");
  const passed = last("passed|passing");
  const said = [failed === 0 ? null : `${failed} failed`, passed === 0 ? null : `${passed} passed`].filter((t) => t !== null);
  return said.length === 0 ? undefined : said.join(", ");
};

/** The short fields that name what an MCP call is about, first that it carries. */
const SUBJECT_KEYS = ["id", "identifier", "issueId", "issue", "key", "name", "title", "query"];
const SUBJECT_MAX = 48;
const subjectOf = (part: ToolPart): string | undefined => {
  for (const key of SUBJECT_KEYS) {
    const value = oneLine(stringField(part, key));
    if (value !== undefined && value.length <= SUBJECT_MAX) return value;
  }
  return undefined;
};

/** `Linear` and `Get issue AFT-712`. */
const mcpLine = (name: string, subject: string | undefined): Pick<StepWords, "label" | "detail"> => {
  const words = mcpWords(name);
  const cut = words.indexOf(": ");
  return { label: words.slice(0, cut), detail: [capital(words.slice(cut + 2)), subject].filter(Boolean).join(" ") };
};

const names = (paths: readonly string[]): string => [...new Set(paths)].map(baseName).join(", ");

/** One call's row. */
export const stepLine = (part: ToolPart, state: StepState = stepState(part)): StepWords => {
  const own = botStep(part, state);
  if (own !== null) return own;
  const icon = stepIcon(part.name);
  const path = stringField(part, "file_path") ?? stringField(part, "notebook_path") ?? stringField(part, "path");
  const file = path === undefined ? undefined : baseName(path);
  const description = oneLine(stringField(part, "description"));
  switch (part.name) {
    case "Bash": {
      const command = stringField(part, "command") ?? "";
      const plain = oneLine(plainCommand(command));
      const checks = isCheckCommand(command);
      if (checks && state !== "running") {
        const result = checkCounts(part.output ?? "");
        const label = state === "error" ? "The checks did not pass" : description === undefined ? "Ran the checks" : describedStep(description, state);
        return { icon, label, detail: result ?? plain };
      }
      // Some agents name a command by the command itself: said once, as it is.
      if (plain !== undefined && description !== undefined && oneLine(plainCommand(description)) === plain) return { icon, label: plain };
      return { icon, label: stepText(part, state), detail: plain };
    }
    case "Read":
    case "NotebookRead":
      return { icon, label: pick(state, "Reading", "Read", "Could not read"), detail: file ?? "a file" };
    case "LS":
      return { icon, label: pick(state, "Looking in", "Looked in", "Could not look in"), detail: file ?? "a folder" };
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
    case "Write": {
      const paths = pathsOf(part);
      return { icon, label: stepText(part, state), detail: paths.length > 1 ? names(paths) : undefined, diff: diffOf(part) };
    }
    case "Grep":
    case "Glob": {
      const pattern = stringField(part, "pattern");
      return pattern === undefined
        ? { icon, label: pick(state, "Searching the files", "Searched the files", "Could not search the files"), detail: description }
        : { icon, label: pick(state, "Searching", "Searched", "Could not search"), detail: quoted(pattern) };
    }
    case "WebSearch": {
      const query = stringField(part, "query");
      return { icon, label: pick(state, "Searching the web", "Searched the web", "Could not search the web"), detail: query === undefined ? undefined : quoted(query) };
    }
    case "WebFetch": {
      const url = stringField(part, "url");
      return { icon, label: pick(state, "Reading", "Read", "Could not read"), detail: url === undefined ? "a page" : hostOf(url) };
    }
    case "Think":
      return { icon, label: pick(state, "Thinking", "Thought", "Thought"), detail: description };
    case UNKNOWN_TOOL:
      // Only words: the agent's title never decides what the call may do (`agent-acp/map.ts`).
      if (description === undefined) return { icon, label: pick(state, "Using a tool", "Used a tool", "A tool failed") };
      return description.startsWith("mcp__") && description.split("__").length > 2 ? { icon: "mcp", ...mcpLine(description, subjectOf(part)) } : { icon, label: description };
    case ADD_REPO_TOOL:
      return { icon: "folder", label: pick(state, "Adding", "Added", "Did not add"), detail: addRepoAsk(part.input).repo };
    default:
      return part.name.startsWith("mcp__") ? { icon, ...mcpLine(part.name, subjectOf(part)) } : { icon, label: stepText(part, state) };
  }
};

/** One call in plain words alone: no command, no pattern, for whoever does not read code. */
export const plainLine = (part: ToolPart, state: StepState = stepState(part)): Omit<StepWords, "icon"> => {
  const label = plainLabel(part, state);
  // Words of the agent's own, or a tool's name, do not say that it did not work.
  return { label, diff: diffOf(part), detail: state === "error" && !/^Could not |\b(?:failed|did not pass)$/.test(label) ? "failed" : undefined };
};

const plainLabel = (part: ToolPart, state: StepState): string => {
  const its = botStep(part, state);
  if (its !== null) return its.detail === undefined || /^#\d+$/.test(its.detail) ? [its.label, its.detail].filter(Boolean).join(" ") : its.label;
  if (part.name === "Grep" || part.name === "Glob") return pick(state, "Searching the files", "Searched the files", "Could not search the files");
  if (part.name === UNKNOWN_TOOL) return stepLine(part, state).label;
  const [, server = "", tool = ""] = part.name.startsWith("mcp__") ? part.name.split("__") : [];
  if (tool === "board_run_job") return pick(state, "Starting a background job", "Started a background job", "Could not start a background job");
  // "Browser: click", not "Browser: browser click".
  const own = `${server.replace(/^aftermath[-_]/, "").replaceAll("-", "_")}_`;
  if (server !== "" && tool.startsWith(own)) return stepText({ ...part, name: `mcp__${server}__${tool.slice(own.length)}` }, state);
  // Some agents describe a command by the command itself.
  const description = stringField(part, "description");
  const command = stringField(part, "command");
  const same = part.name === "Bash" && description !== undefined && command !== undefined && oneLine(plainCommand(description)) === oneLine(plainCommand(command));
  return stepText(same ? { ...part, input: { command } } : part, state);
};

/** A run of calls of one kind, as one row. */
export const batchLine = (kind: BatchKind, parts: readonly ToolPart[]): StepWords => {
  const icon = BATCH_ICON[kind];
  const label = batchText(kind, parts);
  switch (kind) {
    case "read":
    case "edit": {
      const paths = parts.flatMap(pathsOf);
      const several = new Set(paths).size > 1;
      const diff = kind === "edit" ? sumDiffs(parts) : undefined;
      return { icon, label, detail: several && diff === undefined ? names(paths) : undefined, diff };
    }
    case "search": {
      const patterns = parts.flatMap((p) => stringField(p, "pattern") ?? []);
      return { icon, label, detail: patterns.length === 0 ? undefined : [...new Set(patterns)].map(quoted).join(", ") };
    }
    case "command":
      return { icon, label, detail: oneLine(plainCommand(stringField(parts.at(-1)!, "command") ?? "")) };
  }
};

/** The folder a path is in, by its last few names. */
const FOLDER_NAMES = 4;
const folderOf = (path: string): string | undefined => {
  const dirs = path.split("/").slice(0, -1).filter(Boolean);
  return dirs.length === 0 ? undefined : dirs.slice(-FOLDER_NAMES).join("/");
};

/** A call's row inside its batch: the batch said what was done, so this says only to what. */
export const nestedLine = (kind: BatchKind, part: ToolPart, state: StepState = stepState(part)): Omit<StepWords, "icon"> => {
  if (kind === "read" || kind === "edit") {
    const paths = pathsOf(part);
    if (paths.length === 1) return { label: baseName(paths[0]!), detail: folderOf(paths[0]!), diff: diffOf(part) };
  }
  if (kind === "search") {
    const pattern = stringField(part, "pattern");
    const path = stringField(part, "path");
    if (pattern !== undefined) return { label: quoted(pattern), detail: path === undefined ? undefined : baseName(path) };
  }
  return stepLine(part, state);
};

/** What the turn is doing now, for its live line: the running step's own words. */
export const activityLine = (parts: readonly PartView[]): { readonly label: string } => {
  const last = parts.at(-1);
  if (last?.kind === "text") return { label: "Writing" };
  const running = parts.findLast((p) => p.kind === "tool" && p.output === null);
  if (running?.kind === "tool") return isConsultTool(running.name) ? { label: "Waiting for an answer" } : running.name === "Agent" || running.name === "Task" ? { label: "Working with a helper" } : { label: plainLine(running, "running").label };
  return { label: "Thinking" };
};

/** The full words of a row, for its hover line: the exact command, or the whole path. */
export const stepTitle = (part: ToolPart, done: boolean): string => stringField(part, "command") ?? (part.name === UNKNOWN_TOOL ? stepLine(part).label : toolSummary(part.name, part.input, done));

const PEEK_LINES = 4;

/** The lines of a failure worth reading first, and how many more there are. */
export const failurePeek = (output: string): { readonly lines: readonly string[]; readonly more: number } => {
  const all = output
    .replace(ANSI, "")
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== "" && !/^(?:Exit code \d+|<\/?tool_use_error>)$/.test(l.trim()));
  // A runner's banner comes before what went wrong.
  const from = Math.max(0, all.findIndex((l) => /\b(?:FAIL(?:ED)?|\w*errors?)\b|^\s*[✗×✘]/i.test(l.replace(/\b0 (?:failed|errors?)\b/gi, ""))));
  return { lines: all.slice(from, from + PEEK_LINES), more: all.length - Math.min(PEEK_LINES, all.length - from) };
};
