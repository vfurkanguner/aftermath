import type { SavedApproval } from "../db/card-runs.js";
import { isGeneratedPath } from "../git/generated-paths.js";
import type { ChangedFile } from "../git/worktree.js";

/*
 * C0 §4: the test turn may change tests only. Pure: no I/O.
 */

/** `e2e.config.*` and `e2e.env` drive the suite, so they are product, never test files. */
const SUITE_CONFIG = /^e2e\.config\.[^/]+$|^e2e\.env$/i;
/**
 * `*.test.*` / `*.spec.*` / `*.e2e.*` (a base name with something before and after the marker).
 * `*.e2e.*` is the e2e runner's own spec naming (`tests/**\/*.e2e.ts`), what a test turn writes.
 */
const TEST_FILE = /^[^/]+\.(test|spec|e2e)\.[^/]+$/i;

/**
 * Whether a worktree-relative path (git's spelling, `/`-separated) is a test file: `*.test.*`,
 * `*.spec.*`, `*.e2e.*`, anything under the repo-root `e2e/` folder, or under a `__tests__/`
 * folder at any depth. An `e2e/` folder deeper in the tree is not a test folder by itself (it may
 * be product code, `packages/x/src/e2e/runtime.ts`). `e2e.config.*` and `e2e.env` are never test
 * files, wherever they sit.
 */
export const isTestPath = (path: string): boolean => {
  const parts = path.split("/").filter((p) => p !== "" && p !== ".");
  const base = parts.at(-1);
  if (base === undefined || SUITE_CONFIG.test(base)) return false;
  if (TEST_FILE.test(base)) return true;
  const dirs = parts.slice(0, -1);
  return dirs[0] === "e2e" || dirs.includes("__tests__");
};

/**
 * Whether a worktree-relative path lies under the repo-root `e2e/artifacts/` folder: the e2e
 * suite's tracked output (screenshots, evidence JSON), rewritten by every run. Never a product
 * change, not even when a run deletes one or writes it back to its base content (which drops it
 * from the change list, like a deleted test). The C0 diff gates still scan these paths: a secret
 * or a rule file in an artifact still stops the card. The folder list is `GENERATED_DIRS`
 * (`git/generated-paths.ts`), which the fingerprint, the Done commit and the merge queue share.
 */
export const isE2eArtifactPath = (path: string): boolean => isGeneratedPath(path);

/**
 * The paths the turn since `approval` changed that are product changes, sorted: any non-test path
 * whose content (or presence) differs from what was approved, and a test file deleted since the
 * approval. E2e artifacts (`isE2eArtifactPath`) never count. Both lists are changes since the
 * card's base, so a path in only one of them changed too (newly changed, or put back to its base).
 * A test path the approval had and `now` lacks counts as deleted (fail closed: it may be a test
 * the card added, now gone). `{ files: [] }` is the card's base: every product change since it.
 */
export const productChangesSince = (
  approval: Pick<SavedApproval, "files">,
  now: ReadonlyArray<ChangedFile>,
): ReadonlyArray<string> => {
  const approved = new Map(approval.files.map((f) => [f.path, f.sha256]));
  const current = new Map(now.map((f) => [f.path, f.sha256]));
  const out = new Set<string>();
  for (const path of new Set([...approved.keys(), ...current.keys()])) {
    // `undefined`: not in that list (unchanged from the base then); `null`: deleted.
    const before = approved.get(path);
    const after = current.get(path);
    // Generated e2e output (`e2e/artifacts/**`): the runner rewrites and removes it on every run,
    // so it is neither product code nor a deleted test.
    if (before === after || isE2eArtifactPath(path)) continue;
    if (!isTestPath(path)) {
      out.add(path);
      continue;
    }
    // A test file: only its deletion counts. Deleted now (`null`) while it existed at approval
    // (approved content, or unchanged from the base it is deleted from); or gone from the change
    // list while the approval had it.
    const deletedNow = after === null && before !== null;
    const vanished = after === undefined && before !== undefined && before !== null;
    if (deletedNow || vanished) out.add(path);
  }
  return [...out].sort();
};
