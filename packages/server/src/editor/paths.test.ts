import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { decodeText, etagOf, isHiddenPath, isWellFormed, resolveEntry, resolveIn } from "./paths.js";

/*
 * The Editor's path safety: every path stays inside its checkout's real root (symlinks followed),
 * never reaches `.git`, and (for the project root) never `.aftermath`.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const tree = () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "editor-paths-")));
  dirs.push(base);
  const root = join(base, "proj");
  const outside = join(base, "outside");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, ".aftermath", "worktrees", "w"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, "src", "a.ts"), "a");
  writeFileSync(join(outside, "secret.txt"), "s");
  symlinkSync(outside, join(root, "out-link"));
  symlinkSync(join(outside, "secret.txt"), join(root, "secret-link"));
  symlinkSync(join(root, "src", "a.ts"), join(root, "inner-link"));
  symlinkSync(join(root, ".git"), join(root, "git-link"));
  symlinkSync(join(root, ".aftermath"), join(root, "wt-link"));
  return { root, outside };
};

describe("isWellFormed", () => {
  test.each([
    ["src/a.ts", true],
    ["", true],
    ["a", true],
    [".github/workflows/ci.yml", true],
    ["/etc/passwd", false],
    ["../x", false],
    ["src/../../x", false],
    ["src/./a.ts", false],
    ["src//a.ts", false],
    ["src/", false],
    ["a\\b", false],
    ["a\0b", false],
    [".git/config", false],
    ["sub/.GIT/config", false],
    ["x".repeat(5000), false],
  ])("%j → %s", (p, ok) => {
    expect(isWellFormed(p)).toBe(ok);
  });
});

describe("resolveIn", () => {
  test("a plain file inside resolves to its real path", () => {
    const { root } = tree();
    expect(resolveIn({ root, excludeAftermath: true }, "src/a.ts")).toEqual({ ok: true, abs: join(root, "src", "a.ts"), rel: "src/a.ts" });
  });

  test("a missing file inside resolves (a new file)", () => {
    const { root } = tree();
    const r = resolveIn({ root, excludeAftermath: true }, "src/new/b.ts");
    expect(r.ok && r.abs).toBe(join(root, "src", "new", "b.ts"));
  });

  test("the root itself only when asked for", () => {
    const { root } = tree();
    expect(resolveIn({ root, excludeAftermath: true }, "").ok).toBe(false);
    expect(resolveIn({ root, excludeAftermath: true }, "", { allowRoot: true }).ok).toBe(true);
  });

  test("symlink escapes are refused: a folder link and a file link out of the checkout", () => {
    const { root } = tree();
    const co = { root, excludeAftermath: true };
    expect(resolveIn(co, "out-link/secret.txt").ok).toBe(false);
    expect(resolveIn(co, "out-link/new.txt").ok).toBe(false);
    expect(resolveIn(co, "secret-link").ok).toBe(false);
  });

  test("a symlink that stays inside is followed", () => {
    const { root } = tree();
    const r = resolveIn({ root, excludeAftermath: true }, "inner-link");
    expect(r.ok && r.abs).toBe(join(root, "src", "a.ts"));
  });

  test(".git is refused, also through a symlink", () => {
    const { root } = tree();
    const co = { root, excludeAftermath: false };
    expect(resolveIn(co, ".git/config").ok).toBe(false);
    expect(resolveIn(co, "git-link/config").ok).toBe(false);
  });

  test(".aftermath is refused from the project root (also through a symlink), allowed in a worktree checkout", () => {
    const { root } = tree();
    expect(resolveIn({ root, excludeAftermath: true }, ".aftermath/worktrees/w/x.ts").ok).toBe(false);
    expect(resolveIn({ root, excludeAftermath: true }, ".AFTERMATH/worktrees/w/x.ts").ok).toBe(process.platform !== "darwin");
    expect(resolveIn({ root, excludeAftermath: true }, "wt-link/worktrees/w/x.ts").ok).toBe(false);
    expect(resolveIn({ root, excludeAftermath: false }, ".aftermath/worktrees/w/x.ts").ok).toBe(true);
  });
});

describe("resolveEntry", () => {
  test("names the link itself, not its target, and still refuses an escaping parent", () => {
    const { root } = tree();
    const co = { root, excludeAftermath: true };
    const r = resolveEntry(co, "secret-link");
    expect(r.ok && r.abs).toBe(join(root, "secret-link"));
    expect(resolveEntry(co, "out-link/secret.txt").ok).toBe(false);
    expect(resolveEntry(co, ".aftermath").ok).toBe(false);
    expect(resolveEntry(co, "").ok).toBe(false);
  });
});

test("hidden paths: .git, node_modules and .aftermath at any depth", () => {
  expect(isHiddenPath("node_modules/x/index.js")).toBe(true);
  expect(isHiddenPath("packages/a/node_modules/x")).toBe(true);
  expect(isHiddenPath(".aftermath/worktrees/a")).toBe(true);
  expect(isHiddenPath("src/node_modules_like.ts")).toBe(false);
});

describe("a background job's log", () => {
  test("opens for reading; nothing else in .aftermath does, nor a write to it", () => {
    const { root } = tree();
    mkdirSync(join(root, ".aftermath", "jobs", "deep"), { recursive: true });
    for (const f of ["jobs/a.log", "jobs/a.txt", "jobs/deep/b.log", "secret.log"]) writeFileSync(join(root, ".aftermath", f), "x");
    symlinkSync(join(root, ".aftermath", "secret.log"), join(root, ".aftermath", "jobs", "link.log"));
    const co = { root, excludeAftermath: true };
    const ok = (path: string, jobLogs = true) => resolveIn(co, path, { jobLogs }).ok;
    expect(ok(".aftermath/jobs/a.log")).toBe(true);
    expect(ok(".aftermath/jobs/a.log", false)).toBe(false);
    expect([".aftermath/jobs", ".aftermath/jobs/a.txt", ".aftermath/jobs/deep/b.log", ".aftermath/jobs/link.log", ".aftermath/secret.log"].map((p) => ok(p))).toEqual([false, false, false, false, false]);
    expect(resolveEntry(co, ".aftermath/jobs/a.log").ok).toBe(false);
  });
});

describe("etags", () => {
  test("the same bytes give the same etag; one byte changes it", () => {
    const a = etagOf(Buffer.from("hello\n"));
    expect(etagOf(Buffer.from("hello\n"))).toBe(a);
    expect(etagOf(Buffer.from("hello!\n"))).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("decodeText", () => {
  test("UTF-8 text (a BOM kept), not binary or invalid UTF-8", () => {
    expect(decodeText(Buffer.from("héllo"))).toBe("héllo");
    expect(decodeText(Buffer.from([0xef, 0xbb, 0xbf, 0x61]))).toBe("﻿a");
    expect(decodeText(Buffer.from([0x61, 0x00, 0x62]))).toBeNull();
    expect(decodeText(Buffer.from([0xff, 0xfe, 0x61]))).toBeNull();
  });
});
