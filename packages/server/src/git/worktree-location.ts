import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { WORKTREES_DIR as LEGACY_WORKTREES_DIR } from "@aftermath/contracts";

/**
 * AFT-584: where card and chat worktrees live. Never inside the project folder (the repo's own
 * lint, test and typecheck commands walked into `<root>/.aftermath/worktrees` and reported the old
 * copies' errors), and never inside the data dir either (R9-1: a sandboxed turn may neither read
 * nor write there, and a worktree is a turn's cwd). The home is the data dir's sibling,
 * `<dataDir>-worktrees`, set once at boot; each project gets one folder in it, named from its
 * physical root, so (root, slug) → path stays one pure mapping (`cardWorktreesDir`).
 */
const HOME_SUFFIX = "-worktrees";
const KEY_HASH_CHARS = 10;
const KEY_NAME_MAX = 40;
const GITDIR_PREFIX = "gitdir:";

let home: string | null = null;

/** The worktrees home for a data dir: its sibling `<dataDir>-worktrees`. */
export const worktreesHomeFor = (dataDir: string): string => `${resolve(dataDir)}${HOME_SUFFIX}`;

/** Set once at boot from the data dir (`worktreesHomeFor`); tests may point it elsewhere. */
export const setWorktreesHome = (path: string | null): void => {
  home = path === null ? null : resolve(path);
};

/** Unset (unit tests that never booted a server): a folder under the OS temp dir. */
export const worktreesHome = (): string => home ?? join(tmpdir(), `aftermath${HOME_SUFFIX}`);

/** The project's folder name in the home: `<root's name>-<hash of the physical root>`. */
export const projectWorktreesKey = (realRoot: string): string => {
  const name = basename(realRoot).replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[.-]+/, "").slice(0, KEY_NAME_MAX);
  const hash = createHash("sha256").update(realRoot).digest("hex").slice(0, KEY_HASH_CHARS);
  return `${name === "" ? "project" : name}-${hash}`;
};

/**
 * The folder holding a project's card and chat worktrees (`realRoot`: the root's physical path),
 * under the home's physical path when the home exists (`/var` → `/private/var` on macOS).
 */
export const cardWorktreesDir = (realRoot: string): string => join(physicalHome(), projectWorktreesKey(realRoot));

/** The home's physical path: its deepest existing ancestor resolved, the rest appended. */
const physicalHome = (): string => {
  const tail: string[] = [];
  let current = worktreesHome();
  for (;;) {
    const real = realOrNull(current);
    if (real !== null) return join(real, ...tail.reverse());
    const parent = dirname(current);
    if (parent === current) return worktreesHome();
    tail.push(basename(current));
    current = parent;
  }
};

/** (project, slug) → the worktree's path. The one mapping every caller uses for a new worktree. */
export const cardWorktreePath = (realRoot: string, slug: string): string => join(cardWorktreesDir(realRoot), slug);

/** Where worktrees lived before AFT-584 (`<root>/.aftermath/worktrees`): still accepted until moved. */
export const legacyCardWorktreesDir = (root: string): string => join(root, LEGACY_WORKTREES_DIR);

const realOrNull = (path: string): string | null => {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
};

/**
 * The project root a card worktree belongs to, from its path alone, or null. A legacy path is
 * `<root>/.aftermath/worktrees/<slug>`; a new one is read from its `.git` file (`gitdir:
 * <root>/.git/worktrees/<name>`) and accepted only when `cardWorktreesDir(root)` holds it, so a
 * planted pointer names at most a root whose own folder already is this one. Callers still check
 * the worktree's links into that root's `.git` (`worktreeGitDir`).
 */
export const rootOfCardWorktree = (path: string): string | null => {
  if (!isAbsolute(path)) return null;
  const legacyRoot = dirname(dirname(dirname(path)));
  if (legacyCardWorktreesDir(legacyRoot) === dirname(path)) return legacyRoot;
  let line: string;
  try {
    const gitFile = join(path, ".git");
    if (!lstatSync(gitFile).isFile()) return null;
    line = readFileSync(gitFile, "utf8").split(/\r?\n/)[0] ?? "";
  } catch {
    return null;
  }
  if (!line.startsWith(GITDIR_PREFIX)) return null;
  const gitdir = line.slice(GITDIR_PREFIX.length).trim();
  if (!isAbsolute(gitdir)) return null;
  const named = dirname(dirname(dirname(gitdir)));
  const root = realOrNull(named) ?? named;
  for (const candidate of new Set([root, named])) {
    if (cardWorktreePath(candidate, basename(path)) === path) return candidate;
  }
  return null;
};

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The home as written and as resolved (`/var` → `/private/var`), each once. */
const homeSpellings = (): string[] => [...new Set([worktreesHome(), physicalHome()])];

/**
 * AFT-584: the first card worktree (`<home>/<project key>/<slug>`, either spelling of the home)
 * a command line names, or null. The orphan sweep's and the resource sampler's matcher for the
 * new location (the legacy `/.aftermath/worktrees/<slug>` has its own pattern there).
 */
export const cardWorktreeInCommand = (command: string): string | null => {
  for (const home of homeSpellings()) {
    const re = new RegExp(`(?:^|[\\s='"])(${escapeRegExp(home)}/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+)(?=/|\\s|$|['"])`);
    const m = re.exec(command);
    if (m !== null) return m[1] as string;
  }
  return null;
};
