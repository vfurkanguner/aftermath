import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { DEFAULT_AUTH_URL, resolveAuthUrl } from "./auth-url.js";

/*
 * Account sign-in at rest (spec 2026-12-11): the Worker refresh token is a Keychain-encrypted file
 * under `keychain/`, read back on the next launch, handed to the server at start, removed at
 * sign-out; it never appears in the clear. The provider credentials earlier builds kept are removed
 * at launch. The auth Worker's URL: the runtime env wins over the build's.
 */

vi.mock("electron", () => ({ app: { isPackaged: false }, safeStorage: {} }));
vi.mock("./window.js", () => ({ e2eHidden: () => false, isAppPage: () => false }));
vi.setConfig({ testTimeout: 60_000 });

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "keychain-account-"));
  vi.stubEnv("AFTERMATH_TEST_KEYCHAIN", path.join(dir, "stand-in"));
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const load = async () => {
  vi.resetModules();
  const k = await import("./keychain.js");
  k.initKeychain(path.join(dir, "data"));
  return k;
};

const TOKEN = "rt-0123456789abcdef-refresh-secret";

test("the account token survives a relaunch, reaches the server, and sign-out removes it", async () => {
  const first = await load();
  expect(first.launchSecrets()).not.toHaveProperty("accountToken");
  first.writeAccountToken(TOKEN);

  const next = await load();
  expect(next.readAccountToken()).toBe(TOKEN);
  expect(next.launchSecrets().accountToken).toBe(TOKEN);

  // Ciphertext only.
  const keychain = path.join(dir, "data", "keychain");
  for (const name of readdirSync(keychain)) expect(readFileSync(path.join(keychain, name)).toString("latin1")).not.toContain(TOKEN);

  next.writeAccountToken(null);
  expect(readdirSync(keychain)).not.toContain("account-token.bin");
  expect((await load()).readAccountToken()).toBeNull();
});

test("the provider credentials of earlier builds are removed at launch", async () => {
  const keychain = path.join(dir, "data", "keychain");
  mkdirSync(keychain, { recursive: true });
  for (const name of ["google-client.bin", "apple-client.bin", "email-sender.bin"]) writeFileSync(path.join(keychain, name), "sealed");
  await load();
  expect(readdirSync(keychain).filter((n) => n.endsWith("-client.bin") || n === "email-sender.bin")).toEqual([]);
});

test("the auth Worker URL: the runtime env wins, then the build's, else auth.getaftermath.co", () => {
  expect(resolveAuthUrl({ AFTERMATH_AUTH_URL: "http://127.0.0.1:4000" }, "https://auth.example.com")).toBe("http://127.0.0.1:4000");
  expect(resolveAuthUrl({ AFTERMATH_AUTH_URL: "http://127.0.0.1:4000" }, "")).toBe("http://127.0.0.1:4000");
  expect(resolveAuthUrl({}, "https://auth.example.com")).toBe("https://auth.example.com");
  expect(resolveAuthUrl({ AFTERMATH_AUTH_URL: "  " }, "")).toBe("https://auth.getaftermath.co");
  expect(resolveAuthUrl({}, undefined)).toBe("https://auth.getaftermath.co");
  expect(DEFAULT_AUTH_URL).toBe("https://auth.getaftermath.co");
});

test("the auth Worker URL: `none` turns account sign-in off, at runtime or in the build", () => {
  expect(resolveAuthUrl({ AFTERMATH_AUTH_URL: "none" }, "https://auth.example.com")).toBeUndefined();
  expect(resolveAuthUrl({ AFTERMATH_AUTH_URL: " NONE " }, undefined)).toBeUndefined();
  expect(resolveAuthUrl({}, "none")).toBeUndefined();
  expect(resolveAuthUrl({ AFTERMATH_AUTH_URL: "http://127.0.0.1:4000" }, "none")).toBe("http://127.0.0.1:4000");
});
