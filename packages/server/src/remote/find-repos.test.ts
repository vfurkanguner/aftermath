import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeGitRemote } from "@aftermath/contracts";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { findRepos, originUrl } from "./find-repos.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "find-repos-"));
  dirs.push(d);
  return d;
};

/** A repository at `path` with `origin` at `url` (none when undefined), its `.git` dated `at`. */
const repo = (path: string, url?: string, at?: number) => {
  mkdirSync(join(path, ".git"), { recursive: true });
  writeFileSync(join(path, ".git", "config"), url === undefined ? "[core]\n\tbare = false\n" : `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
  if (at !== undefined) utimesSync(join(path, ".git"), at / 1000, at / 1000);
};

describe("findRepos", () => {
  it("finds repositories in the code folders and the home, newest first, never inside one", async () => {
    const home = scratch();
    repo(join(home, "Developer", "api"), "git@github.com:Acme/api.git", 2_000_000_000_000);
    repo(join(home, "Developer", "clients", "web"), "https://github.com/acme/web", 1_900_000_000_000);
    repo(join(home, "notes"), undefined, 1_800_000_000_000);
    // Inside a repository, hidden, node_modules, too deep in the home: all left out.
    repo(join(home, "Developer", "api", "vendor", "lib"));
    repo(join(home, ".hidden", "x"));
    repo(join(home, "Developer", "node_modules", "pkg"));
    repo(join(home, "stuff", "deep"));
    // A `.git` file (a worktree) is not a project of its own.
    mkdirSync(join(home, "Developer", "wt"), { recursive: true });
    writeFileSync(join(home, "Developer", "wt", ".git"), "gitdir: /elsewhere\n");

    const found = await findRepos({ home });
    expect(found.map((r) => r.name)).toEqual(["api", "web", "notes"]);
    expect(found.map((r) => r.remote)).toEqual(["github.com/acme/api", "github.com/acme/web", null]);
  });

  it("looks in the folders it is given (the added projects' parents)", async () => {
    const home = scratch();
    const elsewhere = scratch();
    repo(join(elsewhere, "one"), "https://gitlab.com/team/one.git");
    expect((await findRepos({ home, near: [elsewhere, "relative/path"] })).map((r) => r.name)).toEqual(["one"]);
  });

  it("walks a near folder deeper when a code folder reached it at the bottom first (ghq layout)", async () => {
    const home = scratch();
    // ~/code/github.com/acme is depth 0 from ~/code; the added project's parent asks for depth 1.
    repo(join(home, "code", "github.com", "acme", "api"));
    repo(join(home, "code", "github.com", "acme", "web"));
    const found = await findRepos({ home, near: [join(home, "code", "github.com", "acme")] });
    expect(found.map((r) => r.name).sort()).toEqual(["api", "web"]);
  });

  it("never looks in Desktop or Documents (macOS asks for access) unless a project is already there", async () => {
    const home = scratch();
    repo(join(home, "Desktop", "toy"));
    repo(join(home, "Documents", "GitHub", "doc"));
    repo(join(home, "Developer", "api"));
    expect((await findRepos({ home })).map((r) => r.name)).toEqual(["api"]);
    const near = [join(home, "Documents", "GitHub")];
    expect((await findRepos({ home, near })).map((r) => r.name).sort()).toEqual(["api", "doc"]);
  });

  it("stops at `max`", async () => {
    const home = scratch();
    for (let i = 0; i < 5; i++) repo(join(home, "code", `r${i}`));
    expect(await findRepos({ home, max: 3 })).toHaveLength(3);
  });
});

describe("originUrl", () => {
  it("takes origin, else the first remote", () => {
    expect(originUrl('[remote "upstream"]\n\turl = a\n[remote "origin"]\n\turl = b\n')).toBe("b");
    expect(originUrl('[remote "upstream"]\n\turl = a\n')).toBe("a");
    expect(originUrl("[core]\n")).toBeNull();
  });
});

describe("normalizeGitRemote", () => {
  it.each([
    ["git@github.com:Acme/api.git", "github.com/acme/api"],
    ["https://github.com/acme/api", "github.com/acme/api"],
    ["https://user@github.com/acme/api.git/", "github.com/acme/api"],
    ["ssh://git@github.com:22/acme/api.git", "github.com/acme/api"],
    ["https://gitlab.com/group/sub/repo.git", "gitlab.com/group/sub/repo"],
  ])("%s", (url, want) => expect(normalizeGitRemote(url)).toBe(want));

  it.each(["", "not a url", "/local/path", "https://github.com/"])("%s is not a remote", (url) => expect(normalizeGitRemote(url)).toBeNull());
});
