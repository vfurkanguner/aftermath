import { ADD_REPO_TOOL, addRepoAsk } from "@aftermath/contracts";
import type { PartView, TurnView } from "@/data/thread-view";
import { toolSummary } from "./tool-summary";

/*
 * A turn's work in plain words: what each tool call did, how long it took, and what of a finished
 * turn folds behind "Worked for 1m 12s". Words come only from what the call carries: the agent's
 * own description of a command, the file's name, what was looked for. The raw command, output or
 * diff is one click away (`tool-details.tsx`).
 */

export type ToolPart = Extract<PartView, { kind: "tool" }>;
export type StepState = "running" | "done" | "error";

export const stepState = (part: ToolPart): StepState => (part.output === null ? "running" : part.isError ? "error" : "done");

export const stringField = (part: Pick<ToolPart, "input">, key: string): string | undefined => {
  if (typeof part.input !== "object" || part.input === null) return undefined;
  const value = (part.input as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
};

export const baseName = (path: string): string => path.replace(/\/+$/, "").split("/").at(-1) || path;

export const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

/** Three tenses of one step: while it runs, once it is done, and when it failed. */
type Words = readonly [running: string, done: string, failed: string];
const pick = (words: Words, state: StepState): string => words[state === "running" ? 0 : state === "done" ? 1 : 2];

/**
 * An agent's description opens with an imperative ("Count files in each folder"). These verbs turn
 * into what is happening and what happened; any other opening is shown as it was written.
 */
const VERB: Readonly<Record<string, readonly [string, string]>> = {
  add: ["Adding", "Added"],
  apply: ["Applying", "Applied"],
  build: ["Building", "Built"],
  check: ["Checking", "Checked"],
  clean: ["Cleaning", "Cleaned"],
  commit: ["Committing", "Committed"],
  compare: ["Comparing", "Compared"],
  copy: ["Copying", "Copied"],
  count: ["Counting", "Counted"],
  create: ["Creating", "Created"],
  delete: ["Deleting", "Deleted"],
  download: ["Downloading", "Downloaded"],
  fetch: ["Fetching", "Fetched"],
  find: ["Finding", "Found"],
  fix: ["Fixing", "Fixed"],
  format: ["Formatting", "Formatted"],
  generate: ["Generating", "Generated"],
  get: ["Getting", "Got"],
  inspect: ["Inspecting", "Inspected"],
  install: ["Installing", "Installed"],
  kill: ["Stopping", "Stopped"],
  launch: ["Launching", "Launched"],
  list: ["Listing", "Listed"],
  look: ["Looking", "Looked"],
  move: ["Moving", "Moved"],
  open: ["Opening", "Opened"],
  print: ["Printing", "Printed"],
  push: ["Pushing", "Pushed"],
  read: ["Reading", "Read"],
  remove: ["Removing", "Removed"],
  rename: ["Renaming", "Renamed"],
  restart: ["Restarting", "Restarted"],
  run: ["Running", "Ran"],
  search: ["Searching", "Searched"],
  show: ["Showing", "Showed"],
  start: ["Starting", "Started"],
  stop: ["Stopping", "Stopped"],
  test: ["Testing", "Tested"],
  typecheck: ["Typechecking", "Typechecked"],
  update: ["Updating", "Updated"],
  view: ["Viewing", "Viewed"],
  wait: ["Waiting", "Waited"],
  write: ["Writing", "Wrote"],
};

/** A command's own description in the step's tense. A failed one keeps the words as written. */
export const describedStep = (description: string, state: StepState): string => {
  const text = description.replace(/\.$/, "");
  const [, first = "", rest = ""] = /^(\S+)([\s\S]*)$/.exec(text) ?? [];
  const forms = VERB[first.toLowerCase()];
  if (forms === undefined || state === "error") return text;
  return (state === "running" ? forms[0] : forms[1]) + rest;
};

/** The command itself, without a shell wrapper (Codex runs `/bin/zsh -lc "…"`), a `cd` or variables before it. */
export const plainCommand = (command: string): string => {
  let text = command.trim();
  const wrapped = /^(?:\/\S+\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/.exec(text);
  if (wrapped !== null) text = wrapped[2]!.trim();
  for (let before = ""; before !== text; ) {
    before = text;
    text = text.replace(/^cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*/, "").replace(/^(?:export\s+)?[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|]*)\s*(?:&&|;)?\s*/, "");
  }
  return text;
};

const RUNNER = String.raw`(?:(?:pnpm|npm|yarn|bun|npx|vp|deno|uv|poetry|make|just|cargo|go|swift|dotnet|mix|gradle|\.\/gradlew|mvn|bundle exec)\s+)`;
const RUNNER_ARGS = String.raw`(?:(?:run|exec|dlx|-\S+|--\S+)\s+)*`;
const CHECKS = new RegExp(
  `^(?:${RUNNER}${RUNNER_ARGS}(?:test|tests|check|lint|typecheck|vitest|jest|tsc|eslint|clippy|vet|pytest|rspec)\\b|(?:vitest|jest|pytest|tsc|eslint|rspec|ruff|mypy|playwright test)\\b|(?:npx|pnpm|bunx)\\s+playwright\\s+test\\b)`,
);
const LOOKING = /^(?:ls|cat|head|tail|find|grep|rg|sed -n|wc|tree|pwd|stat|file|du|which|awk|jq|git (?:status|log|diff|show|branch|blame|rev-parse|ls-files))\b/;

/** Whether a command runs the project's checks (tests, types, lint). */
export const isCheckCommand = (command: string): boolean =>
  plainCommand(command)
    .split(/\s*(?:&&|;|\n)\s*/)
    .some((c) => CHECKS.test(c.trim()));

/** What a command without a description did, only where the command says it plainly. */
const commandWords = (command: string): Words => {
  const text = plainCommand(command);
  if (isCheckCommand(command)) return ["Running the checks", "Ran the checks", "The checks did not pass"];
  if (/\bgit commit\b/.test(text)) return ["Committing", "Committed the changes", "Could not commit"];
  if (/^git push\b/.test(text)) return ["Pushing", "Pushed the branch", "Could not push"];
  if (/^(?:pnpm|npm|yarn|bun|pip3?|brew|cargo|vp)\s+(?:install|add|i|ci)\b/.test(text)) return ["Installing packages", "Installed packages", "Could not install packages"];
  if (new RegExp(`^${RUNNER}${RUNNER_ARGS}build\\b`).test(text)) return ["Building", "Built the project", "The build failed"];
  if (LOOKING.test(text)) return ["Looking through the files", "Looked through the files", "Could not look through the files"];
  return ["Running a command", "Ran a command", "A command failed"];
};

const fileWords = (running: string, done: string, infinitive: string, path: string | undefined): Words => {
  const name = path === undefined ? "a file" : baseName(path);
  return [`${running} ${name}`, `${done} ${name}`, `Could not ${infinitive} ${name}`];
};

const sentence = (words: string): string => {
  const text = words.replaceAll(/[_-]+/g, " ").trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/** `mcp__linear__create_issue` → "Linear: create issue". */
export const mcpWords = (name: string): string => {
  const [, server = "", tool = ""] = name.split("__");
  return `${sentence(server.replace(/^aftermath[-_]/, ""))}: ${tool.replaceAll(/[_-]+/g, " ").trim()}`;
};

/** The connected server a call went to ("Linear"); null for any other call. */
export const mcpServer = (part: Pick<ToolPart, "name">): string | null => {
  if (!part.name.startsWith("mcp__")) return null;
  const words = mcpWords(part.name);
  return words.slice(0, words.indexOf(": "));
};

export const quoted = (value: string): string => `“${value.length > 60 ? `${value.slice(0, 59)}…` : value}”`;

/** One step in plain words, in the tense its state asks for. */
export const stepText = (part: ToolPart, state: StepState = stepState(part)): string => {
  const path = stringField(part, "file_path") ?? stringField(part, "notebook_path") ?? stringField(part, "path");
  switch (part.name) {
    case "Bash": {
      const description = stringField(part, "description");
      return description === undefined ? pick(commandWords(stringField(part, "command") ?? ""), state) : describedStep(description, state);
    }
    case "Read":
    case "NotebookRead":
      return pick(fileWords("Reading", "Read", "read", path), state);
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit": {
      const paths = pathsOf(part);
      if (paths.length > 1) return pick([`Editing ${paths.length} files`, `Edited ${paths.length} files`, `Could not edit ${paths.length} files`], state);
      return pick(fileWords("Editing", "Edited", "edit", path), state);
    }
    case "Write":
      return pick(fileWords("Writing", "Wrote", "write", path), state);
    case "LS":
      return pick(fileWords("Looking in", "Looked in", "look in", path), state);
    case "Grep":
    case "Glob": {
      const pattern = stringField(part, "pattern");
      const what = pattern === undefined ? "the files" : quoted(pattern);
      return pick([`Searching for ${what}`, `Searched for ${what}`, `Could not search for ${what}`], state);
    }
    case "WebSearch": {
      const query = stringField(part, "query");
      const what = query === undefined ? "" : ` for ${quoted(query)}`;
      return pick([`Searching the web${what}`, `Searched the web${what}`, `Could not search the web${what}`], state);
    }
    case "WebFetch": {
      const url = stringField(part, "url");
      const what = url === undefined ? "a page" : hostOf(url);
      return pick([`Reading ${what}`, `Read ${what}`, `Could not read ${what}`], state);
    }
    case "Skill": {
      const skill = stringField(part, "skill");
      const what = skill === undefined ? "a skill" : `the ${skill} skill`;
      return pick([`Using ${what}`, `Used ${what}`, `Could not use ${what}`], state);
    }
    default:
      if (part.name === ADD_REPO_TOOL) {
        const { repo } = addRepoAsk(part.input);
        return pick([`Adding ${repo}`, `Added ${repo}`, `Did not add ${repo}`], state);
      }
      return part.name.startsWith("mcp__") ? mcpWords(part.name) : toolSummary(part.name, part.input, state !== "running");
  }
};

/** Every path an edit names (a Codex change lists several under `paths`). */
export const pathsOf = (part: Pick<ToolPart, "input">): string[] => {
  const listed = typeof part.input === "object" && part.input !== null ? (part.input as Record<string, unknown>)["paths"] : undefined;
  if (Array.isArray(listed) && listed.length > 0) return listed.filter((p): p is string => typeof p === "string");
  const path = stringField(part, "file_path") ?? stringField(part, "notebook_path");
  return path === undefined ? [] : [path];
};

/** Calls of one kind in a row read as one step ("Read 4 files"). */
export type BatchKind = "read" | "edit" | "search" | "command";
const BATCH: Readonly<Record<string, BatchKind>> = {
  Bash: "command",
  Read: "read",
  NotebookRead: "read",
  Edit: "edit",
  MultiEdit: "edit",
  NotebookEdit: "edit",
  Grep: "search",
  Glob: "search",
};
export const batchKind = (part: PartView): BatchKind | null => (part.kind === "tool" && part.app === undefined ? (BATCH[part.name] ?? null) : null);

export const batchText = (kind: BatchKind, parts: readonly ToolPart[]): string => {
  const running = parts.some((p) => p.output === null);
  const n = parts.length;
  if (kind === "command") return `${running ? "Running" : "Ran"} ${n} commands`;
  if (kind === "search") return `${running ? "Searching" : "Searched"} the files ${n} times`;
  const files = new Set(parts.flatMap(pathsOf));
  const verb = kind === "read" ? (running ? "Reading" : "Read") : running ? "Editing" : "Edited";
  return files.size === 1 ? `${verb} ${baseName([...files][0]!)}` : `${verb} ${files.size === 0 ? n : files.size} files`;
};

const SECOND = 1000;

/** "4s", "1m 12s", "4m", "2h 05m"; anything under a second reads "1s" (a turn never worked for nothing). */
export const spentTime = (ms: number): string => {
  const s = Math.max(1, Math.round(ms / SECOND));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 === 0 ? `${m}m` : `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
};

/** How long calls took, without what went on between them; null while unknown or under a second. */
export const stepTime = (parts: readonly Pick<ToolPart, "at" | "endedAt">[]): string | null => {
  let spent = 0;
  let until = 0;
  for (const p of parts) {
    if (p.at === undefined || p.endedAt === undefined) continue;
    // Calls that ran side by side count once.
    spent += Math.max(0, p.endedAt - Math.max(p.at, until));
    until = Math.max(until, p.endedAt);
  }
  return spent < SECOND ? null : spentTime(spent);
};

/** The fold's words: how long a finished turn worked. */
export const workedText = (turn: Pick<TurnView, "startedAt" | "endedAt" | "usage">): string => {
  const ms =
    turn.startedAt !== undefined && turn.endedAt !== undefined && turn.endedAt >= turn.startedAt
      ? turn.endedAt - turn.startedAt
      : (turn.usage?.durationMs ?? null);
  return ms === null ? "Worked" : `Worked for ${spentTime(ms)}`;
};

/** The turn's last run of the checks, when it ran any. */
export interface ChecksResult {
  readonly ok: boolean;
  /** How many passed, when the output says it ("48 passed"). */
  readonly passed: number | null;
  /** How many did not, when the output says it. */
  readonly failed: number | null;
}
export const checksOf = (parts: readonly PartView[]): ChecksResult | null => {
  const last = parts.findLast(
    (p): p is ToolPart => p.kind === "tool" && p.name === "Bash" && p.output !== null && isCheckCommand(stringField(p, "command") ?? ""),
  );
  if (last === undefined) return null;
  const output = last.output ?? "";
  const failed = [...output.matchAll(/\b([1-9]\d*) (?:failed|failing|errors?)\b/gi)].at(-1)?.[1];
  // The last count is the total: a runner prints files first, then tests.
  const passed = [...output.matchAll(/\b(\d+) (?:passed|passing)\b/gi)].at(-1)?.[1];
  return { ok: !last.isError && failed === undefined, passed: passed === undefined ? null : Number(passed), failed: failed === undefined ? null : Number(failed) };
};
export const checksText = (c: ChecksResult): string =>
  c.ok ? (c.passed === null ? "The checks pass" : c.passed === 1 ? "1 check passes" : `All ${c.passed} checks pass`) : "Some checks fail";
