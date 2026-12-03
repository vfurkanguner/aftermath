import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { physicalPath } from "../fs/physical-path.js";
import { rememberableFolder } from "./allowed-folders.js";

/**
 * Auto-mode approvals (Task 4): the folder "Always allow this folder" stores for an asked path.
 * Real directories under one temp root `R`; `home` is `R/home`, never the real home.
 */

let R = "";
let home = "";
const p = (rel: string): string => join(R, rel);

beforeAll(() => {
  R = physicalPath(mkdtempSync(join(tmpdir(), "allowed-folders-")));
  home = p("home");
  mkdirSync(p("repo/.git"), { recursive: true });
  mkdirSync(p("repo/src"), { recursive: true });
  mkdirSync(p("wt/src"), { recursive: true });
  writeFileSync(p("wt/.git"), "gitdir: /elsewhere/.git/worktrees/wt\n");
  mkdirSync(p("plain"), { recursive: true });
  mkdirSync(p("other/.claude"), { recursive: true });
  mkdirSync(join(home, "Library/LaunchAgents"), { recursive: true });
  mkdirSync(join(home, ".claude"), { recursive: true });
});

afterAll(() => {
  if (R !== "") rmSync(R, { recursive: true, force: true });
});

test("inside a git repo: the repo top-level", () => {
  expect(rememberableFolder(p("repo/src/a.ts"), home, [])).toBe(p("repo"));
});

test("inside a linked worktree: its own top-level", () => {
  expect(rememberableFolder(p("wt/src/a.ts"), home, [])).toBe(p("wt"));
});

test("no repo: the parent directory", () => {
  expect(rememberableFolder(p("plain/f.txt"), home, [])).toBe(p("plain"));
});

test("a forbidden root (the data dir): null", () => {
  expect(rememberableFolder(p("plain/f.txt"), home, [p("plain")])).toBeNull();
});

test.each([
  ["~/.zshrc (→ home)", () => join(home, ".zshrc")],
  ["~/Library/LaunchAgents/x.plist", () => join(home, "Library/LaunchAgents/x.plist")],
  ["~/.claude/settings.json", () => join(home, ".claude/settings.json")],
  ["<R>/other/.claude/settings.json", () => p("other/.claude/settings.json")],
  ["<R>/repo/.claude/settings.json (the repo holds it)", () => p("repo/.claude/settings.json")],
  ["<R>/repo/.mcp.json", () => p("repo/.mcp.json")],
  ["/etc/hosts (top-level parent)", () => "/etc/hosts"],
  ["<R>/repo/.aftermath/worktrees/b1/x (another project's card worktree)", () => p("repo/.aftermath/worktrees/b1/x")],
  ["<R>/repo/.Aftermath/board.json (case variant)", () => p("repo/.Aftermath/board.json")],
  ["<R>/plain/.aftermath/x (no repo)", () => p("plain/.aftermath/x")],
])("%s → null", (_label, asked) => {
  expect(rememberableFolder(asked(), home, [])).toBeNull();
});
