import { rm } from "node:fs/promises";
import { createRequire } from "node:module";

/*
 * 2026-12-12: `rm -rf` that works in the Electron utilityProcess the server runs in.
 *
 * Electron's `fs` reads every `.asar` file as a folder, so its recursive `rm` cannot remove a
 * folder that holds one: it walks into the archive instead of unlinking the file and ends with
 * ENOTEMPTY. Electron's own package ships one (`electron/dist/Electron.app/Contents/Resources/
 * default_app.asar`), so clearing a card worktree's own `node_modules/.pnpm` (left by a sandboxed
 * install) threw, and the worktree's dependency sync failed every time ("The harness could not
 * sync the worktree's node_modules with main's"). `original-fs` is Node's unpatched `fs` inside
 * Electron; plain Node has no such module and its `rm` is already right.
 *
 * Kept free of other imports: its regression test loads it in Electron itself.
 */

const nodeRm = (): typeof rm => {
  if (process.versions.electron === undefined) return rm;
  try {
    const original = createRequire(import.meta.url)("original-fs") as typeof import("node:fs");
    return original.promises.rm;
  } catch {
    return rm;
  }
};

const plainRmImpl = nodeRm();

/** Removes whatever is at `path`, recursively; a link is unlinked, never followed; nothing there is fine. */
export const plainRm = (path: string): Promise<void> => plainRmImpl(path, { recursive: true, force: true });
