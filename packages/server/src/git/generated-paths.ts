/*
 * Generated output: folders the e2e runner rewrites on every run (`e2e/run.mjs` resets
 * `e2e/artifacts` and writes each phase's screenshots, reports and perf numbers there). They are
 * tracked in git, yet neither tests nor product code: a run of a few specs rewrites or removes
 * other phases' files, which says nothing about the card's change. So the review fingerprint, the
 * product-change check (C0 §4), the secret scan and the merge queue's dirty check leave them out.
 * Playwright's own output (`test-results/`, `playwright-report/`) and the artifacts restore's
 * staging trees (`e2e/.board-e2e*`) are git-ignored, so git never shows them anyway.
 *
 * Pure: no I/O.
 */

/** Repo-root-relative folders of generated e2e output (`/`-separated, no trailing slash). */
export const GENERATED_DIRS = ["e2e/artifacts"] as const;

/**
 * Whether a worktree-relative path (git's spelling, `/`-separated) lies inside a generated output
 * folder (`GENERATED_DIRS`), at the repo root only: `packages/x/e2e/artifacts/…` is not one.
 */
export const isGeneratedPath = (path: string): boolean => {
  const parts = path.split("/").filter((p) => p !== "" && p !== ".");
  return GENERATED_DIRS.some((dir) => {
    const prefix = dir.split("/");
    return parts.length > prefix.length && prefix.every((p, i) => parts[i] === p);
  });
};

/**
 * Whether uncommitted `paths` (`uncommittedPaths`) are generated output only, and at least one:
 * a tree whose only changes a test run left can be removed with them (the merge queue's cleanup
 * after a merge, which took the committed head).
 */
export const onlyGenerated = (paths: ReadonlyArray<string>): boolean =>
  paths.length > 0 && paths.every(isGeneratedPath);

/**
 * Pathspecs (after `--`) for the whole worktree except the generated folders: `:/` (the top) and
 * a `:(top,exclude)` per folder. Works from any cwd inside the worktree.
 */
export const WITHOUT_GENERATED_PATHSPECS: ReadonlyArray<string> = [
  ":/",
  ...GENERATED_DIRS.map((dir) => `:(top,exclude)${dir}`),
];

/** Pathspecs (after `--`) for the generated folders only: a `:(top)` per folder. */
export const GENERATED_ONLY_PATHSPECS: ReadonlyArray<string> = GENERATED_DIRS.map((dir) => `:(top)${dir}`);
