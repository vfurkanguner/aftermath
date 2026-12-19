import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/*
 * Where the phase-9 "outside" dirs and live homes are made: a place outside BOTH sandbox temp roots
 * (`os.tmpdir()` and `/private/tmp`, which a sandboxed Bash may write) and outside the owner's home.
 * The repo's own `e2e/test-results` (git-ignored) is that place only when the checkout is: a card's
 * worktree under `~/Library/Application Support/Aftermath-worktrees` is inside the home, and a
 * checkout under a temp dir is inside a temp root. Then `/Users/Shared/aftermath-e2e` is used.
 */

const here = dirname(fileURLToPath(import.meta.url));
const TEMP_ROOTS = [tmpdir(), "/private/tmp"] as const;
const SHARED_BASE = "/Users/Shared/aftermath-e2e";

/** The real path of `path`, resolved through its nearest existing ancestor (the rest appended). */
const realOf = (path: string): string => {
  let head = resolve(path);
  let tail = "";
  while (!existsSync(head)) {
    const parent = dirname(head);
    if (parent === head) return resolve(path);
    tail = tail === "" ? head.slice(parent.length + 1) : `${head.slice(parent.length + 1)}/${tail}`;
    head = parent;
  }
  const real = realpathSync(head);
  return tail === "" ? real : `${real}/${tail}`;
};

const atOrUnder = (path: string, root: string): boolean => {
  if (root === "" || !existsSync(root)) return false;
  const r = realpathSync(root);
  return path === r || path.startsWith(`${r}/`);
};

/** Whether `dir` is outside both temp roots and the owner's home (by real paths). */
export const outsideTempAndHome = (dir: string): boolean => {
  const real = realOf(dir);
  if (TEMP_ROOTS.some((t) => atOrUnder(real, t))) return false;
  return ![userInfo().homedir, homedir()].some((h) => atOrUnder(real, h));
};

/** `e2e/test-results/<name>` when that qualifies, else `/Users/Shared/aftermath-e2e/<name>`. */
export function outsideScratchRoot(name: string): string {
  const inRepo = resolve(here, "../test-results", name);
  if (outsideTempAndHome(inRepo)) return inRepo;
  const shared = `${SHARED_BASE}/${name}`;
  // Neither qualifies: keep the repo's, so the callers' own checks name what is wrong.
  return outsideTempAndHome(shared) ? shared : inRepo;
}
