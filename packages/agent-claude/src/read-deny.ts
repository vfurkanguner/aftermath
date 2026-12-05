import type { SandboxPolicy } from "@aftermath/contracts";
import { lstatSync, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

/**
 * C0 §2 "Reads", the file tools: the SDK's `filesystem.denyRead` binds sandboxed commands (Bash);
 * Read, Grep and Glob run in the CLI itself, outside that sandbox, and the approval gate allows
 * read-only tools outright. So on a sandboxed thread a PreToolUse hook refuses a file tool whose
 * target is inside a `denyRead` path and not inside an `allowRead` one, and a search (Grep, Glob)
 * whose root holds a `denyRead` path (it would walk into it), whatever the CLI does on its own.
 *
 * Symlinks inside a search root: checked against the bundled CLI (agent SDK 0.3.332), Grep runs
 * ripgrep with `--no-follow` and Glob without `--follow` (ripgrep's default is not to follow), so
 * neither walks a symlink in the cwd into a denied dir. A symlink given as the `path` itself is
 * resolved here (`realOrSelf`). Re-check this if the SDK is upgraded.
 */
export const READ_DENY_TOOLS = ["Read", "Grep", "Glob"] as const;
export const READ_DENY_MATCHER = READ_DENY_TOOLS.join("|");

export const READ_DENIED_MESSAGE =
  "This location holds credentials or Aftermath's own data, so this sandboxed chat cannot read it. Work without it.";

const SEP = "/";
const ROOT = "/";
const SEARCH_TOOLS: ReadonlySet<string> = new Set(["Grep", "Glob"]);

/** APFS compares names case-insensitively: compare folded, as the server's policy does. */
const fold = (path: string): string => path.normalize("NFC").toLowerCase();

const atOrUnder = (path: string, root: string): boolean => {
  const p = fold(path);
  const r = fold(root);
  return p === r || p.startsWith(r === ROOT ? ROOT : `${r}${SEP}`);
};

/** `realpath`, through the nearest existing ancestor for a path that does not exist (yet). */
const realOrSelf = (path: string): string => {
  let head = path;
  const tail: string[] = [];
  while (head !== ROOT && head !== "") {
    try {
      if (lstatSync(head, { throwIfNoEntry: false }) !== undefined) return join(realpathSync.native(head), ...tail);
    } catch {
      // unreadable: keep going up
    }
    tail.unshift(basename(head));
    head = dirname(head);
  }
  return path;
};

/**
 * The home dirs a `~` may mean: the server's `$HOME` and the OS account's (the CLI child may have
 * either), de-duplicated. Read per call: tests and launches may change `HOME`.
 */
const homeDirs = (): string[] => {
  const homes = [homedir()];
  try {
    homes.push(userInfo().homedir);
  } catch {
    // no user database entry: `$HOME` only
  }
  return [...new Set(homes.filter((h) => h !== ""))];
};

/**
 * Second pre-merge review item 1: `~` and `~/…` are the home dir (the CLI expands them), every home
 * spelling; `~user/…` cannot be resolved here, so it is refused (null). Anything else is as given.
 */
const expandHome = (raw: string): string[] | null => {
  if (raw === "~" || raw.startsWith("~/")) return homeDirs().map((h) => join(h, raw.slice(1)));
  if (raw.startsWith("~")) return null;
  return [raw];
};

const absoluteFrom = (base: string, raw: string): string => (isAbsolute(raw) ? resolve(raw) : resolve(base, raw));

/** A glob's fixed directory prefix: its segments before the first one holding a glob character. */
const GLOB_CHARS = /[*?[\]{}]/;
const globPrefix = (pattern: string): string => {
  const segments = pattern.split(SEP);
  const fixed: string[] = [];
  for (const segment of segments.slice(0, -1)) {
    if (GLOB_CHARS.test(segment)) break;
    fixed.push(segment);
  }
  // A pattern with no glob character in its last segment names a file: its dir is the prefix.
  const prefix = fixed.join(SEP);
  return prefix === "" && pattern.startsWith(SEP) ? ROOT : prefix;
};

/**
 * Third pre-merge review: a Glob pattern whose reach `globPrefix` cannot see, refused outright.
 * - A `/` or `~` inside a `{…}`, `(…)` or `[…]` group: `{/Users/me/.ssh,x}/*` expands to an
 *   absolute (or home) path, but its first segment is a glob one, so the prefix is empty (the cwd).
 * - A segment holding `..` at or after the first glob segment: `x*` + `/../../../Users/me/.ssh/*`,
 *   or `{..,x}/{..,x}/home/.ssh/*`, climbs out of the prefix after it stopped. (A file name with
 *   `..` in it, after a wildcard, is refused too: fail closed.)
 * A `\` escapes the next character, as in the glob itself.
 */
const GROUP_OPEN = new Set(["{", "(", "["]);
const GROUP_CLOSE = new Set(["}", ")", "]"]);
const globEscapes = (pattern: string): boolean => {
  let depth = 0;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i] as string;
    if (c === "\\") {
      i++;
      continue;
    }
    if (GROUP_OPEN.has(c)) depth++;
    else if (GROUP_CLOSE.has(c)) depth = Math.max(0, depth - 1);
    else if (depth > 0 && (c === SEP || c === "~")) return true;
  }
  const segments = pattern.split(SEP);
  const firstGlob = segments.findIndex((s) => GLOB_CHARS.test(s));
  return firstGlob !== -1 && segments.slice(firstGlob).some((s) => s.includes(".."));
};

/**
 * Every path a file tool's input reaches, absolute; null when one cannot be worked out (refused).
 * Read: `file_path`. Grep/Glob: `path` (default the cwd), and for Glob also the fixed directory
 * prefix of `pattern` resolved against it (second review item 2: an absolute or `..` pattern
 * reaches past `path`).
 */
const targetsOf = (toolName: string, input: unknown, cwd: string): string[] | null => {
  const record = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  const raw = toolName === "Read" ? record.file_path : record.path;
  let bases: string[];
  if (raw === undefined || raw === null || raw === "") {
    if (toolName === "Read") return null;
    bases = [cwd];
  } else {
    if (typeof raw !== "string") return null;
    const expanded = expandHome(raw);
    if (expanded === null) return null;
    bases = expanded.map((p) => absoluteFrom(cwd, p));
  }
  if (toolName !== "Glob" || record.pattern === undefined) return bases;
  if (typeof record.pattern !== "string") return null;
  if (globEscapes(record.pattern)) return null;
  const patterns = expandHome(record.pattern);
  if (patterns === null) return null;
  const reached = bases.flatMap((base) => patterns.map((pattern) => absoluteFrom(base, globPrefix(pattern))));
  return [...new Set([...bases, ...reached])];
};

/**
 * True when the file tool call must be refused under `policy` (see the module note). A call
 * whose target cannot be read from its input is refused (fail closed); any other tool is not.
 */
export const fileToolReadDenied = (
  toolName: string,
  input: unknown,
  cwd: string,
  policy: Pick<SandboxPolicy, "denyRead" | "allowRead">,
): boolean => {
  if (!(READ_DENY_TOOLS as ReadonlyArray<string>).includes(toolName)) return false;
  if (policy.denyRead.length === 0) return false;
  const targets = targetsOf(toolName, input, cwd);
  if (targets === null) return true;
  const spellings = [...new Set(targets.flatMap((t) => [t, realOrSelf(t)]))];
  const allowed = (p: string) => policy.allowRead.some((a) => atOrUnder(p, a));
  // Inside a denied path and not re-allowed.
  if (spellings.some((p) => policy.denyRead.some((d) => atOrUnder(p, d)) && !allowed(p))) return true;
  // A search rooted above a denied path would walk into it.
  if (SEARCH_TOOLS.has(toolName)) {
    return spellings.some((p) => policy.denyRead.some((d) => atOrUnder(d, p)));
  }
  return false;
};
