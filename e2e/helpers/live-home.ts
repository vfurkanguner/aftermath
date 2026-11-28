import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/*
 * The live spec's HOME. The packaged app always runs with `HOME=<temp>/home`; the paid Claude
 * runs need the owner's own CLI login, so that home holds two SYMLINKS to the owner's
 * `~/.claude` and `~/.claude.json`, the way a terminal sees them.
 *
 * This file only creates and removes the links. It never reads, copies, opens, stats through or
 * lists either target: `symlinkSync` writes the link text without looking at what it names, and
 * the cleanup unlinks the links themselves (`lstat`, never `stat`) before removing the temp root.
 * Aftermath's own code never reads them either; only the SDK's `claude` does, as in a terminal.
 */

/** What the links are called inside the temp home, and so inside the owner's real home. */
export const LIVE_LINKED_NAMES = [".claude", ".claude.json"] as const;

export type LiveHome = {
  /** `<tmp>/home`: the `HOME` of the packaged launch. */
  home: string;
  /** Removes the links (never their targets), then the whole temp root. Safe to call twice. */
  cleanup(): void;
};

/**
 * `source` is the directory the links point into; it defaults to the owner's real home. Only the
 * harness's own link check passes another one (a scratch dir), so it never touches real data.
 */
export function makeLiveHome(source: string = homedir()): LiveHome {
  const root = mkdtempSync(join(tmpdir(), "aftermath-live-"));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  for (const name of LIVE_LINKED_NAMES) symlinkSync(join(source, name), join(home, name));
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
    rmSync(root, { recursive: true, force: true });
  };
  return { home, cleanup };
}
