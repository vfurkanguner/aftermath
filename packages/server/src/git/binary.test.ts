import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { developerDirGit, resolvedGone } from "./binary.js";

/*
 * The `/usr/bin/git` shim resolves to the developer dir's git itself (three execs became one), and
 * a resolved git that disappears is resolved again.
 */

let base = "";
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "aftermath-git-binary-"));
});
afterAll(() => {
  if (base !== "") rmSync(base, { recursive: true, force: true });
});

const devDir = (name: string, git: "exec" | "plain" | "none") => {
  const dir = join(base, name);
  mkdirSync(join(dir, "usr", "bin"), { recursive: true });
  if (git !== "none") {
    const path = join(dir, "usr", "bin", "git");
    writeFileSync(path, "#!/bin/sh\n");
    chmodSync(path, git === "exec" ? 0o755 : 0o644);
  }
  return dir;
};

describe("developerDirGit", () => {
  it("is the developer dir's own git: Xcode's or the CLT's", () => {
    const xcode = devDir("Xcode.app/Contents/Developer", "exec");
    const clt = devDir("Library/Developer/CommandLineTools", "exec");
    expect(developerDirGit(xcode)).toBe(join(xcode, "usr", "bin", "git"));
    expect(developerDirGit(clt)).toBe(join(clt, "usr", "bin", "git"));
  });

  it("is null without a usable git there (the shim would open the installer)", () => {
    expect(developerDirGit(devDir("empty", "none"))).toBeNull();
    expect(developerDirGit(devDir("not-executable", "plain"))).toBeNull();
    expect(developerDirGit(join(base, "missing"))).toBeNull();
    expect(developerDirGit("")).toBeNull();
    expect(developerDirGit(undefined)).toBeNull();
  });
});

describe("resolvedGone", () => {
  it("re-resolves only a git that is no longer there", () => {
    const git = join(devDir("present", "exec"), "usr", "bin", "git");
    expect(resolvedGone(undefined)).toBe(false);
    expect(resolvedGone(git)).toBe(false);
    rmSync(git);
    expect(resolvedGone(git)).toBe(true);
    // No git at all keeps its 30 s backoff instead of resolving on every call.
    expect(resolvedGone("/nonexistent/aftermath-no-git/git")).toBe(false);
  });
});
