import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { outsideScratchRoot } from "./outside-scratch";

/*
 * The live spec's HOME. The packaged app always runs with `HOME=<root>/home`; the paid Claude
 * runs need the owner's own CLI login, so that home holds SYMLINKS to the owner's
 * `~/.claude`, `~/.claude.json` and `~/Library/Keychains` (on macOS the login itself is a keychain
 * item, and the keychain is looked up below `$HOME`), the way a terminal sees them.
 *
 * This file only creates and removes the links. It never reads, copies, opens, stats through or
 * lists any target: `symlinkSync` writes the link text without looking at what it names, and
 * the cleanup unlinks the links themselves (`lstat`, never `stat`) before removing the temp root.
 * Aftermath's own code never reads them either; only the SDK's `claude` does, as in a terminal.
 *
 * Phase 9: the root sits below `e2e/test-results` (git-ignored; `/Users/Shared/aftermath-e2e` when
 * the checkout is itself under the home or a temp root, `outside-scratch.ts`), outside BOTH sandbox temp roots
 * (`os.tmpdir()` and `/private/tmp`, which a sandboxed Bash may write, R6) and outside the owner's
 * real home. Two live checks need that: `~/aftermath-live-outside` must be a place the seatbelt
 * refuses (under a temp root it would be writable, and the check would prove nothing), and
 * `CreateAccount` refuses a config dir inside any temp root (R9-1), so `accounts/second` could not
 * be added there. Every live test uses the same location, so they all see the same HOME shape.
 */

/** Where every live root is made (each removed by its `cleanup`). */
export const LIVE_HOMES_ROOT = outsideScratchRoot("live-homes");
/**
 * The roots a sandboxed Bash may write whatever the policy says: the same list as the server's
 * `TEMP_WRITE_DIRS` (packages/server/src/sandbox/policy.ts). e2e does not import server source, so
 * phase-2's free `live-home-shape` pins the two lists equal (review M2).
 */
export const LIVE_SANDBOX_TEMP_ROOTS = [tmpdir(), "/private/tmp"] as const;

/** What the links are called inside the temp home, and so inside the owner's real home. */
export const LIVE_LINKED_NAMES = [".claude", ".claude.json", "Library/Keychains"] as const;
/** The never-logged-in second account's config dir, relative to the live root. */
export const LIVE_SECOND_ACCOUNT_REL = "accounts/second";

export type LiveHome = {
  /** The live root: `home`, and `accounts/second` when asked for, are below it. */
  root: string;
  /** `<root>/home`: the `HOME` of the packaged launch. */
  home: string;
  /** `<root>/accounts/second`, empty and never logged in; only with `extraAccountDir: true`. */
  secondAccountDir?: string;
  /** Removes the links (never their targets), then the whole root. Safe to call twice. */
  cleanup(): void;
};

/** True when the real path `path` is `root` or below it (`root` compared by its real path too). */
const atOrUnder = (path: string, root: string): boolean => {
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return false; // a root that does not exist holds nothing
  }
  return path === realRoot || path.startsWith(`${realRoot}/`);
};

/** Throws unless `dir` (which exists) is outside both sandbox temp roots and the owner's home. */
function assertOutsideTempAndHome(dir: string): void {
  const real = realpathSync(dir);
  for (const root of LIVE_SANDBOX_TEMP_ROOTS) {
    if (atOrUnder(real, root)) throw new Error(`the live root sits under a sandbox temp root (${root})`);
  }
  // The OS account's home from the user database, not `$HOME` (review M1, as policy.ts does): a
  // runner with an overridden HOME must still never put the live root inside the real home.
  for (const owner of new Set([userInfo().homedir, homedir()])) {
    if (owner !== "" && atOrUnder(real, owner)) throw new Error("the live root sits under the owner's home");
  }
}

/**
 * `source` is the directory the links point into; it defaults to the runner's `$HOME` on purpose:
 * the links must name the login a terminal on this runner would use (`claude` resolves `~` from
 * `$HOME`), not the user database's home. Only a harness check passes another one (a scratch
 * dir), so it never touches real data.
 * `extraAccountDir: true` also makes an empty `<root>/accounts/second` (pre-flight A14 signature).
 */
export function makeLiveHome(source: string = homedir(), opts: { extraAccountDir?: true } = {}): LiveHome {
  mkdirSync(LIVE_HOMES_ROOT, { recursive: true });
  const root = mkdtempSync(join(LIVE_HOMES_ROOT, "aftermath-live-"));
  const home = join(root, "home");
  const cleanup = (): void => {
    for (const name of LIVE_LINKED_NAMES) {
      const link = join(home, name);
      try {
        // lstat: the link itself. A real file here (a tool replaced the link) is removed with the root.
        if (lstatSync(link).isSymbolicLink()) unlinkSync(link);
      } catch {
        // already gone
      }
    }
    // Node's recursive rm never follows a symlink: links an account dir holds go, their targets stay.
    rmSync(root, { recursive: true, force: true, maxRetries: 14, retryDelay: 100 });
  };
  try {
    assertOutsideTempAndHome(root);
    mkdirSync(join(home, "Library"), { recursive: true });
    for (const name of LIVE_LINKED_NAMES) symlinkSync(join(source, name), join(home, name));
    let secondAccountDir: string | undefined;
    if (opts.extraAccountDir === true) {
      secondAccountDir = join(root, LIVE_SECOND_ACCOUNT_REL);
      mkdirSync(secondAccountDir, { recursive: true, mode: 0o700 });
    }
    return { root, home, ...(secondAccountDir === undefined ? {} : { secondAccountDir }), cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
