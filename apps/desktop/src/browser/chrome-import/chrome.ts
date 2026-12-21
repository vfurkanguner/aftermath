import { createDecipheriv, createHash, pbkdf2, pbkdf2Sync } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { chmod, copyFile, lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/*
 * Chrome session import (card 2026-12-14), the Chrome side: read a Chrome (macOS) profile's cookie
 * database, never Chrome's own files for writing. Pure Node (no Electron), so the unit tests run it
 * on fixture profiles.
 *
 * - Profiles come from `Local State` (`profile.info_cache`): a key that is not one plain folder
 *   name (path traversal) is dropped, and so is a profile whose folder is gone (a deleted one).
 * - The cookie DB is Chromium 96+'s `<profile>/Network/Cookies`, else the old `<profile>/Cookies`.
 *   It is copied with its WAL into a private temp folder and read there; the copy is removed after.
 * - A running Chrome holds `SingletonLock` (a symlink `host-pid`): while that process lives, the
 *   import is refused and the owner is asked to quit Chrome.
 * - Values are `v10` AES-128-CBC with a key derived from the "Chrome Safe Storage" password; DB
 *   version 24+ prefixes the plain value with SHA-256 of the host, which is dropped.
 * - Partitioned (CHIPS) and expired cookies are skipped.
 *
 * Nothing here logs, stores or returns a value anywhere but to its caller.
 */

/** Chrome's own data folder on macOS. */
export const chromeUserDataDir = (home: string = os.homedir()): string => path.join(home, "Library", "Application Support", "Google", "Chrome");

export interface ChromeProfile {
  /** The profile's folder name (`Default`, `Profile 1`): the id the other calls take. */
  readonly dir: string;
  readonly name: string;
  /** The Google account signed in to that profile, when there is one. */
  readonly email: string | null;
  /** The profile picture as a `data:` URL, `null` when it has none. */
  readonly avatar: string | null;
}

export type ChromeSameSite = "unspecified" | "no_restriction" | "lax" | "strict";

export interface ChromeCookie {
  /** As stored: a leading dot for a domain cookie, none for a host-only one. */
  readonly host: string;
  readonly name: string;
  readonly value: string;
  readonly path: string;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  readonly sameSite: ChromeSameSite;
  /** Unix seconds; `null` for a session cookie. */
  readonly expires: number | null;
}

export interface ChromeSite {
  /** The site (registrable domain, near enough): `github.com`. */
  readonly site: string;
  readonly cookies: number;
}

export interface ChromeCookieRead {
  readonly cookies: ChromeCookie[];
  readonly skipped: { readonly partitioned: number; readonly expired: number; readonly unreadable: number };
}

export class ChromeImportError extends Error {
  constructor(readonly code: "no-chrome" | "no-profile" | "locked" | "no-cookies" | "bad-db" | "no-key") {
    super(code);
    this.name = "ChromeImportError";
  }
}

const AVATAR_MAX_BYTES = 512 * 1024;
const PROFILE_DIR = /^[^/\\\0]{1,255}$/;
const NAME_MAX = 200;

/** Whether `dir` names one folder right inside `root` (no `..`, no separator, no absolute path). */
export const safeProfileDir = (root: string, dir: unknown): dir is string => {
  if (typeof dir !== "string" || !PROFILE_DIR.test(dir) || dir === "." || dir === "..") return false;
  const resolved = path.resolve(root, dir);
  return path.dirname(resolved) === path.resolve(root);
};

const text = (value: unknown, max = NAME_MAX): string | null => (typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, max) : null);

/** The profiles of Chrome's `Local State`, in Chrome's own order; `no-chrome` when there is none. */
export const listChromeProfiles = (root: string): ChromeProfile[] => {
  let state: unknown;
  try {
    state = JSON.parse(readFileSync(path.join(root, "Local State"), "utf8"));
  } catch {
    throw new ChromeImportError("no-chrome");
  }
  const profile = (state as { profile?: { info_cache?: unknown; profiles_order?: unknown } } | null)?.profile;
  const cache = profile?.info_cache;
  if (typeof cache !== "object" || cache === null) return [];
  const order = Array.isArray(profile?.profiles_order) ? (profile.profiles_order as unknown[]).filter((d): d is string => typeof d === "string") : [];
  const keys = [...new Set([...order.filter((d) => Object.hasOwn(cache, d)), ...Object.keys(cache)])];
  const out: ChromeProfile[] = [];
  for (const dir of keys) {
    if (!safeProfileDir(root, dir)) continue;
    const folder = path.join(root, dir);
    if (!isDir(folder)) continue; // deleted, or never made
    const info = (cache as Record<string, unknown>)[dir] as Record<string, unknown> | null;
    out.push({
      dir,
      name: text(info?.["name"]) ?? text(info?.["gaia_name"]) ?? dir,
      email: text(info?.["user_name"]),
      avatar: avatarOf(folder),
    });
  }
  return out;
};

const isDir = (p: string): boolean => {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
};

const avatarOf = (folder: string): string | null => {
  const file = path.join(folder, "Google Profile Picture.png");
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.size > AVATAR_MAX_BYTES) return null;
    return `data:image/png;base64,${readFileSync(file).toString("base64")}`;
  } catch {
    return null;
  }
};

const avatarOfAsync = async (folder: string): Promise<string | null> => {
  const file = path.join(folder, "Google Profile Picture.png");
  try {
    const st = await lstat(file);
    if (!st.isFile() || st.size > AVATAR_MAX_BYTES) return null;
    const bytes = await readFile(file);
    return `data:image/png;base64,${bytes.toString("base64")}`;
  } catch {
    return null;
  }
};

/** Non-blocking version of `listChromeProfiles` for IPC handlers so main-thread UI never stalls on avatar PNGs. */
export const listChromeProfilesAsync = async (root: string): Promise<ChromeProfile[]> => {
  let state: unknown;
  try {
    state = JSON.parse(await readFile(path.join(root, "Local State"), "utf8"));
  } catch {
    throw new ChromeImportError("no-chrome");
  }
  const profile = (state as { profile?: { info_cache?: unknown; profiles_order?: unknown } } | null)?.profile;
  const cache = profile?.info_cache;
  if (typeof cache !== "object" || cache === null) return [];
  const order = Array.isArray(profile?.profiles_order) ? (profile.profiles_order as unknown[]).filter((d): d is string => typeof d === "string") : [];
  const keys = [...new Set([...order.filter((d) => Object.hasOwn(cache, d)), ...Object.keys(cache)])];
  const entries = await Promise.all(
    keys.map(async (dir): Promise<ChromeProfile | null> => {
      if (!safeProfileDir(root, dir)) return null;
      const folder = path.join(root, dir);
      try {
        if (!(await lstat(folder)).isDirectory()) return null;
      } catch {
        return null;
      }
      const info = (cache as Record<string, unknown>)[dir] as Record<string, unknown> | null;
      return {
        dir,
        name: text(info?.["name"]) ?? text(info?.["gaia_name"]) ?? dir,
        email: text(info?.["user_name"]),
        avatar: await avatarOfAsync(folder),
      };
    }),
  );
  return entries.filter((p): p is ChromeProfile => p !== null);
};

/** The profile's cookie DB: `Network/Cookies` (Chromium 96+), else the old `Cookies`; `null` for none. */
export const cookieDbPath = (root: string, dir: string): string | null => {
  if (!safeProfileDir(root, dir)) return null;
  for (const rel of [["Network", "Cookies"], ["Cookies"]]) {
    const p = path.join(root, dir, ...rel);
    try {
      if (statSync(p).isFile()) return p;
    } catch {
      // try the next
    }
  }
  return null;
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Whether a running Chrome holds its data folder (`SingletonLock` → `host-pid`, that pid alive). */
export const chromeRunning = (root: string): boolean => {
  const lock = path.join(root, "SingletonLock");
  let target: string;
  try {
    target = readlinkSync(lock);
  } catch {
    return existsSync(lock); // a plain file (not a symlink): treat as held
  }
  const pid = Number(target.slice(target.lastIndexOf("-") + 1));
  return Number.isInteger(pid) && pid > 0 ? alive(pid) : true;
};

/** The AES key Chrome derives from its "Chrome Safe Storage" password. */
export const chromeKey = (password: string): Buffer => pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");

/** Async PBKDF2 key derivation on libuv's worker pool so Electron's main thread stays responsive. */
export const chromeKeyAsync = (password: string): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    pbkdf2(password, "saltysalt", 1003, 16, "sha1", (err, derived) => {
      if (err) reject(err);
      else resolve(derived);
    });
  });

const IV = Buffer.alloc(16, 0x20);
const HASH_BYTES = 32;

/** One `encrypted_value`, opened; `null` when it does not open with `key`. */
export const decryptValue = (blob: Uint8Array, host: string, key: Buffer, hostHashCache?: Map<string, Buffer>): string | null => {
  const buf = Buffer.from(blob);
  const prefix = buf.subarray(0, 3).toString("latin1");
  if (prefix !== "v10" && prefix !== "v11") return null;
  let plain: Buffer;
  try {
    const d = createDecipheriv("aes-128-cbc", key, IV);
    plain = Buffer.concat([d.update(buf.subarray(3)), d.final()]);
  } catch {
    return null;
  }
  // DB version 24+: SHA-256(host_key) first.
  if (plain.length >= HASH_BYTES) {
    let expected = hostHashCache?.get(host);
    if (expected === undefined) {
      expected = createHash("sha256").update(host).digest();
      hostHashCache?.set(host, expected);
    }
    if (plain.subarray(0, HASH_BYTES).equals(expected)) {
      plain = plain.subarray(HASH_BYTES);
    }
  }
  return plain.toString("utf8");
};

/** Chrome's time (µs since 1601-01-01) as Unix seconds. */
export const chromeTimeToUnix = (us: number | bigint): number => Number(BigInt(us) / 1_000_000n) - 11_644_473_600;

const SAME_SITE: Record<number, ChromeSameSite> = { [-1]: "unspecified", 0: "no_restriction", 1: "lax", 2: "strict" };

/** Second-level labels under which a site is one label deeper (`example.co.uk`). */
const SECOND_LEVEL = new Set(["co", "com", "org", "net", "ac", "gov", "edu", "ne", "or", "go"]);

/** The site a cookie host belongs to: its last two labels (three under `co.uk`-style suffixes). */
export const siteOf = (host: string): string => {
  const h = host.replace(/^\./, "").toLowerCase();
  if (/^\d+(\.\d+){3}$/.test(h) || !h.includes(".")) return h;
  const labels = h.split(".");
  const n = labels.length >= 3 && labels.at(-1)!.length === 2 && SECOND_LEVEL.has(labels.at(-2)!) ? 3 : 2;
  return labels.slice(-n).join(".");
};

interface SqliteDb {
  prepare(sql: string): { all(...params: unknown[]): Record<string, unknown>[] };
  close(): void;
}

const openDb = async (file: string): Promise<SqliteDb> => {
  const { DatabaseSync } = (await import("node:sqlite")) as unknown as { DatabaseSync: new (p: string, o?: object) => SqliteDb };
  return new DatabaseSync(file, { readBigInts: true });
};

/** The profile's cookie DB path once Chrome, the profile and the lock check out; throws why not. */
export const checkChromeProfile = (root: string, dir: string): string => {
  if (!existsSync(path.join(root, "Local State"))) throw new ChromeImportError("no-chrome");
  if (!safeProfileDir(root, dir) || !isDir(path.join(root, dir))) throw new ChromeImportError("no-profile");
  const source = cookieDbPath(root, dir);
  if (source === null) throw new ChromeImportError("no-cookies");
  if (chromeRunning(root)) throw new ChromeImportError("locked");
  return source;
};

/**
 * Runs `read` on a private copy of the profile's cookie DB (with its WAL), then removes the copy.
 * Refuses while Chrome runs.
 */
const yieldEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export const withCookieSnapshot = async <T>(root: string, dir: string, read: (db: SqliteDb) => T | Promise<T>): Promise<T> => {
  const source = checkChromeProfile(root, dir);
  const tmp = await mkdtemp(path.join(os.tmpdir(), "aftermath-chrome-"));
  try {
    await chmod(tmp, 0o700);
    const copy = path.join(tmp, "Cookies");
    await copyFile(source, copy);
    await Promise.all(
      (["-wal", "-journal"] as const).map(async (suffix) => {
        if (existsSync(source + suffix)) await copyFile(source + suffix, copy + suffix);
      }),
    );
    let db: SqliteDb;
    try {
      db = await openDb(copy);
    } catch {
      throw new ChromeImportError("bad-db");
    }
    try {
      return await read(db);
    } catch (error) {
      if (error instanceof ChromeImportError) throw error;
      throw new ChromeImportError("bad-db");
    } finally {
      db.close();
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
};

const columns = (db: SqliteDb): Set<string> => new Set(db.prepare("PRAGMA table_info(cookies)").all().map((r) => String(r["name"])));

/** The sites of a profile with their cookie counts, most cookies first. No values are read (no key needed). */
export const listChromeSites = (root: string, dir: string): Promise<ChromeSite[]> =>
  withCookieSnapshot(root, dir, (db) => {
    const counts = new Map<string, number>();
    for (const row of db.prepare("SELECT host_key, COUNT(*) AS n FROM cookies GROUP BY host_key").all()) {
      const site = siteOf(String(row["host_key"]));
      counts.set(site, (counts.get(site) ?? 0) + Number(row["n"]));
    }
    return [...counts].map(([site, cookies]) => ({ site, cookies })).sort((a, b) => b.cookies - a.cookies || a.site.localeCompare(b.site));
  });

/**
 * The profile's cookies of `sites` (`null`: every site), opened with `key`. Partitioned and expired
 * ones are skipped and counted, as are values that do not open.
 */
export const readChromeCookies = (
  root: string,
  dir: string,
  key: Buffer,
  sites: ReadonlySet<string> | null,
  now: number = Date.now() / 1000,
): Promise<ChromeCookieRead> =>
  withCookieSnapshot(root, dir, async (db) => {
    const cols = columns(db);
    const partitionCol = cols.has("top_frame_site_key") ? ", top_frame_site_key" : "";
    const persistentCol = cols.has("has_expires") ? "has_expires" : cols.has("is_persistent") ? "is_persistent" : "1";
    const sameSiteCol = cols.has("samesite") ? "samesite" : "-1";
    const rows = db
      .prepare(
        `SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, ${sameSiteCol} AS samesite, ${persistentCol} AS persistent${partitionCol} FROM cookies`,
      )
      .all();
    const cookies: ChromeCookie[] = [];
    const skipped = { partitioned: 0, expired: 0, unreadable: 0 };
    const hostHashCache = new Map<string, Buffer>();
    for (let i = 0; i < rows.length; i++) {
      if (i > 0 && (i & 127) === 0) await yieldEventLoop();
      const row = rows[i]!;
      const host = String(row["host_key"]);
      if (sites !== null && !sites.has(siteOf(host))) continue;
      if (typeof row["top_frame_site_key"] === "string" && row["top_frame_site_key"] !== "") {
        skipped.partitioned++;
        continue;
      }
      const persistent = Number(row["persistent"]) !== 0;
      const expires = persistent ? chromeTimeToUnix(row["expires_utc"] as bigint) : null;
      if (expires !== null && expires <= now) {
        skipped.expired++;
        continue;
      }
      const plain = typeof row["value"] === "string" ? row["value"] : "";
      const blob = row["encrypted_value"];
      const value = plain !== "" ? plain : blob instanceof Uint8Array && blob.length > 0 ? decryptValue(blob, host, key, hostHashCache) : "";
      if (value === null) {
        skipped.unreadable++;
        continue;
      }
      cookies.push({
        host,
        name: String(row["name"]),
        value,
        path: typeof row["path"] === "string" && row["path"] !== "" ? row["path"] : "/",
        secure: Number(row["is_secure"]) !== 0,
        httpOnly: Number(row["is_httponly"]) !== 0,
        sameSite: SAME_SITE[Number(row["samesite"])] ?? "unspecified",
        expires,
      });
    }
    return { cookies, skipped };
  });
