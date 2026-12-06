import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxPolicy } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { sandboxedChildEnv, seatbeltProfile, withPathFirst } from "./test-run.js";

/**
 * C0 §2 "Reads": a sandboxed suite's seatbelt profile denies reads of the policy's `denyRead`,
 * re-allows its `allowRead` after that (the later SBPL rule wins), and keeps the write rules.
 */

const policy: SandboxPolicy = {
  allowWrite: ["/work/repo"],
  denyWrite: ["/home/u/.claude"],
  denyRead: ["/home/u/.ssh", "/data"],
  allowRead: ["/data/attachments"],
};

const lines = (profile: string): string[] => profile.split("\n");
const indexOf = (profile: string, prefix: string): number => lines(profile).findIndex((l) => l.startsWith(prefix));

test("denyRead becomes a file-read deny, allowRead a later file-read allow", () => {
  const profile = seatbeltProfile(policy);
  expect(lines(profile)).toContain('(deny file-read* (subpath "/home/u/.ssh") (subpath "/data"))');
  expect(lines(profile)).toContain('(allow file-read* (subpath "/data/attachments"))');
  const deny = indexOf(profile, "(deny file-read*");
  const allow = indexOf(profile, "(allow file-read*");
  expect(indexOf(profile, "(allow default)")).toBeLessThan(deny);
  expect(deny).toBeLessThan(allow);
});

test("the write rules are unchanged beside the read rules", () => {
  const profile = seatbeltProfile(policy);
  expect(lines(profile)).toContain("(deny file-write*)");
  expect(profile).toContain('(allow file-write* (subpath "/work/repo")');
  expect(lines(profile)).toContain('(deny file-write* (subpath "/home/u/.claude"))');
});

test("no read rules when denyRead is empty; no read allow when allowRead is empty", () => {
  const none = seatbeltProfile({ ...policy, denyRead: [], allowRead: ["/data/attachments"] });
  expect(none).not.toContain("file-read*");
  const denyOnly = seatbeltProfile({ ...policy, allowRead: [] });
  expect(denyOnly).toContain("(deny file-read*");
  expect(denyOnly).not.toContain("(allow file-read*");
});

test("a path with a quote or backslash is escaped in the read rules", () => {
  const profile = seatbeltProfile({ ...policy, denyRead: ['/home/u/we"ird\\dir'], allowRead: [] });
  expect(lines(profile)).toContain('(deny file-read* (subpath "/home/u/we\\"ird\\\\dir"))');
});

test("withPathFirst puts the dir first once, and leaves PATH alone without one", () => {
  expect(withPathFirst("/usr/bin:/a:/bin", "/a")).toBe("/a:/usr/bin:/bin");
  expect(withPathFirst(undefined, "/a")).toBe("/a");
  expect(withPathFirst("/usr/bin", null)).toBe("/usr/bin");
});

// ---------------------------------------------------------------------------------------------
// The real `sandbox-exec` (skips inside an already sandboxed shell: seatbelt cannot nest).
// ---------------------------------------------------------------------------------------------

const canSandbox = spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"]).status === 0;

describe.skipIf(!canSandbox)("the profile under the real sandbox-exec", () => {
  const dir = mkdtempSync(join(tmpdir(), "seatbelt-git-"));
  const profile = seatbeltProfile({ allowWrite: [realpathSync(dir)], denyWrite: [], denyRead: [], allowRead: [] });
  const run = (cmd: string) => spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/sh", "-c", cmd], { cwd: dir, encoding: "utf8" });

  test("git runs (the shim's developer-dir git and its git-core subcommands), so suites can build temp repos", () => {
    const r = run("git init -q repo && cd repo && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m x && git rev-parse HEAD");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
  });

  test("git's Keychain credential helper may not run (it would hand out the owner's tokens)", () => {
    const r = run("git credential-osxkeychain >/dev/null 2>&1; echo $?");
    expect(r.stdout.trim()).not.toBe("0");
    const direct = run("$(git --exec-path)/git-credential-osxkeychain >/dev/null 2>&1; echo $?");
    expect(direct.stdout.trim()).not.toBe("0");
    expect(direct.stdout.trim()).not.toBe("1");
  });

  test("with a fresh HOME (a test's scratch home) git still commits: the suite env skips the /usr/bin/git shim", () => {
    const path = sandboxedChildEnv(dir).PATH ?? "";
    const home = mkdtempSync(join(dir, "home-"));
    const r = spawnSync(
      "/usr/bin/sandbox-exec",
      ["-p", profile, "/bin/sh", "-c", "git init -q fresh && cd fresh && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m x && git log -1 --format=%an"],
      { cwd: dir, encoding: "utf8", env: { PATH: path, HOME: home, XDG_CONFIG_HOME: home, TMPDIR: dir } },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe("t");
  });

  test("the compilers and xcrun stay banned", () => {
    for (const tool of ["/usr/bin/xcrun --version", "/usr/bin/clang --version", "/usr/bin/swift --version"]) {
      expect(run(`${tool} >/dev/null 2>&1`).status, tool).not.toBe(0);
    }
  });
});
