import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { cloneRepo, parseGithubRepo } from "./clone-repo.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "clone-repo-"));
  dirs.push(d);
  return d;
};

/** A stand-in for git: records its arguments, makes the destination (its last argument) or fails. */
const fakeGit = (dir: string, fail = false): { readonly bin: string; readonly args: () => string[] } => {
  const bin = join(dir, "git");
  const log = join(dir, "args");
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > "${log}"\n${fail ? "exit 128" : 'for last; do :; done; mkdir -p "$last/.git"'}\n`);
  chmodSync(bin, 0o755);
  return { bin, args: () => readFileSync(log, "utf8").trim().split("\n") };
};

describe("parseGithubRepo", () => {
  it("reads owner/repo from a name, an https URL and an ssh URL", () => {
    expect(parseGithubRepo("acme/api")).toEqual({ owner: "acme", name: "api" });
    expect(parseGithubRepo(" https://github.com/Acme/api.git ")).toEqual({ owner: "Acme", name: "api" });
    expect(parseGithubRepo("github.com/acme/web/")).toEqual({ owner: "acme", name: "web" });
    expect(parseGithubRepo("git@github.com:acme/my.repo.git")).toEqual({ owner: "acme", name: "my.repo" });
  });

  it("refuses other hosts, paths, options and traversal", () => {
    for (const bad of ["", "api", "https://gitlab.com/acme/api", "acme/api/tree/main", "--upload-pack=x/y", "acme/..", "-acme/api", "acme/-x", "../etc/passwd", "file:///etc/x"]) {
      expect(parseGithubRepo(bad), bad).toBeNull();
    }
  });
});

describe("cloneRepo", () => {
  it("clones into the existing code folder after `--` and answers the repository", async () => {
    const home = scratch();
    mkdirSync(join(home, "Development"));
    const git = fakeGit(scratch());
    const repo = await cloneRepo("https://github.com/Acme/api", { home, git: git.bin });
    expect(git.args()).toEqual(["clone", "--quiet", "--", "https://github.com/Acme/api.git", join(home, "Development", "api")]);
    expect(repo).toMatchObject({ name: "api", path: realpathSync(join(home, "Development", "api")), remote: "github.com/acme/api" });
  });

  it("makes ~/Developer when there is no code folder, and refuses a folder that is there", async () => {
    const home = scratch();
    const git = fakeGit(scratch());
    await cloneRepo("acme/web", { home, git: git.bin });
    expect(git.args().at(-1)).toBe(join(home, "Developer", "web"));
    await expect(cloneRepo("acme/web", { home, git: git.bin })).rejects.toMatchObject({ reason: "exists" });
  });

  it("fails as invalid without running git, and as failed when git fails", async () => {
    const home = scratch();
    await expect(cloneRepo("not a repo", { home, git: "/nonexistent" })).rejects.toMatchObject({ reason: "invalid" });
    await expect(cloneRepo("acme/private", { home, git: fakeGit(scratch(), true).bin })).rejects.toMatchObject({ reason: "failed" });
  });
});
