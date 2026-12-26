import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEPS_TOOL, DEVICE_INSTALL_TOOL, DEVICE_SANDBOXED_BUILD_COPY, PLAN_TOOL, type PermissionMode, PRECHECK_TOOL, PROGRESS_TOOL, QUESTION_TOOL } from "@aftermath/contracts";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { planAutoApprovedLine } from "../db/card-activity.js";
import { physicalPath } from "../fs/physical-path.js";
import { CARD_QUESTION_DENY_MESSAGE, type Decision, type DecideInput, decide } from "./approval-gate.js";

/**
 * Auto-mode approvals (Task 3): `decide()` over every path class, tool kind, mode and sandbox
 * state. Real directories under one temp root `R`; the real `os.tmpdir()` is never a writable root.
 */

let R = "";
const p = (rel: string): string => join(R, rel);

beforeAll(() => {
  // Physical, as production stores remembered folders (a stored folder whose physical path differs
  // from its spelling is ignored).
  R = physicalPath(mkdtempSync(join(tmpdir(), "gate-")));
  mkdirSync(p("proj/.git"), { recursive: true });
  mkdirSync(p("proj/.claude/hooks"), { recursive: true });
  mkdirSync(p("proj/src"), { recursive: true });
  writeFileSync(p("proj/src/a.ts"), "");
  mkdirSync(p("proj/.aftermath/worktrees/a"), { recursive: true });
  mkdirSync(p("proj/.aftermath/worktrees/b"), { recursive: true });
  for (const dir of ["tmpx", "extra", "rem", "else"]) mkdirSync(p(dir), { recursive: true });
  // Another project B, its card worktree `b1`; and one more B under a temp (writable) root.
  mkdirSync(p("other/.git"), { recursive: true });
  mkdirSync(p("other/.aftermath/worktrees/b1"), { recursive: true });
  mkdirSync(p("tmpx/projB/.aftermath/worktrees/b1"), { recursive: true });
  symlinkSync(p("proj/.aftermath"), p("tmpx/to-aft"));
  // A remembered folder swapped for a symlink to another directory after it was stored.
  symlinkSync(p("else"), p("swapped"));
});

afterAll(() => {
  if (R !== "") rmSync(R, { recursive: true, force: true });
});

type Thread = "root" | "wt";
type Expect = "allow" | "deny" | "ask-mode" | "ask-mode-x" | "outside" | "outside-x" | "device-install";

interface Row {
  readonly name: string;
  readonly thread: Thread;
  readonly sandboxed?: boolean;
  readonly forceAsk?: boolean;
  readonly tool: string;
  /** The write target (relative to the thread's cwd, or `R/...`); null: no `file_path`. */
  readonly target?: string | null;
  readonly blockedPath?: string;
  /** The target goes in `notebook_path` (NotebookEdit) instead of `file_path`. */
  readonly notebook?: boolean;
  /** Which of `target` / `blockedPath` the ask shows; default `blockedPath ?? target`. */
  readonly askedOf?: "target" | "blockedPath";
  readonly writable?: ReadonlyArray<string>;
  readonly remembered?: ReadonlyArray<string>;
  readonly configRoots?: ReadonlyArray<string>;
  readonly auto: Expect;
  readonly ask: Expect;
}

/** `R/x` → the fixture's absolute path (`R/.` → `R` itself); anything else stays relative to the thread's cwd. */
const abs = (s: string): string => (s.startsWith("R/") ? p(s.slice(2)) : s);

const rows: ReadonlyArray<Row> = [
  { name: "write-inside", thread: "root", tool: "Write", target: "src/a.ts", auto: "allow", ask: "ask-mode" },
  { name: "write-temp", thread: "root", tool: "Write", target: "R/tmpx/f", auto: "allow", ask: "outside" },
  { name: "write-extra", thread: "root", tool: "Write", target: "R/extra/f", auto: "allow", ask: "outside" },
  { name: "write-remembered", thread: "root", tool: "Write", target: "R/rem/f", auto: "allow", ask: "ask-mode" },
  { name: "write-aftermath", thread: "root", tool: "Write", target: ".aftermath/x", auto: "outside-x", ask: "outside-x" },
  {
    name: "write-sibling-worktree",
    thread: "wt",
    tool: "Write",
    target: "R/proj/.aftermath/worktrees/b/x",
    auto: "outside-x",
    ask: "outside-x",
  },
  { name: "write-own-worktree", thread: "wt", tool: "Write", target: "x.ts", auto: "allow", ask: "ask-mode" },
  { name: "write-main-repo", thread: "wt", tool: "Write", target: "R/proj/x.txt", auto: "outside", ask: "outside" },
  {
    name: "project-under-writable-asks",
    thread: "wt",
    writable: ["R/."],
    tool: "Write",
    target: "R/proj/x.txt",
    auto: "outside",
    ask: "outside",
  },
  {
    name: "main-repo-remembered",
    thread: "wt",
    remembered: ["R/proj"],
    tool: "Write",
    target: "R/proj/x.txt",
    auto: "allow",
    ask: "ask-mode",
  },
  {
    name: "guarded-beats-remembered",
    thread: "wt",
    remembered: ["R/proj"],
    tool: "Write",
    target: "R/proj/.aftermath/worktrees/b/x",
    auto: "outside-x",
    ask: "outside-x",
  },
  // A remembered folder never covers its own Claude config (hooks run unsandboxed next turn).
  {
    name: "remembered-claude-settings-asks",
    thread: "wt",
    remembered: ["R/proj"],
    tool: "Write",
    target: "R/proj/.claude/settings.json",
    auto: "outside-x",
    ask: "outside-x",
  },
  {
    name: "remembered-claude-hook-asks",
    thread: "wt",
    remembered: ["R/proj"],
    tool: "Write",
    target: "R/proj/.claude/hooks/x",
    auto: "outside-x",
    ask: "outside-x",
  },
  {
    name: "remembered-mcp-json-asks",
    thread: "wt",
    remembered: ["R/proj"],
    tool: "Write",
    target: "R/proj/.mcp.json",
    auto: "outside-x",
    ask: "outside-x",
  },
  {
    name: "remembered-claude-case-variant-asks",
    thread: "wt",
    remembered: ["R/proj"],
    tool: "Edit",
    target: "R/proj/.Claude/settings.json",
    auto: "outside-x",
    ask: "outside-x",
  },
  // No exemption covers Claude config anywhere beneath it (fix 2): an ancestor remembered folder of
  // the project root, a nested repo under a remembered folder, a writable root.
  {
    name: "ancestor-remembered-project-claude-asks",
    thread: "wt",
    remembered: ["R/."],
    tool: "Write",
    target: "R/proj/.claude/settings.json",
    auto: "outside-x",
    ask: "outside-x",
  },
  {
    name: "ancestor-remembered-project-mcp-json-asks",
    thread: "wt",
    remembered: ["R/."],
    tool: "Write",
    target: "R/proj/.mcp.json",
    auto: "outside-x",
    ask: "outside-x",
  },
  {
    name: "ancestor-remembered-project-file-allowed",
    thread: "wt",
    remembered: ["R/."],
    tool: "Write",
    target: "R/proj/x.txt",
    auto: "allow",
    ask: "ask-mode",
  },
  {
    name: "remembered-nested-repo-claude-hook-asks",
    thread: "root",
    tool: "Write",
    target: "R/rem/nested/.claude/hooks/x",
    auto: "outside-x",
    ask: "outside-x",
  },
  {
    name: "remembered-nested-mcp-json-case-variant-asks",
    thread: "root",
    tool: "Write",
    target: "R/rem/nested/.MCP.json",
    auto: "outside-x",
    ask: "outside-x",
  },
  {
    name: "writable-claude-settings-asks",
    thread: "root",
    tool: "Write",
    target: "R/tmpx/x/.claude/settings.json",
    auto: "outside-x",
    ask: "outside-x",
  },
  {
    name: "writable-mcp-json-asks",
    thread: "root",
    tool: "Edit",
    target: "R/extra/.mcp.json",
    auto: "outside-x",
    ask: "outside-x",
  },
  {
    name: "bash-unsandboxed-writable-claude-asks",
    thread: "root",
    tool: "Bash",
    blockedPath: "R/tmpx/x/.claude/settings.json",
    auto: "outside-x",
    ask: "outside-x",
  },
  // Another project's `.aftermath/` (its card worktrees, board state) is guarded too: no remembered
  // folder or writable root covers it, and no folder is offered.
  {
    name: "remembered-other-project-worktree-asks",
    thread: "root",
    remembered: ["R/other"],
    tool: "Write",
    target: "R/other/.aftermath/worktrees/b1/x",
    auto: "outside-x",
    ask: "outside-x",
  },
  {
    name: "remembered-other-project-aftermath-case-variant-asks",
    thread: "root",
    remembered: ["R/other"],
    tool: "Edit",
    target: "R/other/.Aftermath/worktrees/b1/x",
    auto: "outside-x",
    ask: "outside-x",
  },
  {
    name: "bash-unsandboxed-remembered-other-project-worktree-asks",
    thread: "root",
    remembered: ["R/other"],
    tool: "Bash",
    blockedPath: "R/other/.aftermath/worktrees/b1/x",
    auto: "outside-x",
    ask: "outside-x",
  },
  {
    name: "writable-other-project-worktree-asks",
    thread: "root",
    tool: "Write",
    target: "R/tmpx/projB/.aftermath/worktrees/b1/x",
    auto: "outside-x",
    ask: "outside-x",
  },
  {
    name: "remembered-other-project-file-allowed",
    thread: "root",
    remembered: ["R/other"],
    tool: "Write",
    target: "R/other/x.txt",
    auto: "allow",
    ask: "ask-mode",
  },
  {
    // Stored `R/swapped`, now a symlink to `R/else`: ignored (fail closed), so `R/else` asks.
    name: "remembered-swapped-for-symlink-asks",
    thread: "root",
    remembered: ["R/swapped"],
    tool: "Write",
    target: "R/else/f",
    auto: "outside",
    ask: "outside",
  },
  {
    name: "bash-unsandboxed-remembered-swapped-asks",
    thread: "root",
    remembered: ["R/swapped"],
    tool: "Bash",
    blockedPath: "R/else/f",
    auto: "outside",
    ask: "outside",
  },
  {
    name: "symlink-temp-into-aftermath-asks",
    thread: "root",
    tool: "Write",
    target: "R/tmpx/to-aft/x",
    auto: "outside-x",
    ask: "outside-x",
  },
  { name: "write-elsewhere", thread: "root", tool: "Write", target: "R/else/f", auto: "outside", ask: "outside" },
  { name: "write-unknown", thread: "root", tool: "Write", target: null, auto: "outside-x", ask: "outside-x" },
  {
    // Most restrictive wins: the SDK's writable blockedPath never hides a guarded file_path.
    name: "write-guarded-target-writable-blocked",
    thread: "wt",
    tool: "Write",
    target: "R/proj/.aftermath/worktrees/b/x",
    blockedPath: "R/tmpx/f",
    askedOf: "target",
    auto: "outside-x",
    ask: "outside-x",
  },
  {
    name: "write-writable-target-guarded-blocked",
    thread: "root",
    tool: "Write",
    target: "R/tmpx/f",
    blockedPath: ".aftermath/x",
    askedOf: "blockedPath",
    auto: "outside-x",
    ask: "outside-x",
  },
  { name: "edit-inside", thread: "root", tool: "Edit", target: "src/a.ts", auto: "allow", ask: "ask-mode" },
  { name: "edit-temp", thread: "root", tool: "Edit", target: "R/tmpx/f", auto: "allow", ask: "outside" },
  {
    name: "edit-sibling-worktree",
    thread: "wt",
    tool: "Edit",
    target: "R/proj/.aftermath/worktrees/b/x",
    auto: "outside-x",
    ask: "outside-x",
  },
  {
    name: "notebook-edit-temp",
    thread: "root",
    tool: "NotebookEdit",
    notebook: true,
    target: "R/tmpx/n.ipynb",
    auto: "allow",
    ask: "outside",
  },
  {
    name: "notebook-edit-sibling-worktree",
    thread: "wt",
    tool: "NotebookEdit",
    notebook: true,
    target: "R/proj/.aftermath/worktrees/b/n.ipynb",
    auto: "outside-x",
    ask: "outside-x",
  },
  {
    name: "notebook-edit-elsewhere",
    thread: "root",
    tool: "NotebookEdit",
    notebook: true,
    target: "R/else/n.ipynb",
    auto: "outside",
    ask: "outside",
  },
  {
    name: "bash-relative-blocked-elsewhere",
    thread: "root",
    tool: "Bash",
    blockedPath: "../else/f",
    auto: "outside",
    ask: "outside",
  },
  { name: "bash-relative-blocked-temp", thread: "root", tool: "Bash", blockedPath: "../tmpx/f", auto: "allow", ask: "outside" },
  { name: "read-blocked-elsewhere", thread: "root", tool: "Read", blockedPath: "R/else/f", auto: "allow", ask: "outside" },
  { name: "read-blocked-aftermath", thread: "root", tool: "Read", blockedPath: ".aftermath/x", auto: "allow", ask: "outside-x" },
  { name: "read-blocked-remembered", thread: "root", tool: "Read", blockedPath: "R/rem/f", auto: "allow", ask: "allow" },
  { name: "read-no-blocked", thread: "root", tool: "Read", target: "R/else/f", auto: "allow", ask: "allow" },
  {
    name: "bash-sandboxed-blocked",
    thread: "root",
    sandboxed: true,
    tool: "Bash",
    blockedPath: "R/else/f",
    auto: "allow",
    ask: "outside",
  },
  { name: "bash-unsandboxed-temp", thread: "root", tool: "Bash", blockedPath: "R/tmpx/f", auto: "allow", ask: "outside" },
  { name: "bash-unsandboxed-remembered", thread: "root", tool: "Bash", blockedPath: "R/rem/f", auto: "allow", ask: "ask-mode" },
  { name: "bash-unsandboxed-elsewhere", thread: "root", tool: "Bash", blockedPath: "R/else/f", auto: "outside", ask: "outside" },
  {
    name: "bash-unsandboxed-aftermath",
    thread: "root",
    tool: "Bash",
    blockedPath: ".aftermath/x",
    auto: "outside-x",
    ask: "outside-x",
  },
  { name: "bash-no-blocked", thread: "root", tool: "Bash", auto: "allow", ask: "ask-mode" },
  {
    name: "nonowner-write-temp",
    thread: "root",
    forceAsk: true,
    configRoots: ["R/proj"],
    tool: "Write",
    target: "R/tmpx/f",
    auto: "deny",
    ask: "deny",
  },
  { name: "nonowner-write-remembered", thread: "root", forceAsk: true, tool: "Write", target: "R/rem/f", auto: "deny", ask: "deny" },
  {
    name: "nonowner-read-blocked",
    thread: "root",
    forceAsk: true,
    tool: "Read",
    blockedPath: "R/else/f",
    auto: "outside-x",
    ask: "outside-x",
  },
  {
    name: "device-install-sandboxed",
    thread: "root",
    sandboxed: true,
    tool: DEVICE_INSTALL_TOOL,
    auto: "device-install",
    ask: "device-install",
  },
];

const cwdOf = (thread: Thread): string => (thread === "root" ? p("proj") : p("proj/.aftermath/worktrees/a"));

const inputOf = (row: Row): DecideInput => {
  const cwd = cwdOf(row.thread);
  const aftermath = p("proj/.aftermath");
  const target = row.target === undefined || row.target === null ? undefined : abs(row.target);
  return {
    mode: "auto",
    toolName: row.tool,
    input:
      target === undefined
        ? row.tool === "Bash"
          ? { command: "true" }
          : {}
        : row.notebook === true
          ? { notebook_path: target }
          : { file_path: target },
    cwd,
    excluded: row.thread === "root" ? [aftermath] : [],
    deniedDirs: [aftermath],
    alwaysAllowed: [],
    blockedPath: row.blockedPath === undefined ? undefined : abs(row.blockedPath),
    sandboxed: row.sandboxed === true,
    forceAsk: row.forceAsk === true,
    configRoots: row.configRoots?.map(abs),
    writableRoots: row.writable?.map(abs) ?? [p("tmpx"), p("extra")],
    rememberedFolders: row.remembered?.map(abs) ?? [p("rem")],
    projectRoot: row.thread === "wt" ? p("proj") : undefined,
  };
};

/** The path an ask shows: the asked path, physical, relative to the thread's cwd when relative. */
const askedPath = (row: Row): string => {
  const raw =
    row.askedOf === "target" ? row.target : row.askedOf === "blockedPath" ? row.blockedPath : (row.blockedPath ?? row.target);
  if (raw === undefined || raw === null) return "(unknown path)";
  const a = abs(raw);
  return physicalPath(a.startsWith("/") ? a : join(cwdOf(row.thread), a));
};

const expected = (row: Row, e: Expect): Decision => {
  switch (e) {
    case "allow":
      return { kind: "allow" };
    case "deny":
      return { kind: "deny" };
    case "ask-mode":
      return { kind: "ask", reason: "ask-mode", allowAlways: true };
    case "ask-mode-x":
      return { kind: "ask", reason: "ask-mode", allowAlways: false };
    case "outside":
      return { kind: "ask", reason: "outside-cwd", path: askedPath(row), allowAlways: "folder" };
    case "outside-x":
      return { kind: "ask", reason: "outside-cwd", path: askedPath(row), allowAlways: false };
    case "device-install":
      return { kind: "ask", reason: "device-install", path: "(unknown path)", allowAlways: false };
  }
};

describe("decide: path classes", () => {
  const modes: ReadonlyArray<readonly [PermissionMode, "auto" | "ask"]> = [
    ["auto", "auto"],
    ["ask", "ask"],
  ];
  for (const [mode, key] of modes) {
    test.each(rows.map((row) => [row.name, row] as const))(`${mode}: %s`, (_name, row) => {
      expect(decide({ ...inputOf(row), mode })).toEqual(expected(row, row[key]));
    });
  }
});

describe("decide: rule files (C0 §1)", () => {
  const wt = () => p("proj/.aftermath/worktrees/a");
  const gateInput = (cwd: string, target: string, cardTurn: boolean, toolName = "Write"): DecideInput => ({
    mode: "auto",
    toolName,
    input: { file_path: target },
    cwd,
    excluded: [],
    deniedDirs: [p("proj/.aftermath")],
    alwaysAllowed: [],
    sandboxed: true,
    forceAsk: false,
    cardTurn,
    configRoots: [cwd, p("proj")],
    writableRoots: [p("tmpx"), p("extra")],
    rememberedFolders: [p("rem")],
    projectRoot: p("proj"),
  });
  const ruleTargets = (): ReadonlyArray<readonly [string, string]> => [
    ["cwd .claude/settings.json", join(wt(), ".claude/settings.json")],
    ["cwd .mcp.json", join(wt(), ".mcp.json")],
    ["cwd CLAUDE.md", join(wt(), "CLAUDE.md")],
    ["cwd sub/AGENTS.md", join(wt(), "sub/AGENTS.md")],
    ["cwd .Claude/x", join(wt(), ".Claude/x")],
    ["cwd CLAUDE.local.md", join(wt(), "CLAUDE.local.md")],
    ["cwd .github/workflows/ci.yml", join(wt(), ".github/workflows/ci.yml")],
    ["project root CLAUDE.md from another cwd", p("proj/CLAUDE.md")],
  ];

  test("card turn: every rule file is denied with the owner-chat message", () => {
    for (const [name, target] of ruleTargets()) {
      const decision = decide(gateInput(wt(), target, true));
      expect(decision.kind, name).toBe("deny");
      expect(decision.kind === "deny" ? decision.message : undefined, name).toBe(
        `${physicalPath(target)} is a rule file; rules change only in an owner chat.`,
      );
    }
  });

  test("card turn: Edit and NotebookEdit are denied too", () => {
    expect(decide(gateInput(wt(), join(wt(), "CLAUDE.md"), true, "Edit")).kind).toBe("deny");
    const notebook = { ...gateInput(wt(), "", true, "NotebookEdit"), input: { notebook_path: join(wt(), "AGENTS.md") } };
    expect(decide(notebook).kind).toBe("deny");
  });

  test("owner turn: every rule file asks, never rememberable", () => {
    for (const [name, target] of ruleTargets()) {
      expect(decide(gateInput(wt(), target, false)), name).toEqual({
        kind: "ask",
        reason: "outside-cwd",
        path: physicalPath(target),
        allowAlways: false,
      });
    }
  });

  test("owner root thread: CLAUDE.md in its own cwd asks", () => {
    expect(decide(gateInput(p("proj"), p("proj/CLAUDE.md"), false))).toEqual({
      kind: "ask",
      reason: "outside-cwd",
      path: p("proj/CLAUDE.md"),
      allowAlways: false,
    });
  });

  test("ordinary files inside the cwd still go through", () => {
    expect(decide(gateInput(wt(), join(wt(), "src/a.ts"), true))).toEqual({ kind: "allow" });
    expect(decide(gateInput(wt(), join(wt(), "src/claude.ts"), true))).toEqual({ kind: "allow" });
    expect(decide(gateInput(wt(), join(wt(), "README.md"), false))).toEqual({ kind: "allow" });
  });

  test("own-cwd .aftermath worktree paths are unchanged", () => {
    // The card worktree lies in `.aftermath/`: its own files stay inside, a sibling's stay guarded.
    expect(decide(gateInput(wt(), join(wt(), "x.ts"), true))).toEqual({ kind: "allow" });
    expect(decide(gateInput(wt(), p("proj/.aftermath/worktrees/b/x"), true))).toEqual({
      kind: "ask",
      reason: "outside-cwd",
      path: p("proj/.aftermath/worktrees/b/x"),
      allowAlways: false,
    });
  });

  test("reads of rule files are not refused", () => {
    expect(decide(gateInput(wt(), join(wt(), "CLAUDE.md"), true, "Read"))).toEqual({ kind: "allow" });
  });
});

describe("decide: no asks in card turns (C1 §6)", () => {
  const wt = () => p("proj/.aftermath/worktrees/a");
  const input = (toolName: string, toolInput: unknown, o: { cardTurn: boolean; mode?: PermissionMode; forceAsk?: boolean }): DecideInput => ({
    mode: o.mode ?? "auto",
    toolName,
    input: toolInput,
    cwd: wt(),
    excluded: [],
    deniedDirs: [p("proj/.aftermath")],
    alwaysAllowed: [],
    sandboxed: true,
    forceAsk: o.forceAsk ?? false,
    cardTurn: o.cardTurn,
    configRoots: [wt(), p("proj")],
    projectRoot: p("proj"),
  });
  const question = { questions: [{ question: "Which?", options: [] }] };
  const ownerAsk: Decision = { kind: "ask", reason: "ask-mode", allowAlways: false };

  test("a card turn's question is denied with the spec's message, in every mode and for a non-owner card", () => {
    expect(CARD_QUESTION_DENY_MESSAGE).toBe(
      // AFT-565: a decision only the owner can make goes through board_ask_owner (the card waits).
      "No human is available. Decide yourself from the card, the spec and the repo, and state the assumption you made in your final message. Only when the card's own rule says to wait for the owner, or the choice is one only the owner can make, ask with board_ask_owner and end your turn: the card waits for the owner's answer.",
    );
    for (const mode of ["auto", "ask", "plan"] as const) {
      for (const forceAsk of [false, true]) {
        expect(decide(input(QUESTION_TOOL, question, { cardTurn: true, mode, forceAsk })), `${mode} ${forceAsk}`).toEqual({
          kind: "deny",
          message: CARD_QUESTION_DENY_MESSAGE,
        });
      }
    }
  });

  test("a card turn's plan goes through in auto and ask mode, with the plan for the activity", () => {
    for (const mode of ["auto", "ask"] as const) {
      expect(decide(input(PLAN_TOOL, { plan: "  1. do it\n2. test it " }, { cardTurn: true, mode }))).toEqual({
        kind: "allow",
        plan: "1. do it\n2. test it",
      });
    }
    expect(decide(input(PLAN_TOOL, {}, { cardTurn: true }))).toEqual({ kind: "allow", plan: "" });
  });

  test("a plan-mode card turn still stops at its plan", () => {
    expect(decide(input(PLAN_TOOL, { plan: "x" }, { cardTurn: true, mode: "plan" }))).toEqual(ownerAsk);
  });

  test("a remote non-owner's (forceAsk) card turn still stops at its plan, in every mode", () => {
    for (const mode of ["auto", "ask", "plan"] as const) {
      expect(decide(input(PLAN_TOOL, { plan: "x" }, { cardTurn: true, forceAsk: true, mode }))).toEqual(ownerAsk);
    }
  });

  test("owner chats are unchanged: questions and plans ask", () => {
    for (const mode of ["auto", "ask", "plan"] as const) {
      expect(decide(input(QUESTION_TOOL, question, { cardTurn: false, mode }))).toEqual(ownerAsk);
      expect(decide(input(PLAN_TOOL, { plan: "x" }, { cardTurn: false, mode }))).toEqual(ownerAsk);
    }
  });

  test("ask-mode and forceAsk card writes still ask", () => {
    expect(decide(input("Bash", { command: "ls" }, { cardTurn: true, mode: "ask" }))).toEqual({
      kind: "ask",
      reason: "ask-mode",
      allowAlways: true,
    });
    expect(decide(input("Write", { file_path: join(wt(), "x.ts") }, { cardTurn: true, forceAsk: true }))).toEqual(ownerAsk);
  });

  test("C1 §7: a card turn's progress note is never asked, in any mode or for a non-owner card", () => {
    for (const mode of ["auto", "ask", "plan"] as const) {
      for (const forceAsk of [false, true]) {
        expect(decide(input(PROGRESS_TOOL, { text: "next: tests" }, { cardTurn: true, mode, forceAsk })), `${mode} ${forceAsk}`).toEqual({
          kind: "allow",
        });
      }
    }
    // Off a card turn it is an ordinary write tool (no turn but a card's gets it anyway).
    expect(decide(input(PROGRESS_TOOL, { text: "x" }, { cardTurn: false, mode: "ask" }))).toEqual({
      kind: "ask",
      reason: "ask-mode",
      allowAlways: true,
    });
  });

  test("2026-12-11: an owner's card turn runs its affected e2e tests without asking; a non-owner's card never runs them", () => {
    for (const mode of ["auto", "ask", "plan"] as const) {
      expect(decide(input(PRECHECK_TOOL, {}, { cardTurn: true, mode })), mode).toEqual({ kind: "allow" });
      expect(decide(input(PRECHECK_TOOL, {}, { cardTurn: true, mode, forceAsk: true })).kind, mode).not.toBe("allow");
    }
  });

  test("AFT-600: an owner's card turn installs its dependencies without asking; a non-owner's card never does", () => {
    for (const mode of ["auto", "ask", "plan"] as const) {
      expect(decide(input(DEPS_TOOL, {}, { cardTurn: true, mode })), mode).toEqual({ kind: "allow" });
      expect(decide(input(DEPS_TOOL, {}, { cardTurn: true, mode, forceAsk: true })).kind, mode).not.toBe("allow");
    }
  });

  test("card 2026-12-08: a sandboxed chat's install of an Xcode project is refused without asking", () => {
    expect(decide(input(DEVICE_INSTALL_TOOL, { project: "/p/App.xcodeproj", scheme: "App" }, { cardTurn: false }))).toEqual({
      kind: "deny",
      message: DEVICE_SANDBOXED_BUILD_COPY,
    });
    // A build path still asks, project or not.
    expect(decide(input(DEVICE_INSTALL_TOOL, { path: "/p/App.app", project: "/p/App.xcodeproj" }, { cardTurn: false }))).toMatchObject({
      kind: "ask",
      reason: "device-install",
    });
  });

  test("the activity line folds whitespace and cuts a long plan", () => {
    expect(planAutoApprovedLine("")).toBe("Plan approved automatically");
    expect(planAutoApprovedLine("1. a\n\n2. b")).toBe("Plan approved automatically: 1. a 2. b");
    const line = planAutoApprovedLine("x".repeat(900));
    expect(line.endsWith("…")).toBe(true);
    expect(line.length).toBe("Plan approved automatically: ".length + 500);
  });
});

test("an unattended turn's unsandboxed Bash in Auto asks only for a guarded path", () => {
  const elsewhere: Row = { name: "x", thread: "wt", tool: "Bash", blockedPath: "R/else/f", auto: "allow", ask: "outside" };
  const card = { ...inputOf(elsewhere), cardTurn: true };
  expect(decide(card)).toEqual({ kind: "allow" });
  // The project's own checkout is a plain outside path too.
  expect(decide({ ...card, blockedPath: abs("R/proj/f") })).toEqual({ kind: "allow" });
  // Claude config and another card's worktree still go to the owner.
  for (const path of ["R/else/.claude/settings.json", "R/proj/.claude/settings.json", "R/proj/.aftermath/worktrees/b/f"]) {
    expect(decide({ ...card, blockedPath: abs(path) }).kind).toBe("ask");
  }
  // An owner's chat, Ask mode, a write tool and a non-owner's turn: unchanged.
  expect(decide({ ...card, cardTurn: false }).kind).toBe("ask");
  expect(decide({ ...card, mode: "ask" }).kind).toBe("ask");
  expect(decide({ ...card, toolName: "Write", input: { file_path: abs("R/else/f") } }).kind).toBe("ask");
  expect(decide({ ...card, forceAsk: true }).kind).toBe("ask");
});
