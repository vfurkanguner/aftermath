import { randomBytes } from "node:crypto";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Effect } from "effect";

/*
 * Harness 2026-12-23: a tree the harness made (a nightly or main-check worktree, a merge worktree,
 * a runner's checkout) removed so its path is free again.
 *
 * A plain `rm(path, { recursive, force })` on macOS fails now and then with ENOTEMPTY / EBUSY while
 * something still writes in the tree as it goes (a git child, a dev server's watcher, Spotlight on
 * a big node_modules). Under `Effect.promise` that rejection is a defect: no `Effect.catch` sees it,
 * and the whole run ends as "failed internally". The nightly whole suite on main did exactly that
 * every night from 2026-12-15 to 2026-12-23 (its worktree from the run before could not be
 * removed, so the next run failed the same way), and nothing on the board said so.
 *
 * So: rm with Node's own retries; when the tree still will not go, it is renamed aside into
 * `<parent>/.trash/` (a rename in the same folder never copies) so the path is free at once, and
 * the trash is removed in the background. Only a tree that can be neither removed nor moved fails.
 */

/** The folder beside a removed tree that holds what could not be removed at once. */
export const TRASH_DIR = ".trash";

const RM_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 200 } as const;

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

/**
 * Removes `path` (a no-op when it is not there). On a removal that keeps failing the tree is moved
 * to `<parent>/.trash/<name>-<stamp>` and removed from there in the background; rejects only when
 * it can be neither removed nor moved.
 */
export const removeTree = async (path: string, remove: typeof rm = rm): Promise<void> => {
  let first: unknown;
  try {
    await remove(path, RM_OPTIONS);
    return;
  } catch (e) {
    first = e;
  }
  if (!(await exists(path))) return;
  const trash = join(dirname(path), TRASH_DIR, `${basename(path)}-${Date.now()}-${randomBytes(3).toString("hex")}`);
  try {
    await mkdir(dirname(trash), { recursive: true });
    await rename(path, trash);
  } catch {
    throw first;
  }
  void rm(trash, RM_OPTIONS).catch(() => undefined);
};

/** `removeTree` as an Effect whose failure is a message (never a defect). */
export const removeTreeEffect = (path: string): Effect.Effect<void, string> =>
  Effect.tryPromise({
    try: () => removeTree(path),
    catch: (e) => `could not remove ${path}: ${e instanceof Error ? e.message : String(e)}`,
  });

/** `removeTree`, best effort: never fails. */
export const removeTreeQuietly = (path: string): Effect.Effect<void> => Effect.ignore(removeTreeEffect(path));
