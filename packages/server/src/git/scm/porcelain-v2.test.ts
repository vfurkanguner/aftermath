import { expect, test } from "vite-plus/test";
import { isPlainBranchName, isSafeRepoPath } from "./paths.js";
import { parsePorcelainV2 } from "./porcelain-v2.js";

/** Git panel §3: the status parser and the path checks (pure). */

const Z = "\0";
const SHA = "a".repeat(40);

test("branch header: oid, head, upstream, ahead/behind", () => {
  const out = [`# branch.oid ${SHA}`, "# branch.head main", "# branch.upstream origin/main", "# branch.ab +2 -3", ""].join(Z);
  expect(parsePorcelainV2(out).header).toEqual({
    oid: SHA,
    branch: "main",
    upstream: "origin/main",
    ahead: 2,
    behind: 3,
    upstreamGone: false,
  });
});

test("unborn and detached; an upstream with no ab line is gone", () => {
  expect(parsePorcelainV2(["# branch.oid (initial)", "# branch.head main", ""].join(Z)).header).toMatchObject({
    oid: null,
    branch: "main",
  });
  expect(parsePorcelainV2([`# branch.oid ${SHA}`, "# branch.head (detached)", ""].join(Z)).header.branch).toBeNull();
  expect(parsePorcelainV2([`# branch.oid ${SHA}`, "# branch.head x", "# branch.upstream origin/x", ""].join(Z)).header.upstreamGone).toBe(
    true,
  );
});

test("ordinary, renamed (orig path in the next field), unmerged, untracked; spaces kept", () => {
  const out = [
    `1 .M N... 100644 100644 100644 ${SHA} ${SHA} src/a file.ts`,
    `2 R. N... 100644 100644 100644 ${SHA} ${SHA} R100 new name.ts`,
    "old name.ts",
    `u UU N... 100644 100644 100644 100644 ${SHA} ${SHA} ${SHA} conflict.ts`,
    "? notes/ünïcode.md",
    `1 A. S... 000000 160000 160000 ${"0".repeat(40)} ${SHA} sub`,
    "",
  ].join(Z);
  const { entries } = parsePorcelainV2(out);
  expect(entries).toEqual([
    { path: "src/a file.ts", x: ".", y: "M", kind: "ordinary", submodule: false },
    { path: "new name.ts", origPath: "old name.ts", x: "R", y: ".", kind: "renamed", submodule: false },
    { path: "conflict.ts", x: "U", y: "U", kind: "unmerged", submodule: false },
    { path: "notes/ünïcode.md", x: "?", y: "?", kind: "untracked", submodule: false },
    { path: "sub", x: "A", y: ".", kind: "ordinary", submodule: true },
  ]);
});

test("the app's .aftermath/ is never an entry; the cap truncates", () => {
  const out = ["? .aftermath/worktrees/x/a", "? a", "? b", "? c", ""].join(Z);
  const parsed = parsePorcelainV2(out, 2);
  expect(parsed.entries.map((e) => e.path)).toEqual(["a", "b"]);
  expect(parsed.truncated).toBe(true);
});

test("repo paths: relative, no traversal, no option", () => {
  for (const ok of ["a", "src/a.ts", "dir/", "a b/c", ".github/x.yml"]) expect(isSafeRepoPath(ok)).toBe(true);
  for (const bad of ["", "/etc/passwd", "../x", "a/../b", "./a", "-rf", "a\0b", "a//b", "a\\b", "/"]) expect(isSafeRepoPath(bad)).toBe(false);
});

test("branch names", () => {
  for (const ok of ["main", "feature/x", "fix-1.2"]) expect(isPlainBranchName(ok)).toBe(true);
  for (const bad of ["", "-x", "a..b", "a b", "x.lock", "a~1", "a^", "a:b", "@{u}x", "/a", "a/"]) expect(isPlainBranchName(bad)).toBe(false);
});
