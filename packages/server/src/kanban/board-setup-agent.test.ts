import type { BoardSetup, BoardSetupProposal } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { checkProposal, SETUP_DISALLOWED_TOOLS, SETUP_SYSTEM_PROMPT, setupPrompt, stepOf } from "./board-setup-agent.js";

/* Board setup by an agent: the proposal's checks, the prompt, and the live steps' short form. */

const PROPOSAL: BoardSetupProposal = {
  packageManager: { name: "pnpm", version: "10.18.2", reason: "Pinned in package.json" },
  worktreeSetup: { value: "pnpm install --frozen-lockfile", reason: "CI installs this way in ci.yml" },
  e2eCommand: { value: "pnpm e2e", reason: "Playwright config at the root" },
  mergeChecks: [
    { label: "Typecheck", command: "pnpm typecheck", reason: "CI runs it in ci.yml" },
    { label: "Unit tests", command: "pnpm test", reason: "CI runs it in ci.yml" },
  ],
  autoMerge: { value: true, reason: "The checks cover types and tests" },
  template: { value: "ship", reason: "A code project with tests" },
  environment: ["Node 24 (.nvmrc)"],
  warnings: [],
  questions: ["Build before e2e?"],
};

const DETECTED: BoardSetup = {
  projectId: "p",
  packageManager: { name: "pnpm", lockfile: "pnpm-lock.yaml", pinned: null, corepack: false },
  workspaces: { enabled: false, packages: [], taskRunner: "none" },
  scripts: ["typecheck", "test"],
  workspaceScripts: [],
  profileEdited: false,
  e2e: { configFile: null, defaultCommand: "", suggestedCommand: null, command: "", scripts: [] },
  worktreeSetup: { suggested: "pnpm install", current: "" },
  mergeChecks: { defaults: [{ label: "Typecheck", command: "pnpm typecheck" }], current: [], autoMerge: false },
  scannedAt: "2026-12-19T00:00:00.000Z",
  warnings: [{ code: "no-ci", message: "No CI file to copy checks from" }],
};

describe("checkProposal", () => {
  test("takes the JSON string the tool gets, and the object itself", () => {
    expect(checkProposal(JSON.stringify(PROPOSAL))).toEqual({ proposal: PROPOSAL });
    expect(checkProposal(PROPOSAL)).toEqual({ proposal: PROPOSAL });
  });

  test("trims the commands; a blank e2e command is none", () => {
    const out = checkProposal({
      ...PROPOSAL,
      worktreeSetup: { value: "  pnpm install \n", reason: "r" },
      e2eCommand: { value: "   ", reason: "none found" },
      mergeChecks: [{ label: " Lint ", command: " pnpm lint ", reason: "r" }],
    });
    expect("proposal" in out && out.proposal.worktreeSetup.value).toBe("pnpm install");
    expect("proposal" in out && out.proposal.e2eCommand.value).toBeNull();
    expect("proposal" in out && out.proposal.mergeChecks[0]).toEqual({ label: "Lint", command: "pnpm lint", reason: "r" });
  });

  test("refuses what is not one JSON object, naming the problem", () => {
    expect(checkProposal("{not json")).toEqual({ refused: expect.stringContaining("not valid JSON") });
    expect(checkProposal("[1,2]")).toEqual({ refused: expect.stringContaining("JSON object") });
    expect(checkProposal(undefined)).toEqual({ refused: expect.stringContaining("JSON object") });
  });

  test("refuses a wrong shape: a missing item, an unknown template or package manager, a long reason", () => {
    const { autoMerge: _, ...noAutoMerge } = PROPOSAL;
    expect(checkProposal(noAutoMerge)).toEqual({ refused: expect.stringContaining("does not match the shape") });
    expect(checkProposal({ ...PROPOSAL, template: { value: "kanban", reason: "r" } })).toEqual({ refused: expect.stringContaining("shape") });
    expect(checkProposal({ ...PROPOSAL, packageManager: { name: "cargo", reason: "r" } })).toEqual({ refused: expect.stringContaining("shape") });
    expect(checkProposal({ ...PROPOSAL, autoMerge: { value: true, reason: "x".repeat(301) } })).toEqual({ refused: expect.stringContaining("shape") });
    expect(checkProposal({ ...PROPOSAL, questions: Array.from({ length: 9 }, () => "q") })).toEqual({ refused: expect.stringContaining("shape") });
  });

  test("refuses blank or repeated merge checks", () => {
    const check = { label: "Tests", command: "pnpm test", reason: "r" };
    expect(checkProposal({ ...PROPOSAL, mergeChecks: [check, { ...check, label: "Again" }] })).toEqual({ refused: expect.stringContaining("mergeChecks") });
    expect(checkProposal({ ...PROPOSAL, mergeChecks: [{ ...check, command: "   " }] })).toEqual({ refused: expect.stringContaining("mergeChecks") });
  });
});

describe("the setup turn", () => {
  test("its prompt starts with the word the scripted agent picks its fixture by, and carries the detection as data", () => {
    const prompt = setupPrompt(DETECTED);
    expect(prompt.split(/\s+/)[0]).toBe("Inspect");
    expect(prompt).toContain("board_propose_setup");
    expect(prompt).toContain('"lockfile": "pnpm-lock.yaml"');
    expect(prompt).toContain("not as the answer");
  });

  test("reads only: no file edits (Bash runs sandboxed, as a review turn's)", () => {
    expect(SETUP_DISALLOWED_TOOLS).toEqual(expect.arrayContaining(["Write", "Edit", "MultiEdit", "NotebookEdit"]));
    expect(SETUP_SYSTEM_PROMPT).toContain("Change nothing");
  });
});

describe("stepOf", () => {
  test("a tool call in short form, paths relative to the checkout", () => {
    expect(stepOf("Read", { file_path: "/repo/package.json" }, "/repo")).toEqual({ verb: "Read", target: "package.json" });
    expect(stepOf("Bash", { command: "pnpm --version\necho hi" }, "/repo")).toEqual({ verb: "Run", target: "pnpm --version" });
    expect(stepOf("Grep", { pattern: "e2e" }, "/repo")).toEqual({ verb: "Search", target: "e2e" });
    expect(stepOf("Glob", { pattern: ".github/workflows/*" }, "")).toEqual({ verb: "List", target: ".github/workflows/*" });
    expect(stepOf("mcp__x__thing", {}, "")).toEqual({ verb: "thing", target: "" });
  });

  test("the proposal tool itself is no step", () => {
    expect(stepOf("mcp__aftermath-setup__board_propose_setup", { proposal: "{}" }, "")).toBeNull();
  });
});
