/*
 * Git panel §4: a path the owner's panel sends is a repo-relative file path git listed, never an
 * option, an absolute path or a way out of the tree. Checked before any git runs; pathspecs are
 * also literal (`GIT_LITERAL_PATHSPECS=1`), so `*` or `:(top)` mean themselves.
 */

const MAX_PATH_BYTES = 4096;

export const isSafeRepoPath = (p: string): boolean => {
  if (p === "" || p.startsWith("/") || p.startsWith("-") || p.includes("\0") || p.includes("\\")) return false;
  if (Buffer.byteLength(p, "utf8") > MAX_PATH_BYTES) return false;
  const parts = p.split("/");
  // A trailing `/` is git's untracked-directory entry (`dir/`): allowed as the last part only.
  return parts.every((part, i) => (part === "" ? i === parts.length - 1 && i > 0 : part !== "." && part !== ".."));
};

/** `.aftermath/` (the app's card worktrees) is never touched from the panel. */
export const isAppPath = (p: string): boolean => p === ".aftermath" || p.startsWith(".aftermath/");

/** A branch name the panel may create or switch to (git's own `check-ref-format --branch` runs too). */
export const isPlainBranchName = (b: string): boolean =>
  b.length > 0 &&
  b.length <= 200 &&
  !b.startsWith("-") &&
  !b.startsWith("/") &&
  !b.endsWith("/") &&
  !b.endsWith(".lock") &&
  !b.includes("..") &&
  !b.includes("@{") &&
  !/[\s~^:?*[\\\x00-\x1f\x7f]/.test(b);
