import { createCipheriv, createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import {
  ChromeImportError,
  chromeKey,
  chromeRunning,
  cookieDbPath,
  listChromeProfiles,
  listChromeSites,
  readChromeCookies,
  safeProfileDir,
  siteOf,
} from "./chrome.js";

/*
 * Chrome session import: fixture Chrome profiles (a `Local State`, cookie DBs at the new and old
 * paths, `v10` values sealed with an injected key: no Keychain), read as the import reads them.
 */

const PASSWORD = "test-safe-storage-password";
const KEY = chromeKey(PASSWORD);
const NOW = 1_800_000_000; // unix s
const toChrome = (unix: number): bigint => (BigInt(unix) + 11_644_473_600n) * 1_000_000n;

const seal = (value: string, host: string, withHash: boolean): Buffer => {
  const c = createCipheriv("aes-128-cbc", KEY, Buffer.alloc(16, 0x20));
  const plain = withHash ? Buffer.concat([createHash("sha256").update(host).digest(), Buffer.from(value)]) : Buffer.from(value);
  return Buffer.concat([Buffer.from("v10"), c.update(plain), c.final()]);
};

interface Row {
  host: string;
  name: string;
  value: string;
  expires?: number | null;
  partition?: string;
  sameSite?: number;
  secure?: boolean;
  httpOnly?: boolean;
}

let root: string;
/** This test's own `TMPDIR`: other runs on this Mac take their snapshots in the shared one meanwhile. */
let tmp: string;
const sharedTmp = process.env["TMPDIR"];

const tmpEntries = (): string[] => readdirSync(tmp);

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "chrome-fixture-"));
  tmp = mkdtempSync(path.join(os.tmpdir(), "chrome-tmp-"));
  process.env["TMPDIR"] = tmp;
});
afterEach(() => {
  if (sharedTmp === undefined) delete process.env["TMPDIR"];
  else process.env["TMPDIR"] = sharedTmp;
  rmSync(root, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

const localState = (cache: Record<string, unknown>, order?: string[]): void =>
  writeFileSync(path.join(root, "Local State"), JSON.stringify({ profile: { info_cache: cache, ...(order ? { profiles_order: order } : {}) } }));

const cookieDb = (dir: string, rows: Row[], opts: { old?: boolean; withHash?: boolean; partitionColumn?: boolean } = {}): string => {
  const folder = opts.old ? path.join(root, dir) : path.join(root, dir, "Network");
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, "Cookies");
  const db = new DatabaseSync(file);
  const partition = opts.partitionColumn === false ? "" : ", top_frame_site_key TEXT NOT NULL DEFAULT ''";
  db.exec(
    `CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, has_expires INTEGER${partition})`,
  );
  const insert = db.prepare(
    `INSERT INTO cookies (host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite, has_expires${opts.partitionColumn === false ? "" : ", top_frame_site_key"}) VALUES (?, ?, '', ?, '/', ?, ?, ?, ?, ?${opts.partitionColumn === false ? "" : ", ?"})`,
  );
  for (const r of rows) {
    const expires = r.expires === undefined ? NOW + 3600 : r.expires;
    const args: (string | number | bigint | Buffer)[] = [
      r.host,
      r.name,
      seal(r.value, r.host, opts.withHash ?? true),
      expires === null ? 0n : toChrome(expires),
      r.secure === false ? 0 : 1,
      r.httpOnly ? 1 : 0,
      r.sameSite ?? 1,
      expires === null ? 0 : 1,
    ];
    if (opts.partitionColumn !== false) args.push(r.partition ?? "");
    insert.run(...args);
  }
  db.close();
  return file;
};

test("lists Local State's profiles in Chrome's order, dropping traversal keys and deleted profiles", () => {
  mkdirSync(path.join(root, "Default"));
  mkdirSync(path.join(root, "Profile 1"));
  writeFileSync(path.join(root, "Profile 1", "Google Profile Picture.png"), Buffer.from([0x89, 0x50]));
  localState(
    {
      Default: { name: "Personal", user_name: "me@example.com" },
      "Profile 1": { name: "Work" },
      "Profile 9": { name: "Deleted" },
      "../escape": { name: "Evil" },
      "/abs": { name: "Abs" },
    },
    ["Profile 1", "Default"],
  );
  const profiles = listChromeProfiles(root);
  expect(profiles.map((p) => p.dir)).toEqual(["Profile 1", "Default"]);
  expect(profiles[1]).toMatchObject({ name: "Personal", email: "me@example.com", avatar: null });
  expect(profiles[0]!.avatar).toMatch(/^data:image\/png;base64,/);
});

test("no Local State: no-chrome", () => {
  expect(() => listChromeProfiles(root)).toThrow(ChromeImportError);
});

test("safeProfileDir refuses path traversal", () => {
  expect(safeProfileDir(root, "Default")).toBe(true);
  for (const bad of ["..", ".", "../x", "a/b", "/etc", "", 3]) expect(safeProfileDir(root, bad)).toBe(false);
});

test("reads v10 values at the new path (DB 24+ hash prefix), skipping partitioned and expired cookies", async () => {
  localState({ Default: { name: "Me" } });
  cookieDb("Default", [
    { host: ".github.com", name: "user_session", value: "abc", httpOnly: true, sameSite: 1 },
    { host: "github.com", name: "__Host-x", value: "host-only", sameSite: 2 },
    { host: ".example.com", name: "chips", value: "p", partition: "https://top.test" },
    { host: ".example.com", name: "old", value: "gone", expires: NOW - 10 },
    { host: ".example.com", name: "sess", value: "s", expires: null, sameSite: 0 },
  ]);
  const read = await readChromeCookies(root, "Default", KEY, null, NOW);
  expect(read.skipped).toEqual({ partitioned: 1, expired: 1, unreadable: 0 });
  expect(read.cookies).toHaveLength(3);
  expect(read.cookies[0]).toEqual({
    host: ".github.com",
    name: "user_session",
    value: "abc",
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "lax",
    expires: NOW + 3600,
  });
  expect(read.cookies[1]).toMatchObject({ host: "github.com", value: "host-only", sameSite: "strict" });
  expect(read.cookies[2]).toMatchObject({ name: "sess", expires: null, sameSite: "no_restriction" });
  expect(tmpEntries()).toEqual([]); // the snapshot is gone
});

test("reads the old path (pre-96 Cookies, no hash prefix, no partition column) and filters by site", async () => {
  localState({ Default: {} });
  const file = cookieDb(
    "Default",
    [
      { host: ".vercel.com", name: "a", value: "1" },
      { host: "app.linear.app", name: "b", value: "2" },
    ],
    { old: true, withHash: false, partitionColumn: false },
  );
  expect(cookieDbPath(root, "Default")).toBe(file);
  const read = await readChromeCookies(root, "Default", KEY, new Set(["linear.app"]), NOW);
  expect(read.cookies.map((c) => [c.name, c.value])).toEqual([["b", "2"]]);
});

test("a wrong key leaves values unreadable, never garbled", async () => {
  localState({ Default: {} });
  cookieDb("Default", [{ host: ".github.com", name: "a", value: "secret" }]);
  const read = await readChromeCookies(root, "Default", chromeKey("wrong"), null, NOW);
  expect(read.cookies).toEqual([]);
  expect(read.skipped.unreadable).toBe(1);
});

test("lists sites with cookie counts, no key needed", async () => {
  localState({ Default: {} });
  cookieDb("Default", [
    { host: ".github.com", name: "a", value: "1" },
    { host: "gist.github.com", name: "b", value: "2" },
    { host: ".bbc.co.uk", name: "c", value: "3" },
  ]);
  expect(await listChromeSites(root, "Default")).toEqual([
    { site: "github.com", cookies: 2 },
    { site: "bbc.co.uk", cookies: 1 },
  ]);
});

test("a running Chrome (live SingletonLock) is refused as locked; a stale lock is not", async () => {
  localState({ Default: {} });
  cookieDb("Default", [{ host: ".github.com", name: "a", value: "1" }]);
  symlinkSync(`myhost-${process.pid}`, path.join(root, "SingletonLock"));
  expect(chromeRunning(root)).toBe(true);
  await expect(readChromeCookies(root, "Default", KEY, null, NOW)).rejects.toMatchObject({ code: "locked" });
  rmSync(path.join(root, "SingletonLock"));
  symlinkSync("myhost-999999999", path.join(root, "SingletonLock"));
  expect(chromeRunning(root)).toBe(false);
});

test("an unknown or traversal profile is refused", async () => {
  localState({ Default: {} });
  await expect(readChromeCookies(root, "../x", KEY, null, NOW)).rejects.toMatchObject({ code: "no-profile" });
  mkdirSync(path.join(root, "Empty"));
  await expect(readChromeCookies(root, "Empty", KEY, null, NOW)).rejects.toMatchObject({ code: "no-cookies" });
  expect(existsSync(path.join(root, "x"))).toBe(false);
});

test("siteOf", () => {
  expect(siteOf(".github.com")).toBe("github.com");
  expect(siteOf("a.b.vercel.app")).toBe("vercel.app");
  expect(siteOf("www.bbc.co.uk")).toBe("bbc.co.uk");
  expect(siteOf("localhost")).toBe("localhost");
  expect(siteOf("127.0.0.1")).toBe("127.0.0.1");
});
