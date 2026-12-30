import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { policyIsSound } from "@aftermath/agent-claude";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { physicalPath } from "../fs/physical-path.js";
import { READ_DENIED_HOME_PATHS, cliProjectFolderName, isRuleFile, sandboxPolicyFor, setComputerUseBundle, setSecretsRoot, tempRootIsRootLike, unixSocketDirsFor, validateExtraWritePath, withoutProjectClaudeConfig } from "./policy.js";

/**
 * Follow-up A1: an owner extra write path that is, or lies inside, a `.claude` directory or a
 * `.mcp.json` (case-folded) is refused, wherever it sits. Real directories under one temp root `R`;
 * `home` is `R/home`, never the real home.
 */

let R = "";
let home = "";
const p = (rel: string): string => join(R, rel);
/** The turn's thread (a UUID, as thread ids are). */
const THREAD = "0b9f6c1e-4d2a-4f7e-9a51-2c8d3e7f1a60";

beforeAll(() => {
  R = physicalPath(mkdtempSync(join(tmpdir(), "policy-extra-")));
  home = p("home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(p("repo/.claude/agents"), { recursive: true });
  mkdirSync(p("repo/src"), { recursive: true });
  mkdirSync(p("checkout/.git"), { recursive: true });
  // AFT-615 review: a `.git` file a sandboxed agent could plant in a root chat's folder.
  mkdirSync(p("planted"), { recursive: true });
  writeFileSync(p("planted/.git"), "gitdir: x\n");
  // AFT-597 review: a project reached through a symlink.
  symlinkSync(p("repo"), p("repo-link"));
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

test("a thread's worktrees in other repositories are writable, each with its git dir", () => {
  const result = sandboxPolicyFor({ cwd: p("repo/src"), cwdSockets: true, worktreeGitCommonDir: null, folders: [{ path: p("checkout"), gitDir: p("checkout/.git") }], excluded: [], prefs: { extraWritePaths: [] }, home, accountConfigDirs: [], dataDir: p("data"), turnConfigDir: null, threadId: THREAD, projectRoots: [p("repo"), p("checkout")] });
  expect(result.ok && result.policy.allowWrite).toEqual(expect.arrayContaining([p("checkout"), p("checkout/.git")]));
});

const policyFor = (extraWritePaths: ReadonlyArray<string>, cwdSockets = true) =>
  sandboxPolicyFor({
    cwd: p("repo/src"),
    // A card worktree (the caller's row says so).
    cwdSockets,
    worktreeGitCommonDir: null,
    excluded: [],
    prefs: { extraWritePaths },
    home,
    accountConfigDirs: [],
    dataDir: p("data"),
    turnConfigDir: null,
    threadId: THREAD,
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

test("Codex: ~/.codex (its plain-file login, auth.json) is read denied, write denied and never a write root", () => {
  const result = policyFor([]);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.policy.denyRead).toContain(join(home, ".codex"));
  expect(result.policy.denyWrite).toContain(join(home, ".codex"));
  // Programs OpenCode runs outside this turn sit in a cache every turn writes.
  expect(result.policy.denyWrite).toContain(join(home, ".cache/opencode"));
  expect(result.policy.allowRead.some((path) => path.startsWith(join(home, ".codex")))).toBe(false);
  const into = policyFor([join(home, ".codex/sessions")]);
  expect(into.ok).toBe(false);
});

test("C0 §1: denyWrite holds the top-level rule files under the cwd and each project root", () => {
  const result = sandboxPolicyFor({
    cwd: p("repo/.aftermath/worktrees/a"),
    worktreeGitCommonDir: null,
    excluded: [],
    prefs: { extraWritePaths: [] },
    home,
    accountConfigDirs: [],
    dataDir: p("data"),
    turnConfigDir: null,
    threadId: THREAD,
    projectRoots: [p("repo"), p("repo/.aftermath/worktrees/b")],
  });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  const roots = [p("repo/.aftermath/worktrees/a"), p("repo"), p("repo/.aftermath/worktrees/b")];
  const names = [".claude", ".mcp.json", "CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", ".github/workflows", ".vscode", ".idea", ".gitmodules"];
  expect(result.policy.denyWrite).toEqual(
    expect.arrayContaining(roots.flatMap((root) => names.map((name) => join(root, name)))),
  );
  // The cwd itself stays writable.
  expect(result.policy.denyWrite).not.toContain(p("repo/.aftermath/worktrees/a"));
  expect(new Set(result.policy.denyWrite).size).toBe(result.policy.denyWrite.length);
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
    threadId: THREAD,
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
    // Codex's home: its plain-file login (`auth.json`).
    ".codex",
  ].map((rel) => join(home, rel));
  expect(result.policy.denyRead).toEqual(expect.arrayContaining([...expected, accountA, accountB, p("data")]));
  // Reads of the project itself stay open.
  expect(result.policy.denyRead).not.toContain(p("repo"));
  expect(result.policy.denyRead).not.toContain(p("repo/src"));
  expect(new Set(result.policy.denyRead).size).toBe(result.policy.denyRead.length);
  // No turn account dir (the default account): only the thread's own attachment folder is re-allowed.
  expect(result.policy.allowRead).toEqual([p(`data/attachments/${THREAD}`)]);
});

test("a headless server's secrets folder outside the data dir is denied too", () => {
  setSecretsRoot(p("run/secrets"));
  try {
    const result = sandboxPolicyFor({
      cwd: p("repo/src"),
      worktreeGitCommonDir: null,
      excluded: [],
      prefs: { extraWritePaths: [] },
      home,
      accountConfigDirs: [],
      dataDir: p("data"),
      turnConfigDir: null,
      threadId: null,
      projectRoots: [p("repo")],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.policy.denyRead).toEqual(expect.arrayContaining([p("data"), p("run/secrets")]));
  } finally {
    setSecretsRoot(null);
  }
});

test("allowRead re-opens the turn account's shell snapshot and session env, and the thread's attachment folder", () => {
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
    threadId: THREAD,
    projectRoots: [p("repo")],
  });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.policy.allowRead).toEqual([
    join(own, "shell-snapshots"),
    join(own, "session-env"),
    join(own, "skills"),
    join(own, "plugins"),
    p(`data/attachments/${THREAD}`),
    // Oversized tool output: only this project's folders (cwd and project root), as the CLI names them.
    join(own, "projects", cliProjectFolderName(p("repo/src"))),
    join(own, "projects", cliProjectFolderName(p("repo"))),
  ]);
  // Not the account's whole `projects` dir (other projects' transcripts).
  expect(result.policy.allowRead).not.toContain(join(own, "projects"));
  // The account's own config files (credentials, settings) are not re-opened.
  for (const file of [".credentials.json", ".claude.json", "settings.json"]) {
    expect(result.policy.allowRead.some((path) => join(own, file).startsWith(path))).toBe(false);
  }
  // The dirs themselves stay denied, and nothing of another account is re-opened.
  expect(result.policy.denyRead).toEqual(expect.arrayContaining([own, other, p("data")]));
  expect(result.policy.allowRead.some((path) => path.startsWith(other))).toBe(false);
});

test("only the turn's own thread attachment folder is readable: not another thread's, a pending upload or the dir", () => {
  // Any file attaches: another project's chat may have sent a `.env` (card: scope attachment reads).
  const other = "7c1d2e3f-0000-4aaa-8bbb-123456789abc";
  const policy = (threadId: string | null) =>
    sandboxPolicyFor({
      cwd: p("repo/src"),
      worktreeGitCommonDir: null,
      excluded: [],
      prefs: { extraWritePaths: [] },
      home,
      accountConfigDirs: [],
      dataDir: p("data"),
      turnConfigDir: null,
      threadId,
      projectRoots: [p("repo")],
    });
  const result = policy(THREAD);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  const readable = (path: string) =>
    result.policy.denyRead.some((d) => path === d || path.startsWith(`${d}/`)) &&
    result.policy.allowRead.some((a) => path === a || path.startsWith(`${a}/`));
  expect(readable(p(`data/attachments/${THREAD}/a.env`))).toBe(true);
  expect(readable(p(`data/attachments/${other}/a.env`))).toBe(false);
  expect(readable(p("data/attachments/pending.json"))).toBe(false);
  expect(readable(p("data/attachments"))).toBe(false);
  expect(result.policy.allowRead).not.toContain(p("data/attachments"));
  // The data dir stays denied as a whole: nothing was widened.
  expect(result.policy.denyRead).toContain(p("data"));
  // No thread (a harness check), or an id that is no single safe path segment: no attachment read at all.
  for (const id of [null, "..", "a/b", ".partial", ""]) {
    const r = policy(id);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.policy.allowRead.some((a) => a.startsWith(p("data/attachments")))).toBe(false);
  }
});

test("this project's folder is re-allowed by its real path when the config dir is reached through a symlink", () => {
  // e2e failure: an account config dir under `/var/folders` is `/private/var/folders` to the
  // seatbelt, so the project folder entry needs the realpath spelling too.
  const real = p("data/accounts/linked/config");
  mkdirSync(real, { recursive: true });
  const link = p("cfg-link");
  symlinkSync(real, link);
  const result = sandboxPolicyFor({
    cwd: p("repo/src"),
    worktreeGitCommonDir: null,
    excluded: [],
    prefs: { extraWritePaths: [] },
    home,
    accountConfigDirs: [link],
    dataDir: p("data"),
    turnConfigDir: link,
    threadId: THREAD,
    projectRoots: [p("repo")],
  });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  const name = cliProjectFolderName(p("repo/src"));
  expect(result.policy.allowRead).toEqual(
    expect.arrayContaining([join(link, "projects", name), join(real, "projects", name), join(real, "skills")]),
  );
});

test("the CLI's project folder name: every non-alphanumeric becomes -", () => {
  expect(cliProjectFolderName("/Volumes/Dev/my repo/.aftermath/worktrees/c0-8")).toBe(
    "-Volumes-Dev-my-repo--aftermath-worktrees-c0-8",
  );
});

test("a project folder name the CLI would hash (over 200 chars) re-allows the whole projects dir", () => {
  const own = p("data/accounts/a/config");
  const deep = p(`repo/${"d".repeat(220)}`);
  mkdirSync(deep, { recursive: true });
  const result = sandboxPolicyFor({
    cwd: deep,
    worktreeGitCommonDir: null,
    excluded: [],
    prefs: { extraWritePaths: [] },
    home,
    accountConfigDirs: [own],
    dataDir: p("data"),
    turnConfigDir: own,
    threadId: THREAD,
    projectRoots: [p("repo")],
  });
  expect(result.ok).toBe(true);
  if (result.ok) expect(result.policy.allowRead).toContain(join(own, "projects"));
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
    threadId: THREAD,
    projectRoots: [p("repo")],
  });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  for (const h of [home, accountHome]) {
    expect(result.policy.denyRead).toEqual(expect.arrayContaining(READ_DENIED_HOME_PATHS.map((rel) => join(h, rel))));
  }
});

// The cloud host's Docker smoke (2026-12-15): on Linux the temp root is `/tmp` itself, a top-level
// dir, and was refused as `root`, so no sandboxed policy could be built there (macOS's resolves to
// `/private/tmp`). Only `/tmp` is waived.
test.each([
  ["/tmp", false],
  ["/private/tmp", false],
  ["/var/tmp", false],
  ["/", true],
  ["/home", true],
  ["/srv", true],
  ["/var", true],
  ["/TMP", true],
])("a temp root %s is root-like: %s", (path, refused) => {
  expect(tempRootIsRootLike(path)).toBe(refused);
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
  // AFT-594: the merge environment decides which packages' tests the merge check skips.
  "aftermath.merge.json",
  "Aftermath.Merge.JSON",
])("isRuleFile: %s is a rule file", (path) => {
  expect(isRuleFile(path)).toBe(true);
});

test.each(["src/claude.ts", "README.md", "aftermath.merge.json.bak", ".claude-notes/a.md", "docs/CLAUDE.md.bak", ".github/dependabot.yml", ""])(
  "isRuleFile: %s is not a rule file",
  (path) => {
    expect(isRuleFile(path)).toBe(false);
  },
);

test("computer use (review round 4): a sandboxed command may not read, so not run, the computer-use app", () => {
  const bundle = p("Aftermath.app/Contents/Resources/Aftermath Computer Use.app");
  const without = policyFor([]);
  expect(without.ok && without.policy.denyRead.includes(bundle)).toBe(false);
  setComputerUseBundle(bundle);
  try {
    const result = policyFor([]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.policy.denyRead).toContain(bundle);
      expect(result.policy.allowRead.some((a) => bundle.startsWith(a))).toBe(false);
    }
  } finally {
    setComputerUseBundle(null);
  }
});

/*
 * AFT-597: a sandboxed card's own test tooling could not open a unix socket (tsx's IPC pipe under
 * the sandbox's `TMPDIR`: EPERM), so its tests never ran. The policy now names the dirs sockets may
 * open under: the worktree and the CLI's sandbox temp dir, never a temp root whole (ssh-agent,
 * tmux) or docker's socket.
 */
test.runIf(process.platform === "darwin")("macOS: unix sockets may open under the worktree and the CLI's sandbox temp dir only", () => {
  const result = policyFor([]);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.policy.allowUnixSockets).toEqual([p("repo/src"), `/private/tmp/claude-${userInfo().uid}`]);
  // The OS temp dir (`/var/folders/…/T` for the server); inside a card's own sandbox it is the
  // CLI's dir itself, which is then rightly in the list.
  const osTemp = physicalPath(tmpdir());
  const wides = ["/private/tmp", "/var/run", join(home, ".docker/run"), ...(osTemp.startsWith("/private/tmp/claude-") ? [] : [osTemp])];
  for (const wide of wides) {
    expect(result.policy.allowUnixSockets).not.toContain(wide);
  }
});

test("unixSocketDirsFor: none on Linux (its sandbox cannot filter sockets by path)", () => {
  expect(unixSocketDirsFor("linux", "/work/repo", ["/work/repo", "/tmp"], 501)).toEqual([]);
});

test("unixSocketDirsFor: the worktree and the CLI's temp dir, each only inside a write root", () => {
  expect(unixSocketDirsFor("darwin", "/work/repo", ["/work/repo", "/private/tmp"], 501, true)).toEqual([
    "/work/repo",
    "/private/tmp/claude-501",
  ]);
  // No `/private/tmp` write root: the CLI's dir is left out, never opened on its own.
  expect(unixSocketDirsFor("darwin", "/work/repo", ["/work/repo"], 501, true)).toEqual(["/work/repo"]);
});

/*
 * AFT-597 review: a cwd reached through a symlink (`~/code` -> `/Volumes/X/code`, or a cwd under
 * `/var/folders`, whose real path is `/private/var/folders`) had its real path offered as a socket
 * dir, which no `allowWrite` entry holds as spelled; the adapter's `policyIsSound` then refused the
 * policy and every sandboxed turn ended sandbox-unavailable.
 */
test("a cwd reached through a symlink still gives a policy the adapter accepts", () => {
  const result = sandboxPolicyFor({
    cwd: p("repo-link/src"),
    cwdSockets: true,
    worktreeGitCommonDir: null,
    excluded: [],
    prefs: { extraWritePaths: [] },
    home,
    accountConfigDirs: [],
    dataDir: p("data"),
    turnConfigDir: null,
    threadId: THREAD,
    projectRoots: [p("repo")],
  });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(policyIsSound(result.policy)).toBe(true);
  if (process.platform === "darwin") expect(result.policy.allowUnixSockets).toContain(p("repo-link/src"));
});

test("unixSocketDirsFor never offers a symlinked cwd's real path that no write root holds as spelled", () => {
  // `repo-link` -> `repo`: the only write root is the link's spelling, so `repo/src` (the real
  // path) is under none as spelled, and the adapter would refuse it.
  const allowWrite = [p("repo-link")];
  const dirs = unixSocketDirsFor("darwin", p("repo-link/src"), allowWrite, 501, true);
  expect(dirs).toEqual([p("repo-link/src")]);
  expect(policyIsSound({ allowWrite, denyWrite: [], denyRead: [], allowRead: [], allowUnixSockets: dirs })).toBe(true);
});

test("AFT-615: the cwd is a socket dir only when the caller says it is the app's worktree; a planted .git file changes nothing", () => {
  const allowWrite = [p("checkout"), p("repo"), p("planted"), "/private/tmp"];
  // Not said: never, whatever the folder holds (a .git folder, none, or a .git file the agent wrote).
  for (const cwd of [p("checkout"), p("repo"), p("planted")]) {
    expect(unixSocketDirsFor("darwin", cwd, allowWrite, 501)).toEqual(["/private/tmp/claude-501"]);
  }
  expect(unixSocketDirsFor("darwin", p("repo/src"), allowWrite, 501, true)).toEqual([p("repo/src"), "/private/tmp/claude-501"]);
});

test.runIf(process.platform === "darwin")("AFT-615: a root chat's policy (no cwdSockets) opens no socket dir in its cwd", () => {
  const result = policyFor([], false);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.policy.allowUnixSockets ?? []).not.toContain(p("repo/src"));
});

test("unixSocketDirsFor keeps a dir only when a write root holds it as spelled", () => {
  // `/var/folders/...` is `/private/var/folders/...` really: the real spelling is under no root.
  expect(unixSocketDirsFor("darwin", "/var/folders/x/T/w", ["/var/folders/x/T", "/private/tmp"], 501, true)).toEqual([
    "/var/folders/x/T/w",
    "/private/tmp/claude-501",
  ]);
});
