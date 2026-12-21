import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";

/*
 * AFT-525: the hosts this Mac's `~/.ssh/config` names, as ssh itself would read them for listing:
 *
 * - keywords are case-insensitive, `Key value` or `Key=value`, arguments may be "quoted";
 * - `Include` (relative paths are under ~/.ssh, globs in the file name part, `~` expanded) is read
 *   in place, at most 16 deep (ssh's own limit); inside a `Host` block it applies only where that
 *   block's patterns match, inside a `Match` block it is skipped with the block;
 * - `Host` patterns with `*`, `?` or `!` are not hosts to show, but their settings still apply to the
 *   aliases they match (a `Host *` with `User deploy`);
 * - `Match` blocks are skipped (they depend on the connection; ssh still applies them when it runs);
 * - the first value obtained wins, as in ssh; `IdentityFile` adds up (the path only: never read).
 *
 * Only listing uses this. Connecting always runs `ssh <alias>`, so ssh resolves the config itself.
 */

export interface SshConfigFs {
  /** The file's text, or undefined when it cannot be read. */
  readonly read: (path: string) => string | undefined;
  /** The names in a directory (for `Include` globs); empty when it cannot be listed. */
  readonly list: (dir: string) => readonly string[];
}

export const nodeSshConfigFs: SshConfigFs = {
  read: (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  },
  list: (dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  },
};

export interface SshConfigHost {
  readonly alias: string;
  readonly hostName: string | null;
  readonly user: string | null;
  readonly port: number | null;
  readonly proxyJump: string | null;
  readonly identityFiles: readonly string[];
}

export interface SshConfigResult {
  readonly hosts: readonly SshConfigHost[];
  /** Files that exist in the chain but could not be read (the top file missing is not a problem). */
  readonly problems: readonly string[];
}

interface Block {
  readonly patterns: readonly string[];
  /** The `Host` lines of the blocks an `Include` sits in: each must match too (ssh reads it under them). */
  readonly within: ReadonlyArray<readonly string[]>;
  readonly options: ReadonlyArray<readonly [string, string]>;
}

type OpenBlock = { patterns: string[]; within: ReadonlyArray<readonly string[]>; options: Array<readonly [string, string]> };

const blockMatches = (b: Pick<Block, "patterns" | "within">, alias: string): boolean => hostMatches(b.patterns, alias) && b.within.every((w) => hostMatches(w, alias));

const MAX_INCLUDE_DEPTH = 16;
const KEPT = new Set(["hostname", "user", "port", "proxyjump", "identityfile"]);

/** Splits a line into its words, honouring double quotes (ssh's argv splitting, without escapes). */
export const sshWords = (line: string): string[] => {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  let has = false;
  for (const ch of line) {
    if (ch === '"') {
      quoted = !quoted;
      has = true;
    } else if (!quoted && (ch === " " || ch === "\t")) {
      if (has) out.push(cur);
      cur = "";
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (has) out.push(cur);
  return out;
};

/** `Key value`, `Key=value`, `Key = value`: the keyword (lower-cased) and its arguments. */
const lineOf = (raw: string): { key: string; args: string[] } | undefined => {
  const line = raw.trim();
  if (line === "" || line.startsWith("#")) return undefined;
  const m = /^([A-Za-z][A-Za-z0-9]*)\s*(?:=\s*|\s+)(.*)$/.exec(line);
  if (m === null) return /^[A-Za-z]+$/.test(line) ? { key: line.toLowerCase(), args: [] } : undefined;
  return { key: m[1]!.toLowerCase(), args: sshWords(m[2]!) };
};

/** A glob as ssh matches host patterns and file names: `*` any run, `?` one character. */
export const globMatch = (pattern: string, text: string): boolean => {
  const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");
  return re.test(text);
};

const isWildcard = (p: string): boolean => /[*?!]/.test(p);

/** ssh's rule for a `Host` line: some pattern matches and no negated one does. */
export const hostMatches = (patterns: readonly string[], alias: string): boolean => {
  let matched = false;
  for (const p of patterns) {
    if (p.startsWith("!")) {
      if (globMatch(p.slice(1), alias)) return false;
    } else if (globMatch(p, alias)) matched = true;
  }
  return matched;
};

const expandHome = (path: string, home: string): string => (path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path);

/** The files an `Include` argument names, in sorted order (ssh sorts glob results). */
const includeFiles = (arg: string, home: string, fs: SshConfigFs): string[] => {
  const expanded = expandHome(arg, home);
  const path = isAbsolute(expanded) ? expanded : join(home, ".ssh", expanded);
  const name = basename(path);
  if (!/[*?]/.test(name)) return [path];
  const dir = dirname(path);
  return fs
    .list(dir)
    .filter((n) => globMatch(name, n))
    .sort()
    .map((n) => join(dir, n));
};

/**
 * Reads the config at `path` (default `~/.ssh/config`) into blocks: the leading global options are a
 * block matching every host; `Match` blocks are dropped.
 */
const readBlocks = (path: string, home: string, fs: SshConfigFs, problems: string[], depth: number, out: Block[], within: ReadonlyArray<readonly string[]> = []): void => {
  const text = fs.read(path);
  // A missing config, or an Include whose target is missing, is fine (ssh ignores it too).
  if (text === undefined) return;
  // Settings before the first Host apply to all the including block matches (everything at the top).
  let current: OpenBlock | undefined = { patterns: ["*"], within, options: [] };
  out.push(current);
  for (const raw of text.split(/\r?\n/)) {
    const l = lineOf(raw);
    if (l === undefined) continue;
    if (l.key === "host") {
      current = { patterns: l.args, within, options: [] };
      out.push(current);
    } else if (l.key === "match") {
      current = undefined; // skipped until the next Host or Match
    } else if (l.key === "include") {
      if (depth >= MAX_INCLUDE_DEPTH) {
        problems.push(`${path}: Include nested too deeply`);
        continue;
      }
      // Inside a skipped Match block the included files are skipped too (we cannot tell when it applies).
      if (current === undefined) continue;
      // ssh reads the files under the including block: its Host line must match as well, for the
      // file's leading settings and for its own Host blocks. Settings of the including block continue after.
      const resume: OpenBlock = current;
      const inner = resume.patterns.length === 1 && resume.patterns[0] === "*" ? resume.within : [...resume.within, resume.patterns];
      for (const arg of l.args) for (const file of includeFiles(arg, home, fs)) readBlocks(file, home, fs, problems, depth + 1, out, inner);
      current = { patterns: resume.patterns, within: resume.within, options: [] };
      out.push(current);
    } else if (current !== undefined && KEPT.has(l.key) && l.args.length > 0) {
      current.options.push([l.key, l.args.join(" ")]);
    }
  }
};

export const parseSshConfig = (opts: { readonly path?: string; readonly home?: string; readonly fs?: SshConfigFs } = {}): SshConfigResult => {
  const home = opts.home ?? homedir();
  const fs = opts.fs ?? nodeSshConfigFs;
  const problems: string[] = [];
  const blocks: Block[] = [];
  readBlocks(opts.path ?? join(home, ".ssh", "config"), home, fs, problems, 0, blocks);
  const aliases: string[] = [];
  // A Host inside an Include under `Host work` is reachable by name only where `work` matches it too.
  for (const b of blocks) for (const p of b.patterns) if (!isWildcard(p) && !aliases.includes(p) && blockMatches(b, p)) aliases.push(p);
  const hosts = aliases.map((alias): SshConfigHost => {
    const first = new Map<string, string>();
    const identityFiles: string[] = [];
    for (const b of blocks) {
      if (!blockMatches(b, alias)) continue;
      for (const [k, v] of b.options) {
        if (k === "identityfile") {
          if (!identityFiles.includes(v)) identityFiles.push(v);
        } else if (!first.has(k)) first.set(k, v);
      }
    }
    const port = first.has("port") ? Number(first.get("port")) : null;
    const proxyJump = first.get("proxyjump") ?? null;
    return {
      alias,
      hostName: first.get("hostname") ?? null,
      user: first.get("user") ?? null,
      port: port !== null && Number.isInteger(port) && port > 0 && port <= 65535 ? port : null,
      proxyJump: proxyJump === null || proxyJump.toLowerCase() === "none" ? null : proxyJump,
      identityFiles,
    };
  });
  return { hosts, problems };
};

// ---------------------------------------------------------------- known_hosts

export interface KnownHostsResult {
  /** Plain host names (`[host]:port` keeps its port), in file order, without duplicates. */
  readonly names: readonly { readonly host: string; readonly port: number | null }[];
  /** Lines whose names are hashed (`|1|…`): they cannot be listed. */
  readonly hashed: number;
}

/**
 * The names in a known_hosts file: the first field of each line (comma-separated names), skipping
 * `@revoked` lines, wildcard patterns and IP addresses (an alias is more useful, and the same host is
 * usually also listed by name). `@cert-authority` lines name patterns, not hosts: skipped.
 */
export const parseKnownHosts = (text: string): KnownHostsResult => {
  const names: Array<{ host: string; port: number | null }> = [];
  let hashed = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("@")) continue;
    const field = line.split(/\s+/)[0] ?? "";
    if (field.startsWith("|")) {
      hashed++;
      continue;
    }
    for (const name of field.split(",")) {
      if (name === "" || isWildcard(name)) continue;
      const bracket = /^\[([^\]]+)\]:(\d+)$/.exec(name);
      const host = bracket === null ? name : bracket[1]!;
      const port = bracket === null ? null : Number(bracket[2]);
      if (/^[\d.]+$/.test(host) || host.includes(":")) continue; // IPv4 / IPv6
      if (!names.some((n) => n.host === host && n.port === port)) names.push({ host, port });
    }
  }
  return { names, hashed };
};
