import { lstatSync, readlinkSync, realpathSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, sep } from "node:path";

const PARENT = "..";

/** Symlink hops allowed while resolving one path (the kernel's own limit is similar). */
const MAX_LINK_HOPS = 40;
const ENOENT = "ENOENT";

const errorCode = (error: unknown): unknown =>
  typeof error === "object" && error !== null && "code" in error
    ? (error as { code: unknown }).code
    : undefined;

/**
 * Where the kernel would land `absolute`, walking it component by component the way
 * the kernel does: a symlink is followed (relative to its own directory, so a
 * dangling one still lands at its target) before any later `..` is applied. Only a
 * component that does not exist (ENOENT) is taken literally; below it nothing can be
 * a symlink. Any other failure, or too many hops, throws: the caller treats that as outside.
 */
const walk = (absolute: string, budget: { hops: number }): string => {
  const { root } = parse(absolute);
  let current = root;
  let exists = true;
  for (const part of absolute.slice(root.length).split(sep)) {
    if (part === "" || part === ".") continue;
    if (part === PARENT) {
      // `..` out of a missing directory would climb back into existing ones, where a
      // later component may be a (dangling) symlink we would no longer follow, and a
      // tool's `mkdir -p` makes the missing part real. Fail closed: the owner decides.
      if (!exists) throw new Error("`..` after a missing component");
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    if (!exists) {
      current = next;
      continue;
    }
    let stats: Stats;
    try {
      stats = lstatSync(next);
    } catch (error) {
      if (errorCode(error) !== ENOENT) throw error;
      exists = false;
      current = next;
      continue;
    }
    if (!stats.isSymbolicLink()) {
      current = next;
      continue;
    }
    budget.hops += 1;
    if (budget.hops > MAX_LINK_HOPS) throw new Error("too many symlink hops");
    const link = readlinkSync(next);
    current = walk(isAbsolute(link) ? link : `${current}${sep}${link}`, budget);
    try {
      lstatSync(current);
    } catch (error) {
      if (errorCode(error) !== ENOENT) throw error;
      exists = false;
    }
  }
  return current;
};

/**
 * Canonical spelling (the native realpath, so its casing matches the stored project
 * path) of a symlink-free path: the deepest existing ancestor plus the missing tail.
 */
const canonical = (path: string): string => {
  const tail: string[] = [];
  let current = path;
  for (;;) {
    try {
      return join(realpathSync.native(current), ...tail.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) throw new Error("no existing ancestor");
      tail.push(basename(current));
      current = parent;
    }
  }
};

export const physicalPath = (absolute: string): string => canonical(walk(absolute, { hops: 0 }));

export const isInsideDir = (realCwd: string, realTarget: string): boolean => {
  const rel = relative(realCwd, realTarget);
  return rel === "" || (!isAbsolute(rel) && rel !== PARENT && !rel.startsWith(`${PARENT}${sep}`));
};

/** macOS volumes are case-insensitive by default (APFS, HFS+). */
const CASE_INSENSITIVE_FS = process.platform === "darwin";
const foldCase = (p: string): string => p.normalize("NFD").toLowerCase();

/**
 * `isInsideDir` for an EXCLUDED directory (a root thread's `.aftermath`): on a case-insensitive
 * volume `.AFTERMATH/...` is the same folder, and a missing path keeps its literal spelling after
 * canonicalisation, so the exclusion compares case-folded there. Over-excluding a case variant
 * on a case-sensitive volume only asks for approval; under-excluding would leak into a worktree.
 */
export const isInsideExcluded = (excludedDir: string, realTarget: string): boolean =>
  CASE_INSENSITIVE_FS ? isInsideDir(foldCase(excludedDir), foldCase(realTarget)) : isInsideDir(excludedDir, realTarget);
