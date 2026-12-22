import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { realpathOrSelf } from "./sandbox/policy.js";

/**
 * Working directory for project-free ("General" / daily activity) chats.
 *
 * Lives as a sibling to `dataDir` (`<dataDir>-general`), mirroring `worktreesHomeFor(dataDir)`:
 * the sandbox policy denies both `$HOME` and `dataDir` as a cwd, so placing it beside `dataDir`
 * keeps general chats fully sandboxable without exposing app secrets or requiring a git repo.
 * When `dataDir` itself sits at depth 1 (e.g. headless `/data`), falls back to a depth-2 folder
 * under the OS temp dir so `sandbox/policy.ts`'s `isRootLike` check never rejects it.
 */
const DIR_SUFFIX = "-general";

let dir: string | null = null;

const pathDepth = (p: string): number => resolve(p).split(/[\\/]+/).filter(Boolean).length;

/** The general workspace folder for a data dir: `<dataDir>-general` (or depth-2 fallback for top-level dataDirs like `/data`). */
export const generalDirFor = (dataDir: string): string => {
  const resolved = resolve(dataDir);
  const sibling = `${resolved}${DIR_SUFFIX}`;
  if (pathDepth(sibling) >= 2) return sibling;
  const tag = basename(resolved).replace(/[^A-Za-z0-9._-]/g, "-") || "default";
  return join(tmpdir(), `aftermath${DIR_SUFFIX}`, tag);
};

/** Set once at boot from the data dir (`generalDirFor`); tests may point it elsewhere. */
export const setGeneralDir = (path: string | null): void => {
  dir = path === null ? null : resolve(path);
};

/** Unset (unit tests that never booted a server): a folder under the OS temp dir. */
export const generalDir = (): string => dir ?? join(tmpdir(), `aftermath${DIR_SUFFIX}`);

/** Ensures the general workspace folder exists on disk and returns its physical path. */
export const ensureGeneralDir = (path: string = generalDir()): string => {
  mkdirSync(path, { recursive: true });
  return realpathOrSelf(path);
};
