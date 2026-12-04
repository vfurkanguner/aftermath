import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { physicalPath } from "../fs/physical-path.js";
import { READ_DENIED_HOME_PATHS, sandboxPolicyFor, validateExtraWritePath, withoutProjectClaudeConfig } from "./policy.js";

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
    turnConfigDir: null,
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

test("C0 §2 Reads: denyRead holds every credential location, each account config dir and the data dir", () => {
  const accountA = p("data/accounts/a/config");
  const accountB = p("elsewhere/b-config");
  const result = sandboxPolicyFor({
    cwd: p("repo/src"),
    worktreeGitCommonDir: null,
    excluded: [],
    prefs: { extraWritePaths: [] },
    home,
    accountConfigDirs: [accountA, accountB],
    dataDir: p("data"),
    turnConfigDir: null,
    projectRoots: [p("repo")],
  });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  const expected = [
    ".ssh",
    ".aws",
    ".gnupg",
    ".kube",
    ".config/gh",
    ".netrc",
    ".npmrc",
    ".docker/config.json",
    "Library/Keychains",
    ".claude.json",
  ].map((rel) => join(home, rel));
  expect(result.policy.denyRead).toEqual(expect.arrayContaining([...expected, accountA, accountB, p("data")]));
  // Reads of the project itself stay open.
  expect(result.policy.denyRead).not.toContain(p("repo"));
  expect(result.policy.denyRead).not.toContain(p("repo/src"));
  expect(new Set(result.policy.denyRead).size).toBe(result.policy.denyRead.length);
  // No turn account dir (the default account): only the attachments dir is re-allowed.
  expect(result.policy.allowRead).toEqual([p("data/attachments")]);
});

test("allowRead re-opens the turn account's shell snapshot and session env, and the attachments dir", () => {
  const own = p("data/accounts/a/config");
  const other = p("data/accounts/b/config");
  const result = sandboxPolicyFor({
    cwd: p("repo/src"),
    worktreeGitCommonDir: null,
    excluded: [],
    prefs: { extraWritePaths: [] },
    home,
    accountConfigDirs: [own, other],
    dataDir: p("data"),
    turnConfigDir: own,
    projectRoots: [p("repo")],
  });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.policy.allowRead).toEqual([
    join(own, "shell-snapshots"),
    join(own, "session-env"),
    // Oversized tool output (`projects/<slug>/<session>/tool-results`), skills and plugins.
    join(own, "projects"),
    join(own, "skills"),
    join(own, "plugins"),
    p("data/attachments"),
  ]);
  // The account's own config files (credentials, settings) are not re-opened.
  for (const file of [".credentials.json", ".claude.json", "settings.json"]) {
    expect(result.policy.allowRead.some((path) => join(own, file).startsWith(path))).toBe(false);
  }
  // The dirs themselves stay denied, and nothing of another account is re-opened.
  expect(result.policy.denyRead).toEqual(expect.arrayContaining([own, other, p("data")]));
  expect(result.policy.allowRead.some((path) => path.startsWith(other))).toBe(false);
});

test("denyRead holds the credential locations of the OS account's home too, when HOME differs", () => {
  // `home` is a scratch dir under the temp root; the OS account's real home is another.
  const accountHome = userInfo().homedir;
  expect(accountHome).not.toBe(home);
  const result = sandboxPolicyFor({
    cwd: p("repo/src"),
    worktreeGitCommonDir: null,
    excluded: [],
    prefs: { extraWritePaths: [] },
    home,
    accountConfigDirs: [],
    dataDir: p("data"),
    turnConfigDir: null,
    projectRoots: [p("repo")],
  });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  for (const h of [home, accountHome]) {
    expect(result.policy.denyRead).toEqual(expect.arrayContaining(READ_DENIED_HOME_PATHS.map((rel) => join(h, rel))));
  }
});

test("a folder merely named like .claude is ok", () => {
  expect(validateExtraWritePath(p("repo/.claude-notes"), home, [])).toBe("ok");
});
