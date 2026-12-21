import { createCipheriv, createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Session } from "electron";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { chromeKey } from "./chrome.js";
import { ChromeImporter, cookieDetails, KeychainDenied, MANIFEST_FILE, SESSION_COOKIE_TTL_S } from "./sessions.js";

/*
 * Chrome session import, the partition side: cookies go into each chosen project's session with
 * their flags; the manifest keeps names and URLs only (never a value); Remove takes exactly those
 * out; a refresh replaces the earlier import; the Keychain is never asked for a locked Chrome.
 */

const PASSWORD = "pw";
const FUTURE = Math.floor(Date.now() / 1000) + 86_400;

class FakeCookies {
  readonly jar = new Map<string, Electron.CookiesSetDetails>();
  async set(d: Electron.CookiesSetDetails): Promise<void> {
    if (d.sameSite === "no_restriction" && d.secure !== true) throw new Error("refused");
    this.jar.set(`${d.url}\n${d.name}`, d);
  }
  async remove(url: string, name: string): Promise<void> {
    this.jar.delete(`${url}\n${name}`);
  }
  async flushStore(): Promise<void> {}
}

let root: string;
let data: string;
let sessions: Map<string, FakeCookies>;
let asked: number;

const importer = (password: () => Promise<string> = async () => PASSWORD): ChromeImporter =>
  new ChromeImporter({
    dataDir: data,
    chromeDir: () => root,
    password: () => {
      asked++;
      return password();
    },
    sessionOf: (id) => {
      if (!sessions.has(id)) sessions.set(id, new FakeCookies());
      return { cookies: sessions.get(id) } as unknown as Session;
    },
  });

const seal = (value: string, host: string): Buffer => {
  const c = createCipheriv("aes-128-cbc", chromeKey(PASSWORD), Buffer.alloc(16, 0x20));
  return Buffer.concat([Buffer.from("v10"), c.update(Buffer.concat([createHash("sha256").update(host).digest(), Buffer.from(value)])), c.final()]);
};

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "chrome-fixture-"));
  data = mkdtempSync(path.join(os.tmpdir(), "aftermath-data-"));
  sessions = new Map();
  asked = 0;
  writeFileSync(path.join(root, "Local State"), JSON.stringify({ profile: { info_cache: { Default: { name: "Me" } } } }));
  mkdirSync(path.join(root, "Default", "Network"), { recursive: true });
  const db = new DatabaseSync(path.join(root, "Default", "Network", "Cookies"));
  db.exec(
    "CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, has_expires INTEGER, top_frame_site_key TEXT)",
  );
  const ins = db.prepare("INSERT INTO cookies VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, 1, '')");
  const exp = (BigInt(FUTURE) + 11_644_473_600n) * 1_000_000n;
  ins.run(".github.com", "user_session", seal("gh-secret", ".github.com"), "/", exp, 1, 1, 1);
  ins.run("localhost", "sid", seal("local-secret", "localhost"), "/app", exp, 0, 0, 1);
  ins.run(".bad.test", "x", seal("v", ".bad.test"), "/", exp, 0, 0, 0); // no_restriction without secure: refused by the jar
  db.close();
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
});

test("cookieDetails keeps the flags; a host-only cookie names no domain", () => {
  expect(cookieDetails({ host: ".github.com", name: "a", value: "v", path: "/", secure: true, httpOnly: true, sameSite: "lax", expires: 5 })).toEqual({
    url: "https://github.com/",
    name: "a",
    value: "v",
    domain: ".github.com",
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "lax",
    expirationDate: 5,
  });
  const hostOnly = cookieDetails({ host: "localhost", name: "b", value: "v", path: "/app", secure: false, httpOnly: false, sameSite: "strict", expires: null }, 1_000);
  expect(hostOnly).not.toHaveProperty("domain");
  // Chrome keeps a session cookie across restarts (session restore): it outlives Aftermath's quit too.
  expect(hostOnly.expirationDate).toBe(1_000 + SESSION_COOKIE_TTL_S);
  expect(hostOnly.url).toBe("http://localhost/app");
});

test("imports into every chosen project, keeps no value on disk, and Remove takes them out", async () => {
  const imp = importer();
  const r = await imp.run("Default", "Me", null, ["p1", "p2"]);
  expect(r).toMatchObject({ ok: true, imported: 2, skipped: { refused: 1, partitioned: 0, expired: 0, unreadable: 0 } });
  for (const id of ["p1", "p2"]) {
    const jar = sessions.get(id)!.jar;
    expect(jar.get("https://github.com/\nuser_session")).toMatchObject({ value: "gh-secret", httpOnly: true, secure: true, domain: ".github.com" });
    expect(jar.get("http://localhost/app\nsid")?.value).toBe("local-secret");
  }
  const manifest = readFileSync(path.join(data, MANIFEST_FILE), "utf8");
  expect(manifest).not.toContain("gh-secret");
  expect(manifest).not.toContain("local-secret");
  expect(imp.status()).toMatchObject({ projects: ["p1", "p2"], lastImport: { profileDir: "Default", profileName: "Me", sites: null, cookies: 2 } });

  sessions.get("p1")!.jar.set("https://own.test/\nmine", { url: "https://own.test/", name: "mine", value: "own" });
  await imp.remove();
  expect([...sessions.get("p1")!.jar.keys()]).toEqual(["https://own.test/\nmine"]); // the owner's own login stays
  expect(sessions.get("p2")!.jar.size).toBe(0);
  expect(imp.status()).toEqual({ lastImport: null, projects: [] });
});

test("a refresh into fewer projects or sites replaces the earlier import", async () => {
  const imp = importer();
  await imp.run("Default", "Me", null, ["p1", "p2"]);
  const r = await imp.run("Default", "Me", ["github.com"], ["p1"]);
  expect(r).toMatchObject({ ok: true, imported: 1 });
  expect([...sessions.get("p1")!.jar.keys()]).toEqual(["https://github.com/\nuser_session"]);
  expect(sessions.get("p2")!.jar.size).toBe(0);
});

test("a running Chrome is refused before the Keychain is asked", async () => {
  symlinkSync(`host-${process.pid}`, path.join(root, "SingletonLock"));
  expect(await importer().run("Default", "Me", null, ["p1"])).toEqual({ ok: false, reason: "locked" });
  expect(asked).toBe(0);
});

test("a Keychain refusal and a wrong password are told apart, and nothing is written", async () => {
  expect(await importer(async () => Promise.reject(new KeychainDenied())).run("Default", "Me", null, ["p1"])).toEqual({ ok: false, reason: "keychain-denied" });
  expect(await importer(async () => "wrong").run("Default", "Me", null, ["p1"])).toEqual({ ok: false, reason: "no-key" });
  expect(sessions.get("p1")?.jar.size ?? 0).toBe(0);
});
