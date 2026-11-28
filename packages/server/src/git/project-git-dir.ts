import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { WorktreeError } from "@aftermath/contracts";
import { Effect } from "effect";
import { fold } from "../sandbox/policy.js";

/*
 * Rulings R9-8 / R9-8b: the project's git dir, decided WITHOUT asking git. Git follows a
 * `commondir` file in any gitdir (the main `.git` included), a worktree's `.git` pointer, and
 * `..` only after following symlinks; every one of those files sits where a sandboxed turn may
 * write (the project root, a worktree, the project `.git`). Asking git, or resolving a pointer
 * lexically, would let a planted file point the sandbox's write roots, or the app's own branch
 * and worktree commands, at another repository. So the shape is checked on disk, fresh on every
 * call (no cache: a later plant is seen at once):
 *   - `<root>/.git` is a real directory (lstat: not a file, not a symlink) whose native realpath,
 *     folded, is `realpath(root)/.git`, folded;
 *   - `<root>/.git/commondir` does not exist (in any form);
 *   - `<root>/.git/config` (and `config.worktree`) set no `core.worktree`, include nothing inside
 *     a git dir, and point no `core.fsmonitor` / `core.hooksPath` / `core.sshCommand` into a git
 *     dir (R9-8c: the working tree itself is allowed; a plain scan; `filter.*` stays allowed);
 *   - a worktree's `.git` is a regular file `gitdir: <path>` with no `.`/`..` segment, naming a
 *     real `<project .git>/worktrees/<name>` directory reached through no symlink (its native
 *     realpath is the plain path); its `commondir`, when present, is git's own `../..` or an
 *     absolute, symlink-free path that is exactly the project `.git`; its `config` and
 *     `config.worktree` pass the same scan.
 * Only small pointer and config files are read; logs carry the issue tag, never a path.
 */

const GIT_DIR = ".git";
const COMMONDIR = "commondir";
const WORKTREES_DIR = "worktrees";
const GITDIR_PREFIX = "gitdir:";
/** What `git worktree add` writes into a worktree gitdir's `commondir`. */
const GIT_OWN_COMMONDIR = "../..";
/** A pointer file is one short line; anything larger is not one git wrote. */
const POINTER_MAX_BYTES = 4096;
/** A config file larger than this is refused rather than scanned partly. */
const CONFIG_MAX_BYTES = 1024 * 1024;
const CONFIG_FILES = ["config", "config.worktree"] as const;

/**
 * Every git-config or program-running location in the project `.git` that a sandboxed turn of the
 * project may never write (R9-8b): its configs, hooks, submodule gitdirs (whole subtree), the
 * attributes file and the `commondir` redirect.
 */
const DENIED_IN_GIT_DIR = ["config", "config.worktree", "hooks", "modules", "info/attributes", COMMONDIR] as const;
/** The same for each `worktrees/<name>/` admin dir, plus its back-pointer `gitdir`. */
const DENIED_IN_WORKTREE_DIR = ["config", "config.worktree", COMMONDIR, "gitdir", "hooks", "modules"] as const;

export const PROJECT_GIT_ISSUES = [
  /** The root or its `.git` cannot be resolved. */
  "unreadable",
  /** `<root>/.git` is a file (a submodule or a linked checkout) or a symlink. */
  "git-dir-not-a-directory",
  /** `<root>/.git` resolves somewhere other than `<root>/.git`. */
  "git-dir-outside",
  /** `<root>/.git/commondir` exists: git would follow it to another repository. */
  "commondir-present",
  /** A config sets `core.worktree`, includes a file in the project, or points a program into it. */
  "config-redirect",
  /** The worktree's `.git` is not a clean `gitdir:` pointer file. */
  "worktree-pointer",
  /** The worktree's gitdir is not a real `<project .git>/worktrees/<name>` directory. */
  "worktree-gitdir-outside",
  /** The worktree gitdir's `commondir` does not resolve to the project `.git`. */
  "worktree-commondir",
] as const;
export type ProjectGitIssue = (typeof PROJECT_GIT_ISSUES)[number];

export type ProjectGitCheck =
  | { readonly ok: true; readonly gitDir: string }
  | { readonly ok: false; readonly issue: ProjectGitIssue };

const refused = (issue: ProjectGitIssue): ProjectGitCheck => ({ ok: false, issue });

const realpathOrNull = (path: string): string | null => {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
};

/** `lstat`, or null when nothing is there (any other error is treated as "something is there"). */
const lstatOrNull = (path: string) => {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
};

/** A regular file's text (not a symlink, at most `max` bytes), or null. */
const smallFile = (path: string, max: number): string | null => {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > max) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

/** A short regular file's first line, trimmed, or null. */
const pointerLine = (path: string): string | null =>
  smallFile(path, POINTER_MAX_BYTES)?.split("\n")[0]?.trim() ?? null;

const isRealDir = (path: string): boolean => {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
};

const same = (a: string, b: string): boolean => fold(a) === fold(b);

/** Has a `.` or `..` segment (git resolves `..` after a symlink, a lexical resolve before it). */
const hasDotSegment = (path: string): boolean =>
  path.split(/[\\/]+/).some((part) => part === "." || part === "..");

/** Repeated separators collapsed, no trailing one: the plain spelling a realpath is compared with. */
const plain = (path: string): string => {
  const collapsed = path.replace(/\/+/g, "/");
  return collapsed.length > 1 && collapsed.endsWith("/") ? collapsed.slice(0, -1) : collapsed;
};

/**
 * `raw` (a relative one joined onto `base` by concatenation, never resolved) as a real path
 * reached through no symlink: no `.`/`..` segment, and its native realpath is the plain spelling.
 */
const symlinkFree = (raw: string, base: string): string | null => {
  if (raw === "" || hasDotSegment(raw)) return null;
  const spelled = plain(isAbsolute(raw) ? raw : `${base}/${raw}`);
  const real = realpathOrNull(spelled);
  return real !== null && same(real, spelled) ? real : null;
};

// ---- config scan (plain parsing, never git) ----

interface ConfigEntry {
  /** `section` or `section.subsection`, the section lower case (the subsection as written). */
  readonly section: string;
  /** The variable name, lower case. */
  readonly key: string;
  readonly value: string;
}

/** Strips a trailing `#`/`;` comment outside quotes, removes quotes and simple escapes. */
const configValue = (raw: string): string => {
  let out = "";
  let quoted = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? "";
    if (ch === "\\" && i + 1 < raw.length) {
      out += raw[i + 1] ?? "";
      i += 1;
    } else if (ch === '"') {
      quoted = !quoted;
    } else if (!quoted && (ch === "#" || ch === ";")) {
      break;
    } else {
      out += ch;
    }
  }
  return out.trim();
};

const isComment = (line: string): boolean => line === "" || line.startsWith("#") || line.startsWith(";");

const parseConfig = (text: string): ReadonlyArray<ConfigEntry> => {
  const entries: Array<ConfigEntry> = [];
  // Continuation lines (a trailing backslash) are joined first.
  const lines = text.replace(/\\\r?\n/g, "").split(/\r?\n/);
  let section = "";
  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (isComment(line)) continue;
    if (line.startsWith("[")) {
      const close = line.indexOf("]");
      if (close === -1) continue;
      const header = line.slice(1, close).trim();
      const sub = /^([^\s"]+)\s+"(.*)"$/.exec(header);
      section = sub === null ? header.toLowerCase() : `${(sub[1] ?? "").toLowerCase()}.${sub[2] ?? ""}`;
      line = line.slice(close + 1).trim();
      if (isComment(line)) continue;
    }
    const eq = line.indexOf("=");
    const key = (eq === -1 ? line : line.slice(0, eq)).trim().toLowerCase();
    const value = eq === -1 ? "true" : configValue(line.slice(eq + 1));
    entries.push({ section, key, value });
  }
  return entries;
};

const BOOLEAN_WORDS = new Set(["true", "false", "yes", "no", "on", "off", "1", "0", ""]);
const HOME_PREFIX = "~";

/**
 * True when `value` names a path inside one of `gitDirs` (its lexical spelling or its realpath).
 * A relative value is taken from `relativeBase`; `~` paths are the owner's own (outside). With
 * `program`, a bare name (no `/`) is a PATH lookup, never a git dir.
 */
const pointsIntoGitDir = (
  value: string,
  gitDirs: ReadonlyArray<string>,
  relativeBase: string,
  program = false,
): boolean => {
  if (value.startsWith(HOME_PREFIX)) return false;
  if (program && !value.includes("/")) return false;
  const path = resolve(relativeBase, value);
  const spelled = fold(path);
  const real = realpathOrNull(path);
  return gitDirs.some((dir) => {
    const d = fold(dir);
    const under = (p: string) => p === d || p.startsWith(`${d}/`);
    return under(spelled) || (real !== null && under(fold(real)));
  });
};

/** The first word of a shell command (`core.sshCommand`, `core.fsmonitor` as a command). */
const firstWord = (command: string): string => command.trim().split(/\s+/)[0] ?? "";

/**
 * Ruling R9-8c: a config in `configDir` (the project `.git`, or a worktree gitdir) that redirects
 * git, or runs a program from a location the sandbox protects (inside a git dir): `core.worktree`;
 * `include.path` / `includeIf.*.path` into a git dir (relative ones are relative to the config's
 * own dir, so inside it); `core.fsmonitor`, `core.hooksPath`, `core.sshCommand` into a git dir
 * (relative ones taken from the working tree `workTree`). Paths into the working tree itself
 * (husky's `.husky/_`, say) are allowed: files there are agent-editable by design and reviewed by
 * the owner like any change; the sandbox protects what lies outside the working tree. An
 * unreadable or oversized config is refused too.
 */
const configRedirects = (configDir: string, gitDirs: ReadonlyArray<string>, workTree: string): boolean => {
  for (const name of CONFIG_FILES) {
    const file = join(configDir, name);
    if (lstatOrNull(file) === null) continue;
    const text = smallFile(file, CONFIG_MAX_BYTES);
    if (text === null) return true;
    for (const { section, key, value } of parseConfig(text)) {
      if (section === "core" && key === "worktree") return true;
      const include = section === "include" || section.startsWith("includeif.");
      if (include && key === "path" && pointsIntoGitDir(value, gitDirs, configDir)) return true;
      if (section !== "core") continue;
      if (key === "hookspath" && pointsIntoGitDir(value, gitDirs, workTree)) return true;
      if (
        key === "fsmonitor" &&
        !BOOLEAN_WORDS.has(value.toLowerCase()) &&
        pointsIntoGitDir(firstWord(value), gitDirs, workTree, true)
      ) {
        return true;
      }
      if (key === "sshcommand" && pointsIntoGitDir(firstWord(value), gitDirs, workTree, true)) return true;
    }
  }
  return false;
};

/** The project's own git dir (`<root>/.git`, its native realpath), or why it cannot be trusted. */
export const projectGitDir = (root: string): ProjectGitCheck => {
  try {
    const realRoot = realpathOrNull(root);
    if (realRoot === null) return refused("unreadable");
    const dotGit = join(root, GIT_DIR);
    if (!isRealDir(dotGit)) return refused("git-dir-not-a-directory");
    const gitDir = realpathOrNull(dotGit);
    if (gitDir === null) return refused("unreadable");
    if (!same(gitDir, join(realRoot, GIT_DIR))) return refused("git-dir-outside");
    if (lstatOrNull(join(gitDir, COMMONDIR)) !== null) return refused("commondir-present");
    if (configRedirects(gitDir, [gitDir], realRoot)) return refused("config-redirect");
    return { ok: true, gitDir };
  } catch {
    return refused("unreadable");
  }
};

/**
 * A card worktree of the project: its links into the project `.git` are the ones git itself
 * writes for `git worktree add`, and nothing else. Returns the project's git dir (the only common
 * dir a worktree turn may write), or why the worktree cannot be trusted.
 */
export const worktreeGitDir = (root: string, worktree: string): ProjectGitCheck => {
  const project = projectGitDir(root);
  if (!project.ok) return project;
  try {
    const pointer = pointerLine(join(worktree, GIT_DIR));
    if (pointer === null || !pointer.startsWith(GITDIR_PREFIX)) return refused("worktree-pointer");
    const gitdir = symlinkFree(pointer.slice(GITDIR_PREFIX.length).trim(), worktree);
    if (gitdir === null) return refused("worktree-pointer");
    if (!isRealDir(gitdir) || !same(dirname(gitdir), join(project.gitDir, WORKTREES_DIR))) {
      return refused("worktree-gitdir-outside");
    }
    const commondirFile = join(gitdir, COMMONDIR);
    if (lstatOrNull(commondirFile) !== null) {
      const line = pointerLine(commondirFile);
      if (line === null) return refused("worktree-commondir");
      // git's own `../..` from a symlink-free `<.git>/worktrees/<name>` is the project `.git`;
      // anything else must be an absolute, symlink-free spelling of exactly that dir.
      if (line !== GIT_OWN_COMMONDIR) {
        const common = isAbsolute(line) ? symlinkFree(line, gitdir) : null;
        if (common === null || !same(common, project.gitDir)) return refused("worktree-commondir");
      }
    }
    if (configRedirects(gitdir, [project.gitDir, gitdir], worktree)) return refused("config-redirect");
    return project;
  } catch {
    return refused("unreadable");
  }
};

/**
 * Deny-write entries for every sandboxed turn of the project (R9-8b): `DENIED_IN_GIT_DIR` in the
 * project `.git`, and `DENIED_IN_WORKTREE_DIR` in each `worktrees/<name>/`, listed afresh on each
 * call. Known limit: renaming a `worktrees/<name>` dir itself is not expressible as a deny; a
 * renamed admin dir fails the next attempt's check (closed), not the running turn.
 */
export const projectGitDenyPaths = (gitDir: string): ReadonlyArray<string> => {
  const paths: Array<string> = DENIED_IN_GIT_DIR.map((entry) => join(gitDir, entry));
  try {
    for (const name of readdirSync(join(gitDir, WORKTREES_DIR))) {
      for (const entry of DENIED_IN_WORKTREE_DIR) paths.push(join(gitDir, WORKTREES_DIR, name, entry));
    }
  } catch {
    // No worktrees dir yet: nothing more to deny.
  }
  return paths;
};

/**
 * The app's own git operations on a project (branch creation, worktree add, re-attach, removal,
 * status) start here: a project whose `.git` is not in its checked shape is refused with
 * `WorktreeError{ unsafe-repo }`, so the app never follows a planted `commondir`.
 */
export const requireProjectGitDir = (root: string): Effect.Effect<string, WorktreeError> =>
  Effect.suspend(() => {
    const check = projectGitDir(root);
    if (check.ok) return Effect.succeed(check.gitDir);
    console.error(`[server] git: project repo refused (${check.issue})`);
    return Effect.fail(new WorktreeError({ reason: "unsafe-repo" }));
  });
