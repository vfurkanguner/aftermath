import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { physicalPath } from "../fs/physical-path.js";
import { rememberableFolder, rememberableFolders } from "./allowed-folders.js";
import { type DecideInput, decide, ruleFileDenyMessage } from "./approval-gate.js";
import { linkedClaudeWorktree } from "./claude-worktrees.js";

/**
 * Owner request 2026-12-11: a Claude Code worktree (`<repo>/.claude/worktrees/<name>`, a git linked
 * worktree) is project code: it asks as any folder outside the cwd, with "Always allow this folder"
 * (its top-level) and "Always allow all worktrees of this repo" (`<repo>/.claude/worktrees`).
 * Everything else under `.claude` stays guarded, and every doubt asks. Real `git worktree add`
 * worktrees under one temp root `R`; `home` is `R/home`.
 */

let R = "";
let home = "";
const p = (rel: string): string => join(R, rel);
const repo = (rel = ""): string => p(join("repo", rel));
const WT = ".claude/worktrees";

const git = (cwd: string, ...args: string[]): void => {
  execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "init.defaultBranch=main", ...args], {
    cwd,
    stdio: "ignore",
  });
};

beforeAll(() => {
  R = physicalPath(mkdtempSync(join(tmpdir(), "claude-worktrees-")));
  home = p("home");
  mkdirSync(home, { recursive: true });
  mkdirSync(repo(), { recursive: true });
  git(repo(), "init");
  git(repo(), "commit", "--allow-empty", "-m", "init");
  git(repo(), "worktree", "add", "-b", "wt1", `${WT}/wt1`);
  mkdirSync(repo(`${WT}/wt1/src`), { recursive: true });
  mkdirSync(repo(".claude/hooks"), { recursive: true });
  // A fake worktree naming wt1's real admin dir: git's back link points at wt1, not here.
  mkdirSync(repo(`${WT}/fake`), { recursive: true });
  writeFileSync(repo(`${WT}/fake/.git`), `gitdir: ${repo(".git/worktrees/wt1")}\n`);
  // A fake worktree naming another repo's git dir.
  mkdirSync(p("other/.git/worktrees/x"), { recursive: true });
  mkdirSync(repo(`${WT}/foreign`), { recursive: true });
  writeFileSync(repo(`${WT}/foreign/.git`), `gitdir: ${p("other/.git/worktrees/x")}\n`);
  // A plain directory with no `.git`.
  mkdirSync(repo(`${WT}/plain`), { recursive: true });
  // Symlinks: a "worktree" that is a link to the repo's Claude config, and one whose `.git` is a link.
  symlinkSync(repo(".claude"), repo(`${WT}/evil`));
  mkdirSync(repo(`${WT}/linked-git`), { recursive: true });
  symlinkSync(repo(`${WT}/wt1/.git`), repo(`${WT}/linked-git/.git`));
});

afterAll(() => {
  if (R !== "") rmSync(R, { recursive: true, force: true });
});

/** An owner's Auto-mode Write in a root chat of `repo` (cwd and project root), with `extra` on top. */
const write = (target: string, extra: Partial<DecideInput> = {}) =>
  decide({
    mode: "auto",
    toolName: "Write",
    input: { file_path: target },
    cwd: repo(),
    excluded: [],
    alwaysAllowed: [],
    projectRoot: repo(),
    ...extra,
  });

const folderAsk = (path: string) => ({ kind: "ask", reason: "outside-cwd", path, allowAlways: "folder" });
const guardedAsk = (path: string) => ({ kind: "ask", reason: "outside-cwd", path, allowAlways: false });

test("a real Claude Code worktree is detected; its hop, container and top-level are named", () => {
  expect(linkedClaudeWorktree(repo(`${WT}/wt1/src/a.ts`))).toEqual({
    hop: repo().split("/").length,
    repoRoot: repo(),
    container: repo(WT),
    top: repo(`${WT}/wt1`),
  });
});

test("a write in a worktree under the cwd asks with the folder offer, both folders offered", () => {
  const target = repo(`${WT}/wt1/src/a.ts`);
  expect(write(target)).toEqual(folderAsk(target));
  expect(rememberableFolders(target, home, [])).toEqual({ folder: repo(`${WT}/wt1`), worktrees: repo(WT) });
});

test("from another folder (a card's worktree as cwd) the worktree is an outside folder too", () => {
  mkdirSync(p("card"), { recursive: true });
  const target = repo(`${WT}/wt1/src/a.ts`);
  expect(write(target, { cwd: p("card"), projectRoot: p("card") })).toEqual(folderAsk(target));
});

test("the worktree remembered: writes and reads there stop asking", () => {
  const remembered = { rememberedFolders: [repo(`${WT}/wt1`)] };
  expect(write(repo(`${WT}/wt1/src/a.ts`), remembered)).toEqual({ kind: "allow" });
  expect(write(repo(`${WT}/wt1/src/a.ts`), { ...remembered, mode: "ask", alwaysAllowed: ["Write"] })).toEqual({ kind: "allow" });
  const read = decide({
    mode: "ask",
    toolName: "Read",
    input: { file_path: repo(`${WT}/wt1/src/a.ts`) },
    blockedPath: repo(`${WT}/wt1/src/a.ts`),
    cwd: p("home"),
    excluded: [],
    alwaysAllowed: [],
    ...remembered,
  });
  expect(read).toEqual({ kind: "allow" });
});

test("all worktrees remembered: a worktree made later stops asking too", () => {
  git(repo(), "worktree", "add", "-b", "wt2", `${WT}/wt2`);
  const remembered = { rememberedFolders: [repo(WT)] };
  expect(write(repo(`${WT}/wt1/src/a.ts`), remembered)).toEqual({ kind: "allow" });
  expect(write(repo(`${WT}/wt2/new.ts`), remembered)).toEqual({ kind: "allow" });
});

test("all worktrees remembered: what is not a real worktree under it still asks, never rememberable", () => {
  const remembered = { rememberedFolders: [repo(WT)] };
  for (const rel of ["fake/a.ts", "foreign/a.ts", "plain/a.ts", "settings.json", "linked-git/a.ts"]) {
    const target = repo(`${WT}/${rel}`);
    expect(write(target, remembered), rel).toEqual(guardedAsk(target));
  }
});

test.each([
  ["CLAUDE.md at the worktree's top", `${WT}/wt1/CLAUDE.md`],
  ["AGENTS.md deeper in the worktree", `${WT}/wt1/src/AGENTS.md`],
  ["the worktree's own .claude/settings.json", `${WT}/wt1/.claude/settings.json`],
  ["the worktree's own .mcp.json", `${WT}/wt1/.mcp.json`],
  ["the worktree's .github/workflows", `${WT}/wt1/.github/workflows/ci.yml`],
  ["an .aftermath inside the worktree", `${WT}/wt1/.aftermath/board.json`],
])("a rule file or guarded path inside a worktree still asks, remembered or not: %s", (_label, rel) => {
  const target = repo(rel);
  for (const rememberedFolders of [[], [repo(`${WT}/wt1`)], [repo(WT)], [repo()]]) {
    expect(write(target, { rememberedFolders })).toEqual(guardedAsk(target));
  }
});

test("the repo's own CLAUDE.md still asks, with no folder offer", () => {
  const target = repo("CLAUDE.md");
  expect(write(target, { rememberedFolders: [repo(WT)] })).toEqual(guardedAsk(target));
});

test("a card turn's write to a rule file inside a worktree is refused with the rule-file message", () => {
  const target = repo(`${WT}/wt1/CLAUDE.md`);
  expect(write(target, { cardTurn: true, rememberedFolders: [repo(WT)] })).toEqual({
    kind: "deny",
    message: ruleFileDenyMessage(target),
  });
});

test.each([
  [".claude/settings.json", ".claude/settings.json"],
  [".claude/settings.local.json", ".claude/settings.local.json"],
  [".claude/hooks/x.sh", ".claude/hooks/x.sh"],
  [".claude/commands/c.md", ".claude/commands/c.md"],
  [".claude/agents/a.md", ".claude/agents/a.md"],
  [".claude/skills/s/SKILL.md", ".claude/skills/s/SKILL.md"],
  [".mcp.json", ".mcp.json"],
  [".claude/worktrees itself (no name)", ".claude/worktrees"],
  [".aftermath/worktrees/card/x", ".aftermath/worktrees/card/x"],
])("the repo's own %s still asks, with nothing to remember", (_label, rel) => {
  const target = repo(rel);
  expect(write(target, { rememberedFolders: [repo(WT)] })).toEqual(guardedAsk(target));
  expect(rememberableFolder(target, home, [])).toBeNull();
});

test("a fake worktree (its .git names wt1's admin dir, or another repo's) is refused", () => {
  for (const name of ["fake", "foreign", "plain"]) {
    const target = repo(`${WT}/${name}/a.ts`);
    expect(linkedClaudeWorktree(target), name).toBeNull();
    expect(write(target), name).toEqual(guardedAsk(target));
    expect(rememberableFolders(target, home, []), name).toBeNull();
  }
});

test("symlinks are refused: a link to the repo's .claude, and a worktree whose .git is a link", () => {
  // `evil` → `<repo>/.claude`: the physical target is the repo's own settings.
  const viaLink = repo(`${WT}/evil/settings.json`);
  expect(write(viaLink)).toEqual(guardedAsk(repo(".claude/settings.json")));
  const linkedGit = repo(`${WT}/linked-git/a.ts`);
  expect(linkedClaudeWorktree(linkedGit)).toBeNull();
  expect(write(linkedGit)).toEqual(guardedAsk(linkedGit));
  expect(rememberableFolders(linkedGit, home, [])).toBeNull();
});

test("a case variant of .claude or worktrees in the spelled target asks as before", () => {
  for (const spelled of [repo(".Claude/worktrees/wt1/src/a.ts"), repo(".claude/Worktrees/wt1/src/a.ts")]) {
    const decision = write(spelled, { rememberedFolders: [repo(`${WT}/wt1`)] });
    expect(decision.kind, spelled).toBe("ask");
    expect("allowAlways" in decision ? decision.allowAlways : undefined, spelled).toBe(false);
  }
});

test("a forbidden root above the worktree: nothing is offered", () => {
  const target = repo(`${WT}/wt1/src/a.ts`);
  expect(rememberableFolders(target, home, [repo()])).toBeNull();
});
