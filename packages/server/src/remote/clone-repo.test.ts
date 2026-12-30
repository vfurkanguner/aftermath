import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { cloneRepo, parseCloneSource, parseGithubRepo } from "./clone-repo.js";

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
const fakeGit = (dir: string, fail: boolean | "partial" = false): { readonly bin: string; readonly args: () => string[] } => {
  const bin = join(dir, "git");
  const log = join(dir, "args");
  const make = 'for last; do :; done; mkdir -p "$last/.git"';
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > "${log}"\n${fail === "partial" ? `${make}; exit 128` : fail ? "exit 128" : make}\n`);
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

describe("parseCloneSource", () => {
  it("keeps the way in that was given, for any other place", () => {
    const urlOf = (s: string) => parseCloneSource(s)?.url;
    expect(urlOf("acme/api")).toBe("https://github.com/acme/api.git");
    expect(urlOf("https://gitlab.com/acme/tools/api/-/tree/main")).toBe("https://gitlab.com/acme/tools/api.git");
    expect(urlOf("codeberg.org/acme/api")).toBe("https://codeberg.org/acme/api.git");
    expect(urlOf("git@bitbucket.org:acme/api.git")).toBe("git@bitbucket.org:acme/api.git");
    expect(urlOf("ssh://git@git.acme.io:2222/acme/api")).toBe("ssh://git@git.acme.io:2222/acme/api.git");
    expect(parseCloneSource("git@gitlab.com:acme/tools/api.git")?.name).toBe("api");
  });

  it("refuses options, paths, other transports and passwords in an address", () => {
    for (const bad of [
      "", "api", "-oProxyCommand=x@gitlab.com:a/b", "git@-oProxyCommand=x:a/b", "https://gitlab.com/acme", "https://gitlab.com/acme/..", "https://gitlab.com/acme/--upload-pack=x", "http://git.acme.io/a/b",
      "https://me:secret@gitlab.com/a/b", "file:///etc/x/y", "ext::sh -c x/y", "/etc/passwd/x", "git@github.com:acme/api/tree", "https://github.com/acme",
    ]) {
      expect(parseCloneSource(bad), bad).toBeNull();
    }
  });
});

describe("cloneRepo", () => {
  it("clones into the existing code folder after `--` and answers the repository", async () => {
    const home = scratch();
    mkdirSync(join(home, "Development"));
    const git = fakeGit(scratch());
    const repo = await cloneRepo("https://github.com/Acme/api", { home, git: git.bin, gh: null });
    expect(git.args()).toEqual(["clone", "--quiet", "--", "https://github.com/Acme/api.git", join(home, "Development", "api")]);
    expect(repo).toMatchObject({ name: "api", path: realpathSync(join(home, "Development", "api")), remote: "github.com/acme/api" });
  });

  it("tries the GitHub CLI's sign-in when git's own fails, without git's helpers (they would keep its token)", async () => {
    const home = scratch();
    const dir = scratch();
    const bin = join(dir, "git");
    writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${join(dir, "args")}"\n[ "$1" = -c ] || exit 128\nfor last; do :; done; mkdir -p "$last/.git"\n`);
    chmodSync(bin, 0o755);
    await cloneRepo("acme/.github", { home, git: bin, gh: "/opt/my tools/gh" });
    const [plain, withGh] = readFileSync(join(dir, "args"), "utf8").trim().split("\n");
    expect(plain).toMatch(/^clone /);
    expect(withGh).toMatch(/^-c credential\.https:\/\/github\.com\.helper= -c credential\.https:\/\/github\.com\.helper=!'\/opt\/my tools\/gh' auth git-credential clone /);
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
    await expect(cloneRepo("acme/private", { home, git: fakeGit(scratch(), true).bin, gh: null })).rejects.toMatchObject({ reason: "failed" });
  });

  it("two clones of the same name at once: one wins, the other is refused and never removes its folder", async () => {
    const home = scratch();
    const dir = scratch();
    const bin = join(dir, "git");
    // A slow git that, like the real one, refuses a destination that already holds a repository.
    writeFileSync(bin, '#!/bin/sh\nfor last; do :; done\nsleep 0.3\n[ -d "$last/.git" ] && exit 128\nmkdir -p "$last/.git"\n');
    chmodSync(bin, 0o755);
    const results = await Promise.allSettled([cloneRepo("acme/api", { home, git: bin }), cloneRepo("other/api", { home, git: bin })]);
    // Which call claims ~/Developer/api first is up to the filesystem: only the outcome is fixed.
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { reason: "exists" } });
    expect(existsSync(join(home, "Developer", "api", ".git"))).toBe(true);
  });

  it("removes the half-cloned folder a failed clone leaves, so a retry clones again", async () => {
    const home = scratch();
    const partial = fakeGit(scratch(), "partial");
    await expect(cloneRepo("acme/big", { home, git: partial.bin, gh: null })).rejects.toMatchObject({ reason: "failed" });
    expect(existsSync(join(home, "Developer", "big"))).toBe(false);
    await expect(cloneRepo("acme/big", { home, git: partial.bin, gh: null })).rejects.toMatchObject({ reason: "failed" });
  });
});
