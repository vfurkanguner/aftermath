import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sandboxPathShapeIssue } from "@aftermath/agent-claude";
import type { SandboxPathIssue, SandboxPolicy, SandboxPrefs } from "@aftermath/contracts";

/**
 * A sandboxed thread's write policy (spec §10.6 ruling 6, coordinator rulings R9-1 and R9-3).
 * Pure path arithmetic plus cached `realpath`s: no disk read per turn beyond the first.
 */

/** Package-manager caches a build writes, relative to the home dir (pnpm's macOS store included). */
export const CACHE_WRITE_DIRS = [".cache", "Library/Caches", "Library/pnpm", ".local/share/pnpm"] as const;

/** Temp roots every shell command may write. */
export const TEMP_WRITE_DIRS = [tmpdir(), "/private/tmp"] as const;

/** The CLI's default config home, under the home dir. */
const CLAUDE_DIR = ".claude";
const ROOT = "/";
const SEP = "/";

/** At most this many paths keep a cached realpath (cwds, temp roots, credential roots). */
const REALPATH_CACHE_MAX = 512;
const realpaths = new Map<string, string>();

/**
 * `realpath(path)`, cached; the path itself when it does not resolve (not created yet). The
 * caller caches the cwd's realpath through this too, so a turn does one lookup at most.
 */
export const realpathCached = (path: string): string => {
  const hit = realpaths.get(path);
  if (hit !== undefined) return hit;
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    real = path;
  }
  if (realpaths.size >= REALPATH_CACHE_MAX) {
    const oldest = realpaths.keys().next().value;
    if (oldest !== undefined) realpaths.delete(oldest);
  }
  realpaths.set(path, real);
  return real;
};

/** `path` is `root` or inside it. */
const atOrUnder = (path: string, root: string): boolean =>
  root !== ROOT && (path === root || path.startsWith(`${root}${SEP}`));

/** `path` is `child` or one of its ancestors. */
const atOrAbove = (path: string, child: string): boolean =>
  path === ROOT || child === path || child.startsWith(`${path}${SEP}`);

/** Each path and, when it differs, its realpath: a symlinked spelling never slips past a check. */
const withRealpaths = (paths: ReadonlyArray<string>): string[] =>
  paths.flatMap((p) => {
    const real = realpathCached(p);
    return real === p ? [p] : [p, real];
  });

/** The credential roots: `~/.claude` (both spellings), every account config dir, the data dir. */
const credentialRoots = (home: string, forbiddenRoots: ReadonlyArray<string>): string[] =>
  dedupe(withRealpaths([join(home, CLAUDE_DIR), ...forbiddenRoots]));

const dedupe = (paths: ReadonlyArray<string>): string[] => [...new Set(paths)];

/**
 * One owner extra write path, refused in this order: a bad shape (`empty`, `not-normalised` for
 * surrounding whitespace or `.`/`..` segments, `relative`); `/`; the home dir or an ancestor of it
 * (`/Users` would open every home); anything at or under `~/.claude`, an account config dir or
 * the data dir (`forbiddenRoots`), by its own spelling or its realpath (`claude-dir`); over
 * `SANDBOX_PATH_MAX` (`too-long`). `duplicate` is the settings service's own check.
 */
export const validateExtraWritePath = (
  path: string,
  home: string,
  forbiddenRoots: ReadonlyArray<string>,
): "ok" | Exclude<SandboxPathIssue, "duplicate"> => {
  const shape = sandboxPathShapeIssue(path);
  if (shape !== null && shape !== "too-long") return shape;
  const spellings = withRealpaths([path]);
  if (spellings.includes(ROOT)) return "root";
  const homes = withRealpaths([home]);
  if (spellings.some((p) => homes.some((h) => atOrAbove(p, h)))) return "home";
  const roots = credentialRoots(home, forbiddenRoots);
  if (spellings.some((p) => roots.some((r) => atOrUnder(p, r)))) return "claude-dir";
  if (shape === "too-long") return "too-long";
  return "ok";
};

export interface SandboxPolicyInput {
  /** The thread's cwd as `realpathCached` returns it (the worktree for a card thread). */
  readonly cwd: string;
  /** A worktree thread's git common dir, resolved from the WORKTREE (not the root); else null. */
  readonly worktreeGitCommonDir: string | null;
  /** Phase 6's `excludedFor`: a root thread's `<root>/.aftermath`. */
  readonly excluded: ReadonlyArray<string>;
  readonly prefs: SandboxPrefs;
  readonly home: string;
  /** R9-1: every account config dir (`AccountService.configDirs()`), denied whatever else allows. */
  readonly accountConfigDirs: ReadonlyArray<string>;
  /** R9-1: the Aftermath data dir, denied likewise. */
  readonly dataDir: string;
}

/** Which policy entry failed its turn-time check (R9-3), and why. */
export interface SandboxPolicyIssue {
  readonly list: "allowWrite" | "denyWrite";
  readonly index: number;
  readonly issue: SandboxPathIssue;
}

export type SandboxPolicyResult =
  | { readonly ok: true; readonly policy: SandboxPolicy }
  | { readonly ok: false; readonly issue: SandboxPolicyIssue };

/**
 * The policy for one sandboxed turn:
 * - `allowWrite`: the cwd, the worktree's git common dir, the temp roots' realpaths, the caches
 *   under `home`, then the owner's extra paths; de-duplicated, order kept.
 * - `denyWrite`: `excluded`, then `~/.claude`, every account config dir and the data dir (R9-1:
 *   a writable config dir lets a command plant hooks that run unsandboxed next turn), each with
 *   its realpath when that differs.
 *
 * Every entry is checked again here (R9-3). A failure is returned, never dropped or passed: the
 * caller ends the turn as `sandbox-unavailable`.
 */
export const sandboxPolicyFor = (input: SandboxPolicyInput): SandboxPolicyResult => {
  const forbidden = [...input.accountConfigDirs, input.dataDir];
  const roots = credentialRoots(input.home, forbidden);
  const builtIn = dedupe([
    input.cwd,
    ...(input.worktreeGitCommonDir === null ? [] : [input.worktreeGitCommonDir]),
    ...TEMP_WRITE_DIRS.map(realpathCached),
    ...CACHE_WRITE_DIRS.map((dir) => join(input.home, dir)),
  ]);
  const allowWrite = dedupe([...builtIn, ...input.prefs.extraWritePaths]);
  const denyWrite = dedupe([...input.excluded, ...roots]);

  const builtInIssue = (path: string): SandboxPathIssue | null => {
    const shape = sandboxPathShapeIssue(path);
    if (shape !== null) return shape;
    if (path === ROOT) return "root";
    if (path === input.home) return "home";
    return roots.some((r) => atOrUnder(path, r)) ? "claude-dir" : null;
  };
  const builtInSet = new Set(builtIn);
  for (const [index, path] of allowWrite.entries()) {
    // The owner's own paths get the full Settings check again; the app's own the base checks
    // (a temp root may hold a scratch home in tests, so ancestors of home are not refused here).
    const verdict = builtInSet.has(path)
      ? builtInIssue(path)
      : validateExtraWritePath(path, input.home, forbidden);
    if (verdict !== null && verdict !== "ok") {
      return { ok: false, issue: { list: "allowWrite", index, issue: verdict } };
    }
  }
  for (const [index, path] of denyWrite.entries()) {
    const shape = sandboxPathShapeIssue(path);
    if (shape !== null) return { ok: false, issue: { list: "denyWrite", index, issue: shape } };
  }
  return { ok: true, policy: { allowWrite, denyWrite } };
};
