import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit } from "effect";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import { gitTest } from "../test-support/git-test.js";
import {
  nestedRepoDetail,
  nestedRepoPath,
  nestedRepoState,
  type ProjectGitCheck,
  projectGitDir,
  requireProjectGitDir,
  shellQuote,
  workdirGitCheck,
  worktreeGitDir,
} from "./project-git-dir.js";

/**
 * AFT-601: a project whose `.git` fails a trust check is refused with a detail that names the
 * check (the file, the setting or the path) and the command that fixes it; git's default hooks
 * folder spelled out in `core.hooksPath` and `submodule.active` are not refused.
 * The `.git` folders are made by hand: the check never asks git.
 */

let base = "";
let root = "";
let gitDir = "";
let config = "";

const CONFIG_HEAD = "[core]\n\trepositoryformatversion = 0\n\tbare = false\n";

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "aft-601-")));
  root = join(base, "project");
  gitDir = join(root, ".git");
  config = join(gitDir, "config");
  mkdirSync(join(gitDir, "hooks"), { recursive: true });
  writeFileSync(config, CONFIG_HEAD);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const withConfig = (extra: string) => writeFileSync(config, `${CONFIG_HEAD}${extra}`);

const refusal = (check: ProjectGitCheck) => {
  if (check.ok) throw new Error("expected a refusal, the check passed");
  return check;
};

describe("config settings: the detail names the setting, the file and the fix", () => {
  test("core.hooksPath into a writable folder of .git", () => {
    mkdirSync(join(gitDir, "myhooks"));
    withConfig("\thooksPath = .git/myhooks\n");
    const r = refusal(projectGitDir(root));
    expect(r.issue).toBe("config-redirect");
    expect(r.detail).toContain("core.hooksPath = .git/myhooks");
    expect(r.detail).toContain(config);
    expect(r.detail).toContain(`Fix: git config --file ${shellQuote(config)} --unset-all 'core.hooksPath'`);
  });

  test("core.hooksPath at .git/hooks (git's default, write-protected) is allowed", () => {
    withConfig("\thooksPath = .git/hooks\n");
    expect(projectGitDir(root)).toEqual({ ok: true, gitDir });
  });

  test("core.hooksPath at a folder inside .git/hooks is allowed", () => {
    mkdirSync(join(gitDir, "hooks", "husky"));
    withConfig(`\thooksPath = ${join(gitDir, "hooks", "husky")}\n`);
    expect(projectGitDir(root).ok).toBe(true);
  });

  test("core.hooksPath escaping .git/hooks with .. is still refused", () => {
    withConfig("\thooksPath = .git/hooks/../evil\n");
    expect(refusal(projectGitDir(root)).detail).toContain("core.hooksPath");
  });

  test("submodule.active alone is allowed", () => {
    withConfig('[submodule]\n\tactive = .\n[submodule "lib"]\n\tactive = true\n\turl = https://example.com/lib.git\n');
    expect(projectGitDir(root).ok).toBe(true);
  });

  test("core.worktree", () => {
    withConfig("\tworktree = /elsewhere\n");
    const r = refusal(projectGitDir(root));
    expect(r.detail).toContain("core.worktree in");
    expect(r.detail).toContain("--unset-all 'core.worktree'");
  });

  test("include.path into .git", () => {
    withConfig("[include]\n\tpath = extra.cfg\n");
    const r = refusal(projectGitDir(root));
    expect(r.detail).toContain("include.path = extra.cfg");
    expect(r.detail).toContain(`--fixed-value --unset 'include.path' 'extra.cfg'`);
  });

  test("core.fsmonitor and core.sshCommand running a program from .git", () => {
    withConfig("\tfsmonitor = .git/monitor\n");
    expect(refusal(projectGitDir(root)).detail).toContain("core.fsmonitor = .git/monitor");
    withConfig("\tsshCommand = .git/ssh -v\n");
    expect(refusal(projectGitDir(root)).detail).toContain("--unset-all 'core.sshCommand'");
  });

  test("a program setting in a working-tree include names the included file", () => {
    const included = join(root, "team.gitconfig");
    writeFileSync(included, "[user]\n\tname = Team\n[core]\n\tpager = less\n");
    withConfig(`[include]\n\tpath = ${included}\n`);
    const r = refusal(projectGitDir(root));
    expect(r.detail).toContain(`core.pager in ${included}`);
    expect(r.detail).toContain(`git config --file ${shellQuote(included)} --unset-all 'core.pager'`);
  });

  test("an unparsable config", () => {
    writeFileSync(config, "[core\n");
    const r = refusal(projectGitDir(root));
    expect(r.detail).toContain("could not be parsed");
    expect(r.detail).toContain(`git config --file ${shellQuote(config)} --list`);
  });
});

describe("the .git folder itself", () => {
  test("a commondir redirect", () => {
    writeFileSync(join(gitDir, "commondir"), "/elsewhere\n");
    const r = refusal(projectGitDir(root));
    expect(r.issue).toBe("commondir-present");
    expect(r.detail).toContain(`Fix: rm ${shellQuote(join(gitDir, "commondir"))}`);
  });

  test(".git is a file (a submodule or linked checkout)", () => {
    rmSync(gitDir, { recursive: true });
    writeFileSync(gitDir, "gitdir: /elsewhere\n");
    const r = refusal(projectGitDir(root));
    expect(r.issue).toBe("git-dir-not-a-directory");
    expect(r.detail).toContain("is a file or a symlink");
    expect(r.detail).toContain("rev-parse --path-format=absolute --git-common-dir");
  });

  test("no .git at all", () => {
    rmSync(gitDir, { recursive: true });
    const r = refusal(projectGitDir(root));
    expect(r.detail).toContain(`git -C ${shellQuote(root)} init`);
  });

  test("a folder that is neither a project nor a card worktree", () => {
    const loose = join(base, "loose");
    mkdirSync(loose);
    expect(refusal(workdirGitCheck(loose)).detail).toContain("neither a project root");
  });
});

describe("a card worktree's links", () => {
  let worktree = "";
  let admin = "";
  beforeEach(() => {
    worktree = join(base, "wt");
    admin = join(gitDir, "worktrees", "wt");
    mkdirSync(worktree);
    mkdirSync(admin, { recursive: true });
    writeFileSync(join(worktree, ".git"), `gitdir: ${admin}\n`);
    writeFileSync(join(admin, "commondir"), "../..\n");
  });

  test("git's own links pass", () => {
    expect(worktreeGitDir(root, worktree).ok).toBe(true);
  });

  test("a pointer that is not a gitdir line names the repair command", () => {
    writeFileSync(join(worktree, ".git"), "nonsense\n");
    const r = refusal(worktreeGitDir(root, worktree));
    expect(r.issue).toBe("worktree-pointer");
    expect(r.detail).toContain(`git -C ${shellQuote(root)} worktree repair ${shellQuote(worktree)}`);
  });

  test("a missing commondir names the file git writes", () => {
    rmSync(join(admin, "commondir"));
    const r = refusal(worktreeGitDir(root, worktree));
    expect(r.issue).toBe("worktree-commondir");
    expect(r.detail).toContain(`printf '%s\\n' ../.. > ${shellQuote(join(admin, "commondir"))}`);
  });

  test("a redirect in the worktree's own config", () => {
    writeFileSync(join(admin, "config.worktree"), "[core]\n\tworktree = /elsewhere\n");
    const r = refusal(worktreeGitDir(root, worktree));
    expect(r.issue).toBe("config-redirect");
    expect(r.detail).toContain(join(admin, "config.worktree"));
  });
});

test("a nested repository names its path and the absorb command", () => {
  mkdirSync(join(root, "vendor", "lib", ".git"), { recursive: true });
  const state = nestedRepoState(root, ["vendor/lib"]);
  const path = nestedRepoPath(root, gitDir, state);
  expect(path).toBe("vendor/lib");
  expect(nestedRepoDetail(root, "vendor/lib")).toContain(
    `git -C ${shellQuote(root)} submodule absorbgitdirs -- 'vendor/lib'`,
  );
});

test("requireProjectGitDir fails unsafe-repo carrying the detail", () => {
  mkdirSync(join(gitDir, "myhooks"));
  withConfig("\thooksPath = .git/myhooks\n");
  const exit = Effect.runSyncExit(requireProjectGitDir(root));
  expect(Exit.isFailure(exit)).toBe(true);
  const error = Exit.isFailure(exit) ? JSON.stringify(exit.cause) : "";
  expect(error).toContain("unsafe-repo");
  expect(error).toContain("core.hooksPath");
});

gitTest("the fix command for core.hooksPath, run as shown, makes the project trusted", () => {
  rmSync(gitDir, { recursive: true });
  execFileSync("git", ["init", "-q", root]);
  mkdirSync(join(gitDir, "myhooks"), { recursive: true });
  execFileSync("git", ["-C", root, "config", "core.hooksPath", ".git/myhooks"]);
  const r = refusal(projectGitDir(root));
  const command = r.detail.slice(r.detail.indexOf("Fix: ") + "Fix: ".length).split(" (or ")[0] ?? "";
  execFileSync("/bin/sh", ["-c", command]);
  expect(projectGitDir(root).ok).toBe(true);
});
