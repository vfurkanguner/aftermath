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

/**
 * A glob's fixed directory prefix: its segments before the first one holding a glob character
 * (extglob parentheses included: `@(..|x)` is not a literal name).
 */
const GLOB_CHARS = /[*?[\]{}()]/;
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
 * Two readings of a glob, and a pattern is refused if either finds an escape (pre-merge review,
 * 2026-12-05): engines differ, and a hook that guesses one reading leaves the other open.
 * - "plain": every `{ } ( ) [ ]` is group syntax (a class's `[` and `]` count as a group too).
 * - "classes": a closed character class `[…]` is one literal unit, so a `}` or `)` in it does not
 *   close a brace or extglob (`{[}],x}` is the alternatives `[}]` and `x`, as ripgrep reads it). A
 *   `]` right after `[`, `[!` or `[^` is the class's first member; an unclosed `[` is literal.
 */
type Reading = "plain" | "classes";
const READINGS: readonly Reading[] = ["plain", "classes"];

/**
 * Per character of `s`: true where it is syntax under `reading`; false for a `\` and the character
 * it escapes, and (reading "classes") for every character of a closed class, brackets included.
 */
const syntaxMask = (s: string, reading: Reading): boolean[] => {
  const mask: boolean[] = Array.from({ length: s.length }, () => true);
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\") {
      mask[i] = false;
      if (i + 1 < s.length) mask[i + 1] = false;
      i++;
      continue;
    }
    if (reading !== "classes" || s[i] !== "[") continue;
    let j = i + 1;
    if (s[j] === "!" || s[j] === "^") j++;
    if (s[j] === "]") j++;
    while (j < s.length && s[j] !== "]") j += s[j] === "\\" ? 2 : 1;
    if (j >= s.length) continue; // unclosed: a literal `[`
    for (let k = i; k <= j; k++) mask[k] = false;
    i = j;
  }
  return mask;
};

/**
 * True when a segment's `{…}` and `(…)` groups nest properly under `reading`: every closer matches
 * the innermost open group of its own kind and none is left open. Only then does `expansions` (one
 * depth counter) find the right closer; a stray `)` inside a brace (`{),..}`) would otherwise end it.
 */
const groupsBalanced = (segment: string, reading: Reading): boolean => {
  const mask = syntaxMask(segment, reading);
  const open: string[] = [];
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i] as string;
    if (!mask[i]) continue;
    if (c === "{" || c === "(") open.push(c);
    else if (c === "}" || c === ")") {
      if (open.pop() !== (c === "}" ? "{" : "(")) return false;
    }
  }
  return open.length === 0;
};

/**
 * The literal strings a glob segment's `{a,b}` braces and `@(a|b)` extglobs expand to (other glob
 * syntax kept as is, backslashes dropped); null past `limit` expansions (refused: fail closed).
 * Call it only on a segment whose groups balance (`groupsBalanced`) under the same `reading`.
 */
const EXPANSION_LIMIT = 1024;
const EXTGLOB_LEADS = new Set(["@", "!", "+", "*", "?"]);
const expansions = (segment: string, reading: Reading, limit = EXPANSION_LIMIT): string[] | null => {
  const mask = syntaxMask(segment, reading);
  let open = -1;
  let close = -1;
  let depth = 0;
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i] as string;
    if (!mask[i]) continue;
    if (c === "{" || c === "(") {
      if (depth === 0) open = i;
      depth++;
    } else if ((c === "}" || c === ")") && depth > 0) {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (open === -1 || close === -1) return [segment.replace(/\\(.)/g, "$1")];
  const separator = segment[open] === "{" ? "," : "|";
  const alternatives: string[] = [];
  let start = open + 1;
  depth = 0;
  for (let i = open + 1; i < close; i++) {
    const c = segment[i] as string;
    if (!mask[i]) continue;
    if (c === "{" || c === "(") depth++;
    else if (c === "}" || c === ")") depth--;
    else if (c === separator && depth === 0) {
      alternatives.push(segment.slice(start, i));
      start = i + 1;
    }
  }
  alternatives.push(segment.slice(start, close));
  const lead = segment[open] === "(" && open > 0 && EXTGLOB_LEADS.has(segment[open - 1] as string) ? open - 1 : open;
  const before = segment.slice(0, lead);
  const after = segment.slice(close + 1);
  const out: string[] = [];
  for (const alternative of alternatives) {
    const more = expansions(before + alternative + after, reading, limit - out.length);
    if (more === null || out.length + more.length > limit) return null;
    out.push(...more);
  }
  return out;
};

/**
 * Third pre-merge review: a Glob pattern whose reach `globPrefix` cannot see, refused outright.
 * - A `\` before `.`, `/` or `~`: glob engines read it as the plain character, so `\.\.` is a `..`
 *   and `{\/Users\/me,x}` an absolute path that the checks below would not see.
 * - A `/` or `~` inside a `{…}`, `(…)` or `[…]` group: `{/Users/me/.ssh,x}/*` expands to an
 *   absolute (or home) path, but its first segment is a glob one, so the prefix is empty (the cwd).
 * - A segment at or after the first glob segment that is, or expands to, exactly `..`:
 *   `x*` + `/../../../Users/me/.ssh/*` or `{..,x}/{..,x}/home/.ssh/*` climbs out of the prefix after
 *   it stopped. A name merely holding `..` (Next.js `[...slug]`) is fine.
 *
 * Each group kind keeps its own depth (pre-merge review, 2026-12-05): a `]` or `)` closes only its
 * own kind, so a stray one inside a brace (`{],/Users/me/.ssh}/*`) leaves the brace open and the
 * `/` after it is still seen. An opener never closed counts as open to the end (fail closed).
 * Both checks run under both readings (see `Reading`), so a closer hidden in a class
 * (`{[}],/Users/me/.ssh}/*`, `@([)]|/abs)/*`) does not end its group either.
 *
 * Character classes and wildcards are not expanded: `[.][.]`, `?.` or `*` match names the engine
 * lists while it walks the tree, and no glob engine lists `..` (readdir does not return it), so a
 * matcher never climbs. Only literal text climbs, which is why braces and extglob alternatives
 * (expanded to literal text before matching) are checked above and classes are not.
 */
/** A group closer → its opener. */
const GROUP_OPENER: ReadonlyMap<string, string> = new Map([
  ["}", "{"],
  [")", "("],
  ["]", "["],
]);
const GROUP_OPEN: ReadonlySet<string> = new Set(GROUP_OPENER.values());
const ESCAPE_REFUSED = new Set([".", SEP, "~"]);
/** A `/` or `~` inside an open group under `reading` (a class is a group only in "plain"). */
const slashInGroup = (pattern: string, reading: Reading): boolean => {
  const mask = syntaxMask(pattern, reading);
  const depth = new Map([...GROUP_OPEN].map((open) => [open, 0]));
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i] as string;
    if (!mask[i]) continue;
    const opener = GROUP_OPENER.get(c);
    if (GROUP_OPEN.has(c)) depth.set(c, (depth.get(c) ?? 0) + 1);
    else if (opener !== undefined) depth.set(opener, Math.max(0, (depth.get(opener) ?? 0) - 1));
    else if ((c === SEP || c === "~") && [...depth.values()].some((d) => d > 0)) return true;
  }
  return false;
};

/** A segment that is, or expands to, exactly `..` under `reading`. */
const climbs = (segment: string, reading: Reading): boolean => {
  // Mismatched or unclosed groups: how an engine splits them is unclear, so any `..` in such a
  // segment is refused (fail closed: `{),..}`, `@(),..)`).
  if (!groupsBalanced(segment, reading)) return segment.includes("..");
  const literal = expansions(segment, reading);
  return literal === null || literal.includes("..");
};

const globEscapes = (pattern: string): boolean => {
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] !== "\\") continue;
    if (ESCAPE_REFUSED.has(pattern[i + 1] as string)) return true;
    i++;
  }
  if (READINGS.some((reading) => slashInGroup(pattern, reading))) return true;
  const segments = pattern.split(SEP);
  const firstGlob = segments.findIndex((s) => GLOB_CHARS.test(s));
  if (firstGlob === -1) return false;
  return segments.slice(firstGlob).some((segment) => READINGS.some((reading) => climbs(segment, reading)));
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
