import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { WorktreeError } from "@aftermath/contracts";
import { Effect } from "effect";
import { CACHE_WRITE_DIRS, fold, TEMP_WRITE_DIRS } from "../sandbox/policy.js";
import { rootOfCardWorktree } from "./worktree-location.js";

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
 *     realpath is the plain path); its `commondir` exists (review P9-I1) and is git's own `../..`
 *     or an absolute, symlink-free path that is exactly the project `.git`; its `config` and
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
/**
 * Also git's own sequencer state, from which `rebase --continue` / `cherry-pick --continue` run
 * `exec` lines (review M3): `rebase-merge`, `rebase-apply`, `sequencer`. A rebase inside a
 * sandboxed turn therefore fails closed.
 */
const GIT_STATE_DIRS = ["rebase-merge", "rebase-apply", "sequencer"] as const;
const DENIED_IN_GIT_DIR = [
  "config",
  "config.worktree",
  "hooks",
  "modules",
  "info/attributes",
  COMMONDIR,
  ...GIT_STATE_DIRS,
] as const;
/** The same for each `worktrees/<name>/` admin dir, plus its back-pointer `gitdir`. */
const DENIED_IN_WORKTREE_DIR = [
  "config",
  "config.worktree",
  COMMONDIR,
  "gitdir",
  "hooks",
  "modules",
  ...GIT_STATE_DIRS,
] as const;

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
  /**
   * R9-8d: a gitlink in the index whose `.git` is a nested repo dir, a symlink, or a gitfile that
   * does not resolve into `<project .git>/modules/` (a nested repo whose config the agent can
   * write; the owner's `git status` would run it).
   */
  "nested-repo",
] as const;
export type ProjectGitIssue = (typeof PROJECT_GIT_ISSUES)[number];

/**
 * A refusal says which check failed and how to fix it (AFT-601): `detail` is one or two sentences
 * for the owner, naming the file, the setting (or the path) and a command that fixes it. It is
 * shown on the card and in the chat, never logged (it carries paths and config values).
 */
export type ProjectGitCheck =
  | { readonly ok: true; readonly gitDir: string }
  | { readonly ok: false; readonly issue: ProjectGitIssue; readonly detail: string };

const refused = (issue: ProjectGitIssue, detail: string): ProjectGitCheck => ({ ok: false, issue, detail });

/**
 * AFT-601: a fixed "not in a shape the app trusts" sentence followed by the failed check's detail
 * (which file or setting, and the command that fixes it) when there is one, so every view that
 * refuses the project (push, pull, sync, the Git page) names the cause as a card start does.
 */
export const withGitDetail = (sentence: string, detail: string | undefined): string =>
  detail === undefined || detail === "" ? sentence : `${sentence}. ${detail}`;

/** A value or path quoted in a message: at most this many characters (a planted one can be any length). */
const SHOWN_MAX = 200;
const shown = (text: string): string => (text.length > SHOWN_MAX ? `${text.slice(0, SHOWN_MAX)}…` : text);
/** `text` as one POSIX shell word (single-quoted), so a fix command runs as shown. */
export const shellQuote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;
/** `Fix: <command>` (or `Fix: <words>` when no command can fix it). */
const fix = (command: string): string => `Fix: ${command}`;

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

const isNameChar = (ch: string): boolean => /[A-Za-z0-9-]/.test(ch);
const isSpace = (ch: string): boolean => ch === " " || ch === "\t" || ch === "\r" || ch === "\v" || ch === "\f";

/**
 * git's own config grammar (config.c), char by char, so the scan reads what git reads:
 * - a `#`/`;` comment line ends at its newline (a trailing backslash does not continue it);
 * - inside a value, `\` + newline continues the value; `\t`, `\n`, `\b`, `\\`, `\"` are escapes
 *   (any other escape is a git error); quotes toggle; an unquoted `#`/`;` starts a comment that
 *   ends at the newline, where the value ends too;
 * - `[section]`, `[section "sub"]` (with `\"`/`\\`) and the legacy `[section.sub]`; a variable
 *   may follow the header on the same line; a bare name is boolean true.
 * Returns null where git would refuse the file (the caller then refuses: fail closed).
 */
const parseConfig = (text: string): ReadonlyArray<ConfigEntry> | null => {
  const src = text.replace(/\r\n/g, "\n");
  const entries: Array<ConfigEntry> = [];
  let section: string | null = null;
  let i = 0;
  const peek = () => src[i] ?? "";
  while (i < src.length) {
    const ch = peek();
    if (ch === "\n" || isSpace(ch)) {
      i += 1;
      continue;
    }
    if (ch === "#" || ch === ";") {
      while (i < src.length && peek() !== "\n") i += 1;
      continue;
    }
    if (ch === "[") {
      i += 1;
      let name = "";
      while (i < src.length && (isNameChar(peek()) || peek() === ".")) name += src[i++];
      if (peek() === "]") {
        i += 1;
        section = name.toLowerCase();
        continue;
      }
      if (!isSpace(peek()) || name === "" || name.includes(".")) return null;
      while (isSpace(peek())) i += 1;
      if (peek() !== '"') return null;
      i += 1;
      let sub = "";
      for (;;) {
        if (i >= src.length || peek() === "\n") return null;
        const c = src[i++] ?? "";
        if (c === '"') break;
        if (c === "\\") {
          if (i >= src.length || peek() === "\n") return null;
          sub += src[i++];
          continue;
        }
        sub += c;
      }
      if (peek() !== "]") return null;
      i += 1;
      section = `${name.toLowerCase()}.${sub}`;
      continue;
    }
    if (!/[A-Za-z]/.test(ch) || section === null) return null;
    let key = "";
    while (i < src.length && isNameChar(peek())) key += src[i++];
    while (isSpace(peek())) i += 1;
    if (peek() === "\n" || i >= src.length) {
      entries.push({ section, key: key.toLowerCase(), value: "true" });
      continue;
    }
    if (peek() !== "=") return null;
    i += 1;
    while (isSpace(peek())) i += 1;
    let value = "";
    let spaces = "";
    let quoted = false;
    let comment = false;
    for (;;) {
      if (i >= src.length) {
        if (quoted) return null;
        break;
      }
      const c = src[i++] ?? "";
      if (c === "\n") {
        if (quoted) return null;
        break;
      }
      if (comment) continue;
      if (isSpace(c) && !quoted) {
        if (value !== "") spaces += c;
        continue;
      }
      if (!quoted && (c === ";" || c === "#")) {
        comment = true;
        continue;
      }
      value += spaces;
      spaces = "";
      if (c === "\\") {
        const next = src[i++] ?? "";
        if (next === "\n") continue;
        if (next === "t") value += "\t";
        else if (next === "b") value += "\b";
        else if (next === "n") value += "\n";
        else if (next === "\\" || next === '"') value += next;
        else return null;
        continue;
      }
      if (c === '"') {
        quoted = !quoted;
        continue;
      }
      value += c;
    }
    entries.push({ section, key: key.toLowerCase(), value });
  }
  return entries;
};

const BOOLEAN_WORDS = new Set(["true", "false", "yes", "no", "on", "off", "1", "0", ""]);
/** git's own maximum include depth (config.c `MAX_INCLUDE_DEPTH`); deeper is refused. */
const INCLUDE_DEPTH_MAX = 10;
const TILDE = "~";
const PREFIX_PLACEHOLDER = "%(prefix)/";

/**
 * git's path interpolation before a path is classified: `~` and `~/…` are the owner's home; a
 * `~<user>/…` is the owner's home only for the owner's own user name; anything else (another
 * user, `%(prefix)/`) is an expansion the scan cannot follow, so null (refused).
 */
const expandPath = (value: string): string | null => {
  if (value.startsWith(PREFIX_PLACEHOLDER)) return null;
  if (!value.startsWith(TILDE)) return value;
  const slash = value.indexOf("/");
  const user = slash === -1 ? value.slice(1) : value.slice(1, slash);
  const rest = slash === -1 ? "" : value.slice(slash);
  if (user !== "") {
    let own: string | null = null;
    try {
      own = userInfo().username;
    } catch {
      own = null;
    }
    if (own === null || user !== own) return null;
  }
  return `${homedir()}${rest}`;
};

/** `path` (lexically, or by its realpath) equals or lies under one of `dirs`. */
const isUnder = (path: string, dirs: ReadonlyArray<string>): boolean => {
  const spelled = fold(path);
  const real = realpathOrNull(path);
  return dirs.some((dir) => {
    const d = fold(dir);
    const under = (p: string) => p === d || p.startsWith(`${d}/`);
    return under(spelled) || (real !== null && under(fold(real)));
  });
};

type PathVerdict = "refuse" | "allow" | { readonly scan: string };

/**
 * The owner's extra sandbox write paths (Settings), kept current by the settings service: every
 * sandboxed turn may write them, so an include into one is refused like one into a temp root.
 */
let extraWriteRoots: ReadonlyArray<string> = [];

/** Called by the settings service at boot and on every accepted change of the extra write paths. */
export const setSandboxExtraWriteRoots = (paths: ReadonlyArray<string>): void => {
  extraWriteRoots = [...paths];
};

/**
 * Review P9-M1, m-2: the write roots every sandboxed turn gets besides its project (the temp
 * roots, the caches under `$HOME` and the OS account's home, and the owner's extra write paths).
 * An include that lands in one is REFUSED: the agent could fill it during a turn, and unlike the
 * working tree nothing it writes there shows in the review diff before the owner's next git call.
 */
const sandboxWritableRoots = (): ReadonlyArray<string> => {
  const homes = new Set<string>([homedir()]);
  try {
    const account = userInfo().homedir;
    if (account !== "") homes.add(account);
  } catch {
    // No user database entry: `$HOME` only.
  }
  const roots = [
    ...TEMP_WRITE_DIRS,
    ...[...homes].flatMap((h) => CACHE_WRITE_DIRS.map((rel) => join(h, rel))),
    ...extraWriteRoots,
  ];
  // Both spellings: `/var/folders/…` and `/private/var/folders/…` name one temp root.
  return roots.flatMap((root) => {
    const real = realpathOrNull(root);
    return real === null || real === root ? [root] : [root, real];
  });
};

/**
 * A path-valued setting: refused when it cannot be expanded or lands in a git dir; with
 * `program`, a bare name (no `/`) is a PATH lookup. An include that lands in the working tree is
 * returned to be scanned itself (`scan`); one that lands in any other write root every sandboxed
 * turn has (temp, caches, extra write paths: review m-2) is refused. The working tree is checked
 * first: a project that itself lives under a temp root keeps its in-tree includes.
 */
const classifyPath = (
  raw: string,
  base: string,
  gitDirs: ReadonlyArray<string>,
  workTree: string,
  opts: { readonly program?: boolean; readonly include?: boolean } = {},
): PathVerdict => {
  const expanded = expandPath(raw);
  if (expanded === null) return "refuse";
  if (opts.program === true && !expanded.includes("/")) return "allow";
  const path = resolve(base, expanded);
  if (isUnder(path, gitDirs)) return "refuse";
  if (opts.include === true && isUnder(path, [workTree])) return { scan: path };
  if (opts.include === true && isUnder(path, sandboxWritableRoots())) return "refuse";
  return "allow";
};

/**
 * Review R3 (N4): an include that lands in the working tree is agent-writable config, so it may
 * hold only settings known to be data, never a program: this ALLOWLIST, and nothing else.
 * `section` is the section name without its subsection; `sub` is `null` (no subsection) or `*`
 * (any); `key` `*` is any key of that section. `include.path` / `includeIf.*.path` are scanned
 * recursively instead; `alias.*` and `filter.lfs.*` have their own rules below.
 */
const INCLUDE_DATA_SETTINGS: ReadonlyArray<{ readonly section: string; readonly sub: "*" | null; readonly key: string }> = [
  { section: "user", sub: null, key: "name" },
  { section: "user", sub: null, key: "email" },
  { section: "user", sub: null, key: "usecredentials" },
  { section: "author", sub: null, key: "name" },
  { section: "author", sub: null, key: "email" },
  { section: "committer", sub: null, key: "name" },
  { section: "committer", sub: null, key: "email" },
  { section: "core", sub: null, key: "autocrlf" },
  { section: "core", sub: null, key: "eol" },
  { section: "core", sub: null, key: "safecrlf" },
  { section: "core", sub: null, key: "ignorecase" },
  { section: "core", sub: null, key: "filemode" },
  { section: "core", sub: null, key: "symlinks" },
  { section: "core", sub: null, key: "whitespace" },
  { section: "core", sub: null, key: "quotepath" },
  { section: "core", sub: null, key: "precomposeunicode" },
  { section: "core", sub: null, key: "abbrev" },
  { section: "core", sub: null, key: "commentchar" },
  { section: "branch", sub: "*", key: "remote" },
  { section: "branch", sub: "*", key: "pushremote" },
  { section: "branch", sub: "*", key: "merge" },
  { section: "branch", sub: "*", key: "rebase" },
  { section: "branch", sub: "*", key: "description" },
  { section: "branch", sub: null, key: "autosetupmerge" },
  { section: "branch", sub: null, key: "autosetuprebase" },
  { section: "branch", sub: null, key: "sort" },
  { section: "remote", sub: "*", key: "url" },
  { section: "remote", sub: "*", key: "pushurl" },
  { section: "remote", sub: "*", key: "fetch" },
  { section: "remote", sub: "*", key: "push" },
  { section: "remote", sub: "*", key: "prune" },
  { section: "remote", sub: "*", key: "tagopt" },
  { section: "remote", sub: null, key: "pushdefault" },
  { section: "pull", sub: null, key: "rebase" },
  { section: "pull", sub: null, key: "ff" },
  { section: "push", sub: null, key: "default" },
  { section: "push", sub: null, key: "autosetupremote" },
  { section: "push", sub: null, key: "followtags" },
  { section: "fetch", sub: null, key: "prune" },
  { section: "fetch", sub: null, key: "prunetags" },
  { section: "rebase", sub: null, key: "autosquash" },
  { section: "rebase", sub: null, key: "autostash" },
  { section: "rebase", sub: null, key: "updaterefs" },
  { section: "merge", sub: null, key: "ff" },
  { section: "merge", sub: null, key: "conflictstyle" },
  { section: "diff", sub: null, key: "algorithm" },
  { section: "diff", sub: null, key: "renames" },
  { section: "diff", sub: null, key: "colormoved" },
  { section: "diff", sub: null, key: "mnemonicprefix" },
  { section: "color", sub: "*", key: "*" },
  { section: "init", sub: null, key: "defaultbranch" },
  { section: "commit", sub: null, key: "verbose" },
  { section: "log", sub: null, key: "date" },
  { section: "status", sub: null, key: "showuntrackedfiles" },
];
const ALIAS_SECTION = "alias";
/** A `!`-alias runs its value in a shell. */
const SHELL_ALIAS_PREFIX = "!";
/** Git LFS's own filter driver: subsection exactly `lfs` (case-sensitive, as git reads it). */
const LFS_FILTER_SUBSECTION = "lfs";
const LFS_FILTER_PROGRAM = "git-lfs";
const LFS_PROGRAM_KEYS = new Set(["clean", "smudge", "process"]);
const LFS_DATA_KEYS = new Set(["required"]);
/** A remote URL with a transport helper (`<helper>::…`, `ext::` runs a command). */
const TRANSPORT_HELPER = "::";
const INCLUDE_KEY = "path";

/**
 * Whether an entry of an included working-tree file is allowed (review R2/R3): an allowlisted
 * data setting (a remote URL without a transport helper), a plain alias, `filter.lfs` with a
 * value that runs exactly `git-lfs`, or a nested include (scanned itself). Anything else is
 * refused.
 */
const isAllowedIncludeSetting = (entry: ConfigEntry): boolean => {
  const dot = entry.section.indexOf(".");
  const name = dot === -1 ? entry.section : entry.section.slice(0, dot);
  const sub = dot === -1 ? null : entry.section.slice(dot + 1);
  if ((name === "include" || name === "includeif") && entry.key === INCLUDE_KEY) return true;
  if (name === ALIAS_SECTION && sub === null) return !entry.value.trimStart().startsWith(SHELL_ALIAS_PREFIX);
  if (name === "filter") {
    if (sub !== LFS_FILTER_SUBSECTION) return false;
    if (LFS_DATA_KEYS.has(entry.key)) return true;
    return LFS_PROGRAM_KEYS.has(entry.key) && firstWord(entry.value) === LFS_FILTER_PROGRAM;
  }
  if (name === "remote" && (entry.key === "url" || entry.key === "pushurl") && entry.value.includes(TRANSPORT_HELPER)) {
    return false;
  }
  return INCLUDE_DATA_SETTINGS.some(
    (rule) =>
      rule.section === name &&
      (rule.sub === "*" ? sub !== null || rule.key === "*" : sub === null) &&
      (rule.key === "*" || rule.key === entry.key),
  );
};

/** The first word of a shell command (`core.sshCommand`, `core.fsmonitor` as a command). */
const firstWord = (command: string): string => command.trim().split(/\s+/)[0] ?? "";

const HOOKS_DIR = "hooks";

/**
 * AFT-601: `core.hooksPath` at a git dir's own `hooks` folder (or inside it) is git's default
 * spelled out (tools such as an uninstalled husky leave `.git/hooks` behind). Every sandboxed turn
 * is denied writing that folder (`DENIED_IN_GIT_DIR`, `DENIED_IN_WORKTREE_DIR`), so it is not a
 * redirect: allowed when the folder is a real directory and the path, lexically and by its
 * realpath when it exists, lies in it.
 */
const isProtectedHooksDir = (raw: string, workTree: string, gitDirs: ReadonlyArray<string>): boolean => {
  const expanded = expandPath(raw);
  if (expanded === null) return false;
  const path = resolve(workTree, expanded);
  const real = realpathOrNull(path);
  return gitDirs.some((gitDir) => {
    const hooks = join(gitDir, HOOKS_DIR);
    if (!isRealDir(hooks)) return false;
    const h = fold(hooks);
    const under = (p: string) => p === h || p.startsWith(`${h}/`);
    return under(fold(path)) && (real === null || under(fold(real)));
  });
};

/** `git config --file <file> --unset-all <name>`: removes every value of one setting from one file. */
const unsetCommand = (file: string, name: string): string =>
  `git config --file ${shellQuote(file)} --unset-all ${shellQuote(name)}`;
/** The same for one value only (`include.path`, which may appear more than once). */
const unsetValueCommand = (file: string, name: string, value: string): string =>
  `git config --file ${shellQuote(file)} --fixed-value --unset ${shellQuote(name)} ${shellQuote(value)}`;

/**
 * Rulings R9-8c / R9-8d: one config file that redirects git, or runs a program from a location
 * the sandbox protects (inside a git dir): `core.worktree`; `include.path` / `includeIf.*.path`
 * into a git dir (relative ones are relative to the including file's dir); `core.fsmonitor`,
 * `core.hooksPath`, `core.sshCommand` into a git dir (relative ones taken from the working tree;
 * a `core.hooksPath` at a git dir's own write-protected `hooks` folder is allowed, AFT-601).
 * Paths into the working tree itself (husky's `.husky/_`) are allowed: files there are
 * agent-editable by design and reviewed by the owner like any change. An include that lands in
 * the working tree is agent-writable config, so it is scanned with the same rules, at most
 * `INCLUDE_DEPTH_MAX` deep. A missing include is skipped (git skips it); an unreadable, oversized
 * or unparsable file is refused. Returns null when the file passes, else the owner's detail: the
 * file, the setting and the command that removes it (AFT-601).
 */
const fileRedirects = (
  file: string,
  gitDirs: ReadonlyArray<string>,
  workTree: string,
  depth: number,
): string | null => {
  if (lstatOrNull(file) === null) return null;
  const text = smallFile(file, CONFIG_MAX_BYTES);
  if (text === null) {
    return `The git config file ${shown(file)} is not a regular file or is larger than 1 MB, so it cannot be checked. ${fix(`ls -l ${shellQuote(file)}`)}`;
  }
  const entries = parseConfig(text);
  if (entries === null) {
    return `The git config file ${shown(file)} could not be parsed. ${fix(`git config --file ${shellQuote(file)} --list`)} shows the line git rejects; correct it.`;
  }
  const fileDir = dirname(file);
  // An included file (depth > 0) is always one in the working tree (an include into any other
  // sandbox write root is refused, review m-2): agent-writable, so only allowlisted data settings
  // may appear in it (review N4, R2, R3).
  if (depth > 0) {
    const bad = entries.find((entry) => !isAllowedIncludeSetting(entry));
    if (bad !== undefined) {
      const name = `${bad.section}.${bad.key}`;
      return `${name} in ${shown(file)}, a git config file included from the working tree (which agents can edit), is not a plain data setting. ${fix(unsetCommand(file, name))}`;
    }
  }
  for (const { section, key, value } of entries) {
    if (section === "core" && key === "worktree") {
      return `core.worktree in ${shown(file)} points git at another folder (${shown(value)}). ${fix(unsetCommand(file, "core.worktree"))}`;
    }
    const include = section === "include" || section.startsWith("includeif.");
    if (include && key === "path") {
      const name = `${section}.path`;
      const verdict = classifyPath(value, fileDir, gitDirs, workTree, { include: true });
      if (verdict === "refuse") {
        return `${name} = ${shown(value)} in ${shown(file)} includes a file inside .git or in a folder every sandboxed turn can write. ${fix(unsetValueCommand(file, name, value))}`;
      }
      if (verdict !== "allow") {
        if (depth + 1 > INCLUDE_DEPTH_MAX) {
          return `${name} = ${shown(value)} in ${shown(file)} nests includes more than ${INCLUDE_DEPTH_MAX} deep. ${fix(unsetValueCommand(file, name, value))}`;
        }
        const nested = fileRedirects(verdict.scan, gitDirs, workTree, depth + 1);
        if (nested !== null) return nested;
      }
      continue;
    }
    if (section !== "core") continue;
    if (
      key === "hookspath" &&
      classifyPath(value, workTree, gitDirs, workTree) === "refuse" &&
      !isProtectedHooksDir(value, workTree, gitDirs)
    ) {
      return `core.hooksPath = ${shown(value)} in ${shown(file)} runs git hooks from a folder inside .git that agents can write. ${fix(unsetCommand(file, "core.hooksPath"))} (or point it at .git/hooks or a folder in the working tree).`;
    }
    if (
      key === "fsmonitor" &&
      !BOOLEAN_WORDS.has(value.toLowerCase()) &&
      classifyPath(firstWord(value), workTree, gitDirs, workTree, { program: true }) === "refuse"
    ) {
      return `core.fsmonitor = ${shown(value)} in ${shown(file)} runs a program from inside .git. ${fix(unsetCommand(file, "core.fsmonitor"))}`;
    }
    if (
      key === "sshcommand" &&
      classifyPath(firstWord(value), workTree, gitDirs, workTree, { program: true }) === "refuse"
    ) {
      return `core.sshCommand = ${shown(value)} in ${shown(file)} runs a program from inside .git. ${fix(unsetCommand(file, "core.sshCommand"))}`;
    }
  }
  return null;
};

/** Every config file of `configDir` (the project `.git`, or a worktree gitdir), as `fileRedirects`. */
const configRedirects = (configDir: string, gitDirs: ReadonlyArray<string>, workTree: string): string | null => {
  for (const name of CONFIG_FILES) {
    const detail = fileRedirects(join(configDir, name), gitDirs, workTree, 0);
    if (detail !== null) return detail;
  }
  return null;
};

/** The project's own git dir (`<root>/.git`, its native realpath), or why it cannot be trusted. */
const unreadable = (path: string): ProjectGitCheck =>
  refused("unreadable", `${shown(path)} could not be read. ${fix(`ls -la ${shellQuote(path)}`)} shows what is there.`);

/** `.git` is not the repository's own folder: the command that names the repository it belongs to. */
const notOwnGitDir = (
  issue: "git-dir-not-a-directory" | "git-dir-outside",
  dotGit: string,
  what: string,
): ProjectGitCheck =>
  refused(
    issue,
    `${shown(dotGit)} ${what}, so this folder is a submodule or a linked checkout, not a repository of its own. ${fix(`open the main checkout as the project instead; git -C ${shellQuote(dirname(dotGit))} rev-parse --path-format=absolute --git-common-dir names its .git`)}.`,
  );

export const projectGitDir = (root: string): ProjectGitCheck => {
  try {
    const realRoot = realpathOrNull(root);
    if (realRoot === null) return unreadable(root);
    const dotGit = join(root, GIT_DIR);
    if (lstatOrNull(dotGit) === null) {
      return refused(
        "git-dir-not-a-directory",
        `${shown(dotGit)} does not exist, so git has no repository here. ${fix(`git -C ${shellQuote(root)} init`)}`,
      );
    }
    if (!isRealDir(dotGit)) return notOwnGitDir("git-dir-not-a-directory", dotGit, "is a file or a symlink, not a folder");
    const gitDir = realpathOrNull(dotGit);
    if (gitDir === null) return unreadable(dotGit);
    if (!same(gitDir, join(realRoot, GIT_DIR))) return notOwnGitDir("git-dir-outside", dotGit, `resolves to ${shown(gitDir)}`);
    const commondir = join(gitDir, COMMONDIR);
    if (lstatOrNull(commondir) !== null) {
      return refused(
        "commondir-present",
        `${shown(commondir)} exists, so git would use another repository's .git. ${fix(`rm ${shellQuote(commondir)}`)}`,
      );
    }
    const redirect = configRedirects(gitDir, [gitDir], realRoot);
    if (redirect !== null) return refused("config-redirect", redirect);
    return { ok: true, gitDir };
  } catch {
    return unreadable(join(root, GIT_DIR));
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
  const pointerFile = join(worktree, GIT_DIR);
  const repair = fix(`git -C ${shellQuote(root)} worktree repair ${shellQuote(worktree)}`);
  try {
    const pointer = pointerLine(pointerFile);
    if (pointer === null || !pointer.startsWith(GITDIR_PREFIX)) {
      return refused("worktree-pointer", `${shown(pointerFile)} is not the \`gitdir: …\` line git writes for a worktree. ${repair}`);
    }
    const gitdir = symlinkFree(pointer.slice(GITDIR_PREFIX.length).trim(), worktree);
    if (gitdir === null) {
      return refused(
        "worktree-pointer",
        `${shown(pointerFile)} names a gitdir through a symlink or a . or .. segment (${shown(pointer)}). ${repair}`,
      );
    }
    if (!isRealDir(gitdir) || !same(dirname(gitdir), join(project.gitDir, WORKTREES_DIR))) {
      return refused(
        "worktree-gitdir-outside",
        `${shown(pointerFile)} points at ${shown(gitdir)}, which is not a folder in ${shown(join(project.gitDir, WORKTREES_DIR))}. ${repair}`,
      );
    }
    // Review P9-I1: `commondir` is REQUIRED. A gitdir without one is its own common dir to git,
    // so git would read that dir's `config` and run its `hooks` (a new admin dir planted under
    // `worktrees/` is not covered by the turn's deny snapshot). `git worktree add` always writes it.
    const commondirFile = join(gitdir, COMMONDIR);
    const commondirFix = fix(`printf '%s\\n' ${GIT_OWN_COMMONDIR} > ${shellQuote(commondirFile)}`);
    const line = pointerLine(commondirFile);
    if (line === null) {
      return refused("worktree-commondir", `${shown(commondirFile)} is missing, so git would treat the worktree's admin folder as a repository of its own. ${commondirFix}`);
    }
    // git's own `../..` from a symlink-free `<.git>/worktrees/<name>` is the project `.git`;
    // anything else must be an absolute, symlink-free spelling of exactly that dir.
    if (line !== GIT_OWN_COMMONDIR) {
      const common = isAbsolute(line) ? symlinkFree(line, gitdir) : null;
      if (common === null || !same(common, project.gitDir)) {
        return refused("worktree-commondir", `${shown(commondirFile)} names ${shown(line)}, not the project's .git. ${commondirFix}`);
      }
    }
    const redirect = configRedirects(gitdir, [project.gitDir, gitdir], worktree);
    if (redirect !== null) return refused("config-redirect", redirect);
    return project;
  } catch {
    return unreadable(pointerFile);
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
 * Ruling P10-R16: the deny-write entry for a worktree turn's own `.git` pointer FILE
 * (`<worktree>/.git`), a card's or a worktree chat's. A sandboxed turn can create a new admin dir
 * under `<project .git>/worktrees/` (the common dir is writable and the per-name denies are a
 * snapshot), so without this deny it could repoint the worktree at a gitdir of its own, with
 * planted `config` and `hooks`; the owner's own `git` in that worktree would run them. The next
 * turn's `worktreeGitDir` refuses such a gitdir only because `commondir` is required (review
 * P9-I1: a gitdir with no `commondir` is its own common dir to git). Added to the turn's `denyWrite` beside
 * `projectGitDenyPaths` and checked like every entry (a deny that cannot be expressed refuses
 * the turn as `sandbox-unavailable`).
 */
export const worktreePointerDenyPath = (worktree: string): string => join(worktree, GIT_DIR);

// ---- nested repositories (R9-8d) ----

const MODULES_DIR = "modules";
const NONE = "none";

/**
 * What sits at `<workdir>/<gitlink>/.git` for each gitlink path (from the index): `none`, `dir`,
 * `link:<target>`, `file:<first line>`, `other`. Compared before and after a turn (a change is a
 * nested repo the turn made or repointed) and checked by `nestedRepoIssue`.
 */
export const nestedRepoState = (workdir: string, gitlinks: ReadonlyArray<string>): ReadonlyMap<string, string> => {
  const state = new Map<string, string>();
  for (const path of gitlinks) {
    const dotGit = join(workdir, path, GIT_DIR);
    let sig = "other";
    try {
      const stat = lstatOrNull(dotGit);
      if (stat === null) sig = NONE;
      else if (stat.isSymbolicLink()) sig = `link:${readlinkSync(dotGit)}`;
      else if (stat.isDirectory()) sig = "dir";
      else if (stat.isFile()) sig = `file:${pointerLine(dotGit) ?? ""}`;
    } catch {
      sig = "other";
    }
    state.set(path, sig);
  }
  return state;
};

/**
 * The first populated gitlink (its path, as in the index) that is not a submodule absorbed into
 * the project `.git`, or null: its `.git` must be a gitfile whose target (resolved as the kernel does, `..` after symlinks) lies in a
 * real, symlink-free `<gitDir>/modules/`. A nested repo dir, a symlink or a gitfile pointing into
 * the working tree (agent-writable config) is refused.
 */
export const nestedRepoPath = (
  workdir: string,
  gitDir: string,
  state: ReadonlyMap<string, string>,
): string | null => {
  const modules = join(gitDir, MODULES_DIR);
  const modulesReal = realpathOrNull(modules);
  for (const [path, sig] of state) {
    if (sig === NONE) continue;
    if (!sig.startsWith("file:")) return path;
    const line = sig.slice("file:".length);
    if (!line.startsWith(GITDIR_PREFIX)) return path;
    const named = line.slice(GITDIR_PREFIX.length).trim();
    if (named === "") return path;
    const target = realpathOrNull(isAbsolute(named) ? named : `${join(workdir, path)}/${named}`);
    if (target === null || modulesReal === null || !same(modulesReal, modules)) return path;
    if (!fold(target).startsWith(`${fold(modulesReal)}/`)) return path;
  }
  return null;
};

/** Whether any populated gitlink is not an absorbed submodule (`nestedRepoPath` found one). */
export const nestedRepoIssue = (workdir: string, gitDir: string, state: ReadonlyMap<string, string>): boolean =>
  nestedRepoPath(workdir, gitDir, state) !== null;

/** AFT-601: the owner's detail for a nested repo at `path` in `workdir`: where, and the command that absorbs it. */
export const nestedRepoDetail = (workdir: string, path: string): string =>
  `The nested repository is at ${shown(path)}. ${fix(`git -C ${shellQuote(workdir)} submodule absorbgitdirs -- ${shellQuote(path)}`)}`;

/**
 * The check for git run IN `workdir`: a project root (its `.git` a real dir), or a card worktree
 * at `cardWorktreePath(root, slug)` (AFT-584: outside the project) or, until it is moved, the
 * legacy `<root>/.aftermath/worktrees/<slug>`, with its links into the project `.git`. Anything
 * else is refused. For callers that know only the workdir (the dock header, the review diff).
 */
export const workdirGitCheck = (workdir: string): ProjectGitCheck => {
  if (isRealDir(join(workdir, GIT_DIR))) return projectGitDir(workdir);
  const root = rootOfCardWorktree(workdir);
  if (root === null) {
    return refused(
      "worktree-pointer",
      `${shown(workdir)} is neither a project root (its .git a folder) nor a card worktree of one. ${fix(`ls -la ${shellQuote(join(workdir, GIT_DIR))}`)} shows what its .git is.`,
    );
  }
  return worktreeGitDir(root, workdir);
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
    return Effect.fail(new WorktreeError({ reason: "unsafe-repo", detail: check.detail }));
  });
