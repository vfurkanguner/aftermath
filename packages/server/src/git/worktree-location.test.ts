import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { Effect } from "effect";
import { afterAll, beforeAll, expect } from "vite-plus/test";
import { sandboxPolicyFor } from "../sandbox/policy.js";
import { gitTest as test } from "../test-support/git-test.js";
import { workdirGitCheck } from "./project-git-dir.js";
import { branchPoint, createWorktree, moveWorktreeOutOfProject, removeWorktree, worktreeStatus } from "./worktree.js";
import {
  cardWorktreePath,
  cardWorktreesDir,
  legacyCardWorktreesDir,
  rootOfCardWorktree,
  setWorktreesHome,
  worktreesHomeFor,
} from "./worktree-location.js";

/**
 * AFT-584: card and chat worktrees live outside the project folder, so the repo's own lint, test
 * and typecheck commands (which do not read `.git/info/exclude`) never walk into them.
 */

let base = "";
let dataDir = "";
let root = "";
let sha = "";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Owner", "-c", "user.email=owner@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "pipe",
  })
    .toString()
    .trim();

/** Every file a tool that ignores only `node_modules` and `.git` would scan (`eslint .` in flat config, vitest's default exclude). */
const scanned = (dir: string): string[] => {
  const out: string[] = [];
  const walk = (at: string) => {
    for (const e of readdirSync(at, { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name === ".git") continue;
      const path = join(at, e.name);
      if (e.isDirectory()) walk(path);
      else out.push(relative(dir, path));
    }
  };
  walk(dir);
  return out.sort();
};

const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "aft-584-")));
  dataDir = join(base, "Aftermath");
  mkdirSync(dataDir);
  setWorktreesHome(worktreesHomeFor(dataDir));
  root = join(base, "proj");
  mkdirSync(join(root, "src"), { recursive: true });
  git(root, "init", "-q", "-b", "main");
  // A project whose typecheck and tests take every `.ts` under the root, as many do.
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { noEmit: true, strict: true }, include: ["**/*.ts"] }));
  writeFileSync(join(root, "src", "a.ts"), "export const a: number = 1;\n");
  writeFileSync(join(root, "src", "a.test.ts"), "export {};\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "init");
  sha = git(root, "rev-parse", "HEAD");
});

afterAll(() => {
  setWorktreesHome(null);
  if (base !== "") rmSync(base, { recursive: true, force: true });
});

test("the worktrees home is the data dir's sibling, never inside the data dir or the project", () => {
  expect(worktreesHomeFor(dataDir)).toBe(`${dataDir}-worktrees`);
  expect(cardWorktreesDir(root).startsWith(`${dataDir}-worktrees/proj-`)).toBe(true);
  expect(cardWorktreePath(root, "x")).toBe(join(cardWorktreesDir(root), "x"));
  // Two projects with the same folder name get two folders.
  expect(cardWorktreesDir(join(base, "other", "proj"))).not.toBe(cardWorktreesDir(root));
});

test("a new card worktree is created outside the project, and the project's lint/test/typecheck never see it", async () => {
  const made = await Effect.runPromise(createWorktree(root, "card-a", sha));
  expect(made.path).toBe(cardWorktreePath(root, "card-a"));
  expect(made.path.startsWith(`${root}/`)).toBe(false);
  expect(existsSync(join(made.path, "src", "a.ts"))).toBe(true);
  // The card edits its copy (a lint/type error the project's own commands must not report).
  writeFileSync(join(made.path, "src", "a.ts"), "export const a: number = 'broken';\n");
  // `eslint .` / `vitest run` in the root: the files they walk hold no card worktree copy.
  expect(scanned(root).filter((f) => !f.startsWith(".aftermath/"))).toEqual(["src/a.test.ts", "src/a.ts", "tsconfig.json"]);
  expect(scanned(root).some((f) => f.includes("card-a"))).toBe(false);
  expect(existsSync(legacyCardWorktreesDir(root))).toBe(false);
  // `tsc -p <root>`: only the root's own files, and no error from the card's copy.
  const listed = execFileSync(process.execPath, [tsc, "-p", root, "--listFilesOnly"], { cwd: root }).toString();
  const own = listed.split("\n").filter((l) => l.trim() !== "" && !l.includes("node_modules"));
  expect(own.every((l) => l.startsWith(`${root}/src/`))).toBe(true);
  execFileSync(process.execPath, [tsc, "-p", root], { cwd: root });
  // The worktree's own typecheck uses its own files only.
  const inWorktree = execFileSync(process.execPath, [tsc, "-p", made.path, "--listFilesOnly"], { cwd: made.path }).toString();
  expect(inWorktree.split("\n").filter((l) => l.trim() !== "" && !l.includes("node_modules")).every((l) => l.startsWith(`${made.path}/`))).toBe(true);
  // git still knows it, and the app's own checks accept it.
  expect(await Effect.runPromise(worktreeStatus(root, made.path, made.branch))).toBe("active");
  expect(await Effect.runPromise(branchPoint(made.path, sha))).toBe(sha);
});

test("a chat worktree's slug lands in the same place", async () => {
  const made = await Effect.runPromise(createWorktree(root, "chat-hello", sha));
  expect(made.path).toBe(cardWorktreePath(root, "chat-hello"));
  expect(workdirGitCheck(made.path).ok).toBe(true);
});

test("the worktree-pointer check: the new location's root comes from its pointer and must own the folder", async () => {
  const path = cardWorktreePath(root, "card-a");
  expect(rootOfCardWorktree(path)).toBe(root);
  expect(workdirGitCheck(path)).toMatchObject({ ok: true });
  // A folder outside both locations with a copied pointer is refused.
  const planted = join(base, "elsewhere", "card-a");
  mkdirSync(planted, { recursive: true });
  writeFileSync(join(planted, ".git"), readFileSync(join(path, ".git")));
  expect(rootOfCardWorktree(planted)).toBeNull();
  expect(workdirGitCheck(planted)).toMatchObject({ ok: false, issue: "worktree-pointer" });
  // A pointer naming another repo does not make this folder that repo's worktree.
  const fake = join(cardWorktreesDir(root), "card-fake");
  mkdirSync(fake, { recursive: true });
  writeFileSync(join(fake, ".git"), `gitdir: ${join(base, "other", ".git", "worktrees", "card-fake")}\n`);
  expect(rootOfCardWorktree(fake)).toBeNull();
  rmSync(fake, { recursive: true, force: true });
});

test("an existing worktree inside the project is moved out with git, and the empty legacy folder goes", async () => {
  git(root, "worktree", "add", "-q", ".aftermath/worktrees/old-card", "-b", "aftermath/old-card");
  const legacy = join(root, ".aftermath", "worktrees", "old-card");
  writeFileSync(join(legacy, "wip.txt"), "uncommitted\n");
  // Before the move it still works where it is.
  expect(workdirGitCheck(legacy).ok).toBe(true);
  expect(await Effect.runPromise(worktreeStatus(root, legacy, "aftermath/old-card"))).toBe("active");
  const moved = await Effect.runPromise(moveWorktreeOutOfProject(root, legacy));
  expect(moved).toBe(cardWorktreePath(root, "old-card"));
  expect(readFileSync(join(moved, "wip.txt"), "utf8")).toBe("uncommitted\n");
  expect(git(moved, "rev-parse", "--abbrev-ref", "HEAD")).toBe("aftermath/old-card");
  expect(workdirGitCheck(moved).ok).toBe(true);
  expect(existsSync(legacy)).toBe(false);
  expect(existsSync(legacyCardWorktreesDir(root))).toBe(false);
  expect(existsSync(dirname(legacyCardWorktreesDir(root)))).toBe(true);
  // A new worktree path is never one inside the project.
  const removed = await Effect.runPromise(removeWorktree(root, moved, "aftermath/old-card", { force: true, deleteBranch: false }));
  expect(removed.removed).toBe(true);
});

test("a legacy worktree git cannot move (locked) stays and keeps working at its old path", async () => {
  git(root, "worktree", "add", "-q", ".aftermath/worktrees/held", "-b", "aftermath/held");
  const legacy = join(root, ".aftermath", "worktrees", "held");
  git(root, "worktree", "lock", legacy);
  const exit = await Effect.runPromise(Effect.exit(moveWorktreeOutOfProject(root, legacy)));
  expect(exit._tag).toBe("Failure");
  expect(existsSync(join(legacy, "src", "a.ts"))).toBe(true);
  expect(workdirGitCheck(legacy).ok).toBe(true);
  expect(await Effect.runPromise(worktreeStatus(root, legacy, "aftermath/held"))).toBe("active");
  git(root, "worktree", "unlock", legacy);
});

test("sandbox policy: a worktree turn's cwd in the new location is a valid write root; inside the data dir it would not be", () => {
  const home = join(base, "home");
  mkdirSync(home, { recursive: true });
  const cwd = cardWorktreePath(root, "card-a");
  const input = {
    worktreeGitCommonDir: join(root, ".git"),
    excluded: [],
    prefs: { extraWritePaths: [] },
    home,
    accountConfigDirs: [join(dataDir, "accounts", "a", "config")],
    dataDir,
    turnConfigDir: null,
    threadId: null,
    projectRoots: [root, cwd],
  };
  const result = sandboxPolicyFor({ ...input, cwd });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.policy.allowWrite[0]).toBe(cwd);
  const under = (p: string, dir: string) => p === dir || p.startsWith(`${dir}/`);
  expect(result.policy.denyWrite.some((d) => under(cwd, d))).toBe(false);
  expect(result.policy.denyRead.some((d) => under(cwd, d))).toBe(false);
  // The main checkout (its node_modules the mirror links into) stays readable.
  expect(result.policy.denyRead.some((d) => under(join(root, "node_modules"), d))).toBe(false);
  // Why not `<dataDir>/worktrees`: the data dir is denied to every sandboxed turn (R9-1).
  const inData = sandboxPolicyFor({ ...input, cwd: join(dataDir, "worktrees", "x", "card-a") });
  expect(inData.ok).toBe(false);
});
