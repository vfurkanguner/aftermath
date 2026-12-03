import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { physicalPath } from "../fs/physical-path.js";
import { validateExtraWritePath } from "./policy.js";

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

test("a folder merely named like .claude is ok", () => {
  expect(validateExtraWritePath(p("repo/.claude-notes"), home, [])).toBe("ok");
});
