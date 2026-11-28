import { lstat, readFile, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { join } from "node:path";
import type { McpShareReason, Timing } from "@aftermath/contracts";
import { makeTimingRing } from "../chat/hub.js";

/*
 * The one read of `~/.claude.json` (spec §11.9, rulings 11.6.22–11.6.24). This module is the only
 * code that opens that file, and it only ever calls `lstat`, `stat` (a symlink's target) and
 * `readFile`: it never writes, renames, copies, links, locks, watches or chmods it, and makes no
 * temp file beside it.
 *
 * - Only the top-level `mcpServers` object outlives the parse; `oauthAccount`, `projects` (and the
 *   project-scoped servers inside it) and every other key are dropped with the parse at once. One
 *   `JSON.parse`, never a second pass over the rest.
 * - The kept servers are cached by the file's `(dev, ino, size, mtimeMs)`: a turn start costs one
 *   `lstat` (plus a `stat` for a symlink) while the file is unchanged, and re-parses after a
 *   change. The file's bytes are never hashed or kept. Nothing polls.
 * - No server's command, args, env, url or header value reaches a log line or an `Error.message`:
 *   logs carry a reason tag and counts only, once per state change, and never a path.
 * - Every failure means "no sharing" with one reason tag; nothing here throws, so a turn is never
 *   blocked, and there is never a fallback to another source.
 * - Two entries of one name cannot reach here: `JSON.parse` keeps the last of duplicated keys.
 */

/** Under the home dir: the default account's global Claude config. */
export const MCP_SHARE_FILE = ".claude.json";
/** Checked against `lstat`/`stat`'s size before reading (and against what was read). */
export const MCP_SHARE_FILE_MAX_BYTES = 16 * 1024 * 1024;
/** Valid servers kept per file, the first by key order; the rest are counted as dropped. */
export const MCP_SHARED_SERVERS_MAX = 64;

const MCP_SERVERS_KEY = "mcpServers";
/** Keys never copied into a map, whatever they hold (dropped and counted). */
const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const STDIO_TYPE = "stdio";
const URL_TYPES: ReadonlySet<string> = new Set(["sse", "http"]);
const ENOENT = "ENOENT";

const log = (line: string): void => console.error(`[server] accounts: ${line}`);

export type SharedServers = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

export interface SharedMcp {
  /** A null-prototype map of the valid entries, unmodified, in key order; frozen. */
  readonly servers: SharedServers;
  readonly count: number;
  readonly dropped: number;
  /** `null` when the file was read and parsed and held at least one valid server. */
  readonly reason: McpShareReason | null;
}

/** File opens (`readFile` calls), not stats; and the wall time of each `resolveSharedMcp`. */
let fileReads = 0;
const resolveTiming = makeTimingRing();

/** The `mcpShare` diagnostics counters (exposed only on the test diagnostics probe). */
export const mcpShareStats = (): { readonly fileReads: number; readonly resolveMs: Timing } => ({
  fileReads,
  resolveMs: resolveTiming.timing(),
});

const EMPTY_SERVERS: SharedServers = Object.freeze(Object.create(null) as Record<string, never>);

const none = (reason: McpShareReason, dropped = 0): SharedMcp => ({
  servers: EMPTY_SERVERS,
  count: 0,
  dropped,
  reason,
});

const errnoOf = (cause: unknown): string | undefined =>
  typeof cause === "object" && cause !== null && "code" in cause
    ? String((cause as { code: unknown }).code)
    : undefined;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isStringArray = (value: unknown): boolean =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const isStringMap = (value: unknown): boolean =>
  isPlainObject(value) && Object.values(value).every((item) => typeof item === "string");

/**
 * stdio (no `type`, or `"stdio"`): a string `command`, optional string-array `args`, optional
 * string-map `env`. `sse`/`http`: a string `url`, optional string-map `headers`. Anything else
 * (`sdk`, an unknown type, a missing `command`/`url`, a malformed field) is invalid.
 */
const isValidEntry = (entry: unknown): entry is Record<string, unknown> => {
  if (!isPlainObject(entry)) return false;
  const type = entry.type;
  if (type === undefined || type === STDIO_TYPE) {
    return (
      typeof entry.command === "string" &&
      (entry.args === undefined || isStringArray(entry.args)) &&
      (entry.env === undefined || isStringMap(entry.env))
    );
  }
  if (typeof type === "string" && URL_TYPES.has(type)) {
    return typeof entry.url === "string" && (entry.headers === undefined || isStringMap(entry.headers));
  }
  return false;
};

type StatResult =
  | { readonly kind: "file"; readonly stats: Stats }
  | { readonly kind: "fail"; readonly reason: McpShareReason };

/** `lstat` first; a symlink is followed (`stat`) only to a regular file. */
const statFile = async (path: string): Promise<StatResult> => {
  let stats: Stats;
  try {
    stats = await lstat(path);
  } catch (cause) {
    return { kind: "fail", reason: errnoOf(cause) === ENOENT ? "missing" : "unreadable" };
  }
  if (stats.isSymbolicLink()) {
    try {
      stats = await stat(path);
    } catch {
      // A dangling or looping link is not a regular file.
      return { kind: "fail", reason: "unreadable" };
    }
  }
  if (!stats.isFile()) return { kind: "fail", reason: "unreadable" };
  if (stats.size > MCP_SHARE_FILE_MAX_BYTES) return { kind: "fail", reason: "too-large" };
  return { kind: "file", stats };
};

const keyOf = (stats: Stats): string => `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}`;

type ParseResult =
  | { readonly kind: "servers"; readonly servers: Record<string, unknown> }
  | { readonly kind: "fail"; readonly reason: McpShareReason };

/**
 * Reads and parses the file, keeping only its `mcpServers` object (the rest of the parse is
 * unreachable once this returns). `EACCES`, `EISDIR` and any other read error are `unreadable`.
 */
const readMcpServers = async (path: string): Promise<ParseResult> => {
  let text: string;
  try {
    fileReads += 1;
    text = await readFile(path, "utf8");
  } catch {
    return { kind: "fail", reason: "unreadable" };
  }
  // The file may have grown between the stat and the read.
  if (text.length > MCP_SHARE_FILE_MAX_BYTES) return { kind: "fail", reason: "too-large" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "fail", reason: "invalid-json" };
  }
  if (!isPlainObject(parsed)) return { kind: "fail", reason: "not-object" };
  if (!Object.hasOwn(parsed, MCP_SERVERS_KEY)) return { kind: "fail", reason: "no-servers" };
  const servers = parsed[MCP_SERVERS_KEY];
  if (!isPlainObject(servers)) return { kind: "fail", reason: "not-object" };
  return { kind: "servers", servers };
};

/** Valid entries into a null-prototype map, the first `MCP_SHARED_SERVERS_MAX` by key order. */
const sanitize = (raw: Record<string, unknown>): SharedMcp => {
  const servers = Object.create(null) as Record<string, Readonly<Record<string, unknown>>>;
  let count = 0;
  let dropped = 0;
  for (const name of Object.keys(raw)) {
    const entry = raw[name];
    if (PROTOTYPE_KEYS.has(name) || !isValidEntry(entry) || count >= MCP_SHARED_SERVERS_MAX) {
      dropped += 1;
      continue;
    }
    servers[name] = entry;
    count += 1;
  }
  if (count === 0) return none("no-servers", dropped);
  return { servers: Object.freeze(servers), count, dropped, reason: null };
};

interface CacheEntry {
  readonly path: string;
  readonly key: string;
  readonly result: SharedMcp;
}
let cached: CacheEntry | undefined;
let lastLogged: string | undefined;

const logState = (result: SharedMcp): void => {
  const line = `mcp share ${result.reason ?? "ok"} count=${result.count} dropped=${result.dropped}`;
  if (line === lastLogged) return;
  lastLogged = line;
  log(line);
};

/**
 * The default account's user-scope MCP servers, from `<home>/.claude.json`. Never called for a
 * default-account turn (the adapter checks `configDir === null` first). Never rejects.
 */
export const resolveSharedMcp = async (home: string): Promise<SharedMcp> => {
  const started = performance.now();
  let result: SharedMcp;
  try {
    const path = join(home, MCP_SHARE_FILE);
    const found = await statFile(path);
    if (found.kind === "fail") {
      cached = undefined;
      result = none(found.reason);
    } else {
      const key = keyOf(found.stats);
      if (cached !== undefined && cached.path === path && cached.key === key) {
        result = cached.result;
      } else {
        const parsed = await readMcpServers(path);
        result = parsed.kind === "fail" ? none(parsed.reason) : sanitize(parsed.servers);
        cached = { path, key, result };
      }
    }
  } catch {
    result = none("unreadable");
  }
  resolveTiming.record(performance.now() - started);
  logState(result);
  return result;
};

interface OwnCacheEntry {
  readonly key: string;
  readonly names: ReadonlySet<string>;
}
/** Per account config dir; at most one entry per account ever created (`ACCOUNTS_MAX` live). */
const ownCache = new Map<string, OwnCacheEntry>();

/**
 * The key NAMES of an account's own `<configDir>/.claude.json` `mcpServers` (the precedence probe
 * found the SDK option beating the account's own server, so clashing shared entries are dropped
 * by name). Same rules as the shared read; no value is kept. `null` when the file is missing or
 * unusable (then nothing is filtered). Never rejects.
 */
export const ownMcpNames = async (configDir: string): Promise<ReadonlySet<string> | null> => {
  try {
    const path = join(configDir, MCP_SHARE_FILE);
    const found = await statFile(path);
    if (found.kind === "fail") {
      ownCache.delete(configDir);
      return null;
    }
    const key = keyOf(found.stats);
    const hit = ownCache.get(configDir);
    if (hit !== undefined && hit.key === key) return hit.names;
    const parsed = await readMcpServers(path);
    if (parsed.kind === "fail") {
      ownCache.delete(configDir);
      return null;
    }
    const names: ReadonlySet<string> = new Set(
      Object.keys(parsed.servers).filter((name) => !PROTOTYPE_KEYS.has(name)),
    );
    ownCache.set(configDir, { key, names });
    return names;
  } catch {
    return null;
  }
};
