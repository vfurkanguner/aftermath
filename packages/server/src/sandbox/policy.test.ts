import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { physicalPath } from "../fs/physical-path.js";
import { isRuleFile, sandboxPolicyFor, validateExtraWritePath, withoutProjectClaudeConfig } from "./policy.js";

/**
 * Follow-up A1: an owner extra write path that is, or lies inside, a `.claude` directory or a
 * `.mcp.json` (case-folded) is refused, wherever it sits. Real directories under one temp root `R`;
 * `home` is `R/home`, never the real home.
 */

let R = "";
let home = "";
const p = (rel: string): string => join(R, rel);

beforeAll(() => {
  R = physicalPath(mkdtempSync(join(tmpdir(), "policy-extra-")));
  home = p("home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(p("repo/.claude/agents"), { recursive: true });
  mkdirSync(p("repo/src"), { recursive: true });
});

afterAll(() => {
  if (R !== "") rmSync(R, { recursive: true, force: true });
});

test("a plain project folder is ok", () => {
  expect(validateExtraWritePath(p("repo/src"), home, [])).toBe("ok");
});

test.each([
  ["~/.claude", () => join(home, ".claude")],
  ["<repo>/.claude", () => p("repo/.claude")],
  ["<repo>/.claude/agents", () => p("repo/.claude/agents")],
  ["<repo>/.CLAUDE (case variant)", () => p("repo/.CLAUDE")],
  ["<repo>/.mcp.json", () => p("repo/.mcp.json")],
  ["<repo>/.MCP.json (case variant)", () => p("repo/.MCP.json")],
])("refuses %s as claude-dir", (_name, path) => {
  expect(validateExtraWritePath(path(), home, [])).toBe("claude-dir");
});

const policyFor = (extraWritePaths: ReadonlyArray<string>) =>
  sandboxPolicyFor({
    cwd: p("repo/src"),
    worktreeGitCommonDir: null,
    excluded: [],
    prefs: { extraWritePaths },
    home,
    accountConfigDirs: [],
    dataDir: p("data"),
    projectRoots: [p("repo")],
  });

test("turn time: an entry saved before the check that points into .claude is refused (R9-3)", () => {
  const extra = [p("repo/src"), p("repo/.CLAUDE/agents")];
  const result = policyFor(extra);
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.issue).toMatchObject({ list: "allowWrite", issue: "claude-dir" });
  // The same entry is skipped for the Auto-mode approval gate's writable roots.
  expect(withoutProjectClaudeConfig(extra)).toEqual([p("repo/src")]);
  expect(withoutProjectClaudeConfig([p("repo/.mcp.json")])).toEqual([]);
});

test("a folder merely named like .claude is ok", () => {
  expect(validateExtraWritePath(p("repo/.claude-notes"), home, [])).toBe("ok");
});

// C0 §1: the one rule-file predicate. How it could fail: a nested or case-varied `claude.md`, or a
// workflow file, is not a rule file, so a card changes its own rules unnoticed.
test.each([
  "CLAUDE.md",
  "docs/claude.md",
  "pkg/AGENTS.md",
  ".claude/settings.json",
  ".Claude/x",
  ".mcp.json",
  "sub/.mcp.json",
  ".github/workflows/ci.yml",
  "CLAUDE.local.md",
])("isRuleFile: %s is a rule file", (path) => {
  expect(isRuleFile(path)).toBe(true);
});

test.each(["src/claude.ts", "README.md", ".claude-notes/a.md", "docs/CLAUDE.md.bak", ".github/dependabot.yml", ""])(
  "isRuleFile: %s is not a rule file",
  (path) => {
    expect(isRuleFile(path)).toBe(false);
  },
);
