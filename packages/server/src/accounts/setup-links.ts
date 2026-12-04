import { lstat, rename, symlink } from "node:fs/promises";
import { join } from "node:path";
import type { LinkState } from "@aftermath/contracts";

/*
 * Sharing the owner's `~/.claude` setup with an account (spec §10.6 ruling 12): the account's
 * config dir gets symlinks to `~/.claude/<entry>`. Credentials are never read (§10.4), so this
 * module calls only `lstat`, `symlink` and `rename`: it never opens, reads, copies, hashes or
 * deletes anything, inside `~/.claude` or the config dir.
 *
 * - A link points at the `~/.claude/<entry>` path itself, never at what that path resolves to:
 *   an entry that is itself a symlink elsewhere stays the owner's to repoint.
 * - `symlink` never replaces an existing name (it fails `EEXIST`), so a link is never created
 *   over a file, even when a file appears between the check and the call.
 * - A re-link moves the replacing file aside under a name that does not exist yet; the old file
 *   is kept, never overwritten.
 */

const UNLINKED_INFIX = ".aftermath-unlinked-";
/** Names tried for the moved-aside file before giving up (one per second is the usual case). */
const UNLINKED_ATTEMPTS = 100;
const ENOENT = "ENOENT";

const errnoOf = (cause: unknown): string | undefined =>
  typeof cause === "object" && cause !== null && "code" in cause ? String((cause as { code: unknown }).code) : undefined;

/** `lstat` that reports a missing name as `null`; any other failure throws. */
const lstatOrNull = async (path: string) => {
  try {
    return await lstat(path);
  } catch (cause) {
    if (errnoOf(cause) === ENOENT) return null;
    throw cause;
  }
};

/**
 * `<agentHome>/<entry>`: the link target, exactly as written. `agentHome` is the agent's default
 * home under the owner's home dir (`ACCOUNT_KIND_INFO[kind].homeDir`: `~/.claude` for Claude).
 */
export const sourceOf = (agentHome: string, entry: string): string => join(agentHome, entry);

/**
 * Each entry's state, by `lstat` only:
 * - `absent`: the account has no entry of that name (nothing linked, whether or not a source exists);
 * - `replaced`: something that is not a symlink sits at the entry's name;
 * - `missing-source`: a symlink whose `~/.claude/<entry>` is gone;
 * - `linked`: otherwise.
 * An entry whose state cannot be read (a permission error) reads as `replaced`: never `linked`.
 */
export const linkStates = async (
  configDir: string,
  agentHome: string,
  entries: ReadonlyArray<string>,
): Promise<ReadonlyArray<{ readonly entry: string; readonly state: LinkState }>> =>
  Promise.all(
    entries.map(async (entry) => {
      let state: LinkState;
      try {
        const target = await lstatOrNull(join(configDir, entry));
        if (target === null) state = "absent";
        else if (!target.isSymbolicLink()) state = "replaced";
        else state = (await lstatOrNull(sourceOf(agentHome, entry))) === null ? "missing-source" : "linked";
      } catch {
        state = "replaced";
      }
      return { entry, state };
    }),
  );

/**
 * Links each entry whose `~/.claude/<entry>` exists (by `lstat`) and whose name is free in the
 * config dir. An existing name, a missing source or a failed link is skipped. Returns the count
 * of links made.
 */
export const createLinks = async (configDir: string, agentHome: string, entries: ReadonlyArray<string>): Promise<number> => {
  let made = 0;
  for (const entry of entries) {
    if (await linkOne(configDir, agentHome, entry)) made += 1;
  }
  return made;
};

const linkOne = async (configDir: string, agentHome: string, entry: string): Promise<boolean> => {
  const source = sourceOf(agentHome, entry);
  try {
    if ((await lstatOrNull(source)) === null) return false;
    if ((await lstatOrNull(join(configDir, entry))) !== null) return false;
    await symlink(source, join(configDir, entry));
    return true;
  } catch {
    // `EEXIST` (a name appeared since the check) or an unwritable dir: nothing is replaced.
    return false;
  }
};

/** `YYYYMMDDTHHmmssZ` in UTC. */
const stamp = (at: Date): string => at.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "");

/** `<entry>.aftermath-unlinked-<stamp>`, then `-2`, `-3`… until a name is free. */
const freeAsideName = async (configDir: string, entry: string, at: Date): Promise<string | null> => {
  const base = `${entry}${UNLINKED_INFIX}${stamp(at)}`;
  for (let attempt = 1; attempt <= UNLINKED_ATTEMPTS; attempt += 1) {
    const name = attempt === 1 ? base : `${base}-${attempt}`;
    if ((await lstatOrNull(join(configDir, name))) === null) return join(configDir, name);
  }
  return null;
};

/**
 * Re-links one entry. `replaced` with an existing source: the file is renamed aside (kept, never
 * overwritten), then the link is made. `absent` with an existing source: the link is made. Any other state: nothing.
 * Returns whether a link was made.
 */
export const relink = async (configDir: string, agentHome: string, entry: string, at: Date = new Date()): Promise<boolean> => {
  const [current] = await linkStates(configDir, agentHome, [entry]);
  if (current === undefined) return false;
  if (current.state === "absent") return linkOne(configDir, agentHome, entry);
  if (current.state !== "replaced") return false;
  // Nothing to link to: the file stays where it is.
  if ((await lstatOrNull(sourceOf(agentHome, entry))) === null) return false;
  const aside = await freeAsideName(configDir, entry, at);
  if (aside === null) return false;
  // `rename` would replace an existing `aside`; `freeAsideName` checked it is free just now.
  await rename(join(configDir, entry), aside);
  return linkOne(configDir, agentHome, entry);
};
