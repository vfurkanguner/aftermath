import {
  BOARD_SETUP_TEMPLATE_IDS,
  BOARD_SETUP_TOOL_NAME,
  type BoardSetup,
  BoardSetupProposal,
  type BoardSetupStep,
  PROJECT_PACKAGE_MANAGERS,
  REVIEW_DISALLOWED_TOOLS,
} from "@aftermath/contracts";
import { Schema } from "effect";
import { cleanMergeChecks } from "./merge-queue.js";

/*
 * Board setup by an agent: what the setup turn is told, how its proposal is checked, and how its
 * tool calls show as the sheet's live steps. Pure: no I/O.
 */

/** A setup turn reads only: the review turn's restrictions (no file edits; Bash runs sandboxed). */
export const SETUP_DISALLOWED_TOOLS: ReadonlyArray<string> = REVIEW_DISALLOWED_TOOLS;
/** A setup turn is stopped after this long without a proposal. */
export const SETUP_TURN_MAX_MS = 10 * 60_000;

/** The run's failures, as the sheet says them (above the detection it falls back to). */
export const SETUP_ENDED_WITHOUT_PROPOSAL = "The agent ended without a proposal.";
export const SETUP_STOPPED = "The setup was stopped.";
export const SETUP_FAILED = "The agent's turn failed.";
export const SETUP_TIMED_OUT = "The agent took too long.";
export const SETUP_NOT_A_SETUP_CHAT = `${BOARD_SETUP_TOOL_NAME} is only for a board's setup chat.`;
export const SETUP_RECORDED = "Proposal recorded: the owner sees it in the setup sheet. End your turn now with a two-line summary.";

export const SETUP_SYSTEM_PROMPT = [
  "You are setting up an Aftermath board for this repository. Aftermath runs each card in its own git worktree: it runs the worktree setup once, the agent works, then the merge checks run before the card merges; an e2e command runs the project's end-to-end suite.",
  "Find out how this project is really installed, checked and tested, and hand in a proposal with the board_propose_setup tool. Change nothing: no file edits, no installs, no commits, no network. Cheap read-only commands to confirm what you read are fine (`<tool> --version`, listing scripts, `git ls-files`).",
  "Read, in this order, as far as they exist: the lockfile and the package manager pin (package.json `packageManager`, .nvmrc, .tool-versions), the workspace config, the root and package scripts, the CI files (.github/workflows, .gitlab-ci.yml, .circleci, ...), the e2e config, README and CONTRIBUTING, and env needs (.env.example).",
  "Prefer what CI really runs over what a script name suggests. Merge checks must be fast and deterministic: typecheck, unit tests, lint; never a deploy, a publish or a watch mode.",
  "Every item needs a one-line reason naming where you found it (\"pinned in package.json\", \"CI runs `pnpm test` in ci.yml\"). Put what you could not settle in warnings, and what the owner must decide in questions. Short sentences, no filler.",
].join("\n");

/** The detection the turn starts from, as JSON lines (data the agent checks, not instructions). */
const detectedLines = (d: BoardSetup): string =>
  JSON.stringify(
    {
      packageManager: d.packageManager.name,
      lockfile: d.packageManager.lockfile,
      pinned: d.packageManager.pinned === null ? null : `${d.packageManager.pinned.name}@${d.packageManager.pinned.version}`,
      workspaces: d.workspaces.enabled ? d.workspaces.packages.length : 0,
      taskRunner: d.workspaces.taskRunner,
      scripts: d.scripts,
      workspaceScripts: d.workspaceScripts,
      e2eConfig: d.e2e.configFile,
      e2eSuggested: d.e2e.suggestedCommand,
      worktreeSetupSuggested: d.worktreeSetup.suggested,
      defaultMergeChecks: d.mergeChecks.defaults.map((c) => c.command),
      warnings: d.warnings.map((w) => w.code),
    },
    null,
    2,
  );

/**
 * The setup turn's prompt. Its first word ("Inspect") is what the scripted test agent picks its
 * fixture by, so it stays first.
 */
export const setupPrompt = (detected: BoardSetup): string =>
  [
    "Inspect this repository and propose how its Aftermath board should run it.",
    "A quick scan found the following. Treat it as a starting point to confirm or correct, not as the answer:",
    "```json\n" + detectedLines(detected) + "\n```",
    `Hand in the proposal with ${BOARD_SETUP_TOOL_NAME} (one JSON object in its proposal argument), then end your turn.`,
  ].join("\n\n");

/** The tool's description and its one argument's, with the shape spelled out. */
export const PROPOSE_SETUP_DESCRIPTION =
  "Hands in this board's setup proposal (the setup chat only). The owner reviews and edits it before anything is written. Call it once at the end; a later call replaces the proposal.";
export const PROPOSE_SETUP_PARAM_DESCRIPTION = [
  "A JSON object:",
  `{"packageManager":{"name":${PROJECT_PACKAGE_MANAGERS.map((p) => `"${p}"`).join("|")},"version":"10.18.2"?,"reason":"..."},`,
  `"worktreeSetup":{"value":"pnpm install --frozen-lockfile" or "","reason":"..."},`,
  `"e2eCommand":{"value":"pnpm e2e" or null,"reason":"..."},`,
  `"mergeChecks":[{"label":"Typecheck","command":"pnpm typecheck","reason":"..."}],`,
  `"autoMerge":{"value":true|false,"reason":"..."},`,
  `"template":{"value":${BOARD_SETUP_TEMPLATE_IDS.map((t) => `"${t}"`).join("|")},"reason":"..."},`,
  `"environment":["..."],"warnings":["..."],"questions":["..."]}`,
  "ship: code with tests (build, review, test, merge); triage: bug fixing; research: questions and write-ups; blank: plain cards. Reasons are one line each.",
].join("\n");

const decodeProposal = Schema.decodeUnknownSync(BoardSetupProposal);

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/**
 * `board_propose_setup`'s argument checked: the JSON parsed, the shape decoded, the merge checks
 * as `SetMergeSettings` would take them (no duplicates, none blank). The refusal names what is
 * wrong so the agent can fix it and call again.
 */
export const checkProposal = (raw: unknown): { readonly proposal: BoardSetupProposal } | { readonly refused: string } => {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return { refused: "proposal is not valid JSON: send one JSON object." };
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { refused: "proposal must be a JSON object." };
  let proposal: BoardSetupProposal;
  try {
    proposal = decodeProposal(value);
  } catch (e) {
    return { refused: `proposal does not match the shape: ${clip(e instanceof Error ? e.message : String(e), 600)}` };
  }
  const trimmed: BoardSetupProposal = {
    ...proposal,
    worktreeSetup: { ...proposal.worktreeSetup, value: proposal.worktreeSetup.value.trim() },
    e2eCommand: {
      ...proposal.e2eCommand,
      value: proposal.e2eCommand.value === null || proposal.e2eCommand.value.trim() === "" ? null : proposal.e2eCommand.value.trim(),
    },
    mergeChecks: proposal.mergeChecks.map((c) => ({ ...c, label: c.label.trim(), command: c.command.trim() })),
  };
  const commands = trimmed.mergeChecks.map((c) => c.command);
  if (cleanMergeChecks(commands)?.length !== commands.length || new Set(commands).size !== commands.length) {
    return { refused: "mergeChecks: each command must be non-empty and different from the others." };
  }
  return { proposal: trimmed };
};

/** The input field a tool call's short form shows, by tool. */
const TARGET_KEYS: ReadonlyArray<string> = ["file_path", "path", "pattern", "command", "url", "query", "description"];

const VERBS: Readonly<Record<string, string>> = {
  Read: "Read",
  Glob: "List",
  LS: "List",
  Grep: "Search",
  Bash: "Run",
  WebFetch: "Fetch",
  WebSearch: "Search",
  Task: "Ask",
  TodoWrite: "Plan",
};

/**
 * A tool call in the sheet's short form: "Read" + "package.json" (paths relative to `cwd`), "Run"
 * + the command's first line. Null: not shown (the proposal tool itself).
 */
export const stepOf = (name: string, input: unknown, cwd: string): Omit<BoardSetupStep, "done"> | null => {
  if (name.endsWith(BOARD_SETUP_TOOL_NAME)) return null;
  const verb = VERBS[name] ?? (name.startsWith("mcp__") ? (name.split("__").at(-1) ?? name) : name);
  let target = "";
  if (typeof input === "object" && input !== null) {
    const rec = input as Record<string, unknown>;
    for (const key of TARGET_KEYS) {
      const v = rec[key];
      if (typeof v === "string" && v.trim() !== "") {
        target = v.trim();
        break;
      }
    }
  }
  const prefix = cwd.endsWith("/") ? cwd : `${cwd}/`;
  if (cwd !== "" && target.startsWith(prefix)) target = target.slice(prefix.length);
  else if (target === cwd && cwd !== "") target = ".";
  return { verb, target: clip(target.split("\n")[0] ?? "", 160) };
};
