import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

/*
 * Sign in with Apple's client and the magic links' Cloudflare sender at rest (amendment
 * 2026-12-10): Keychain-encrypted files under `keychain/`, read back on the next launch, handed to
 * the server at start, removed by Clear; the `.p8` key and the token never appear in the clear.
 */

vi.mock("electron", () => ({ app: { isPackaged: false }, safeStorage: {} }));
vi.mock("./window.js", () => ({ e2eHidden: () => false, isAppPage: () => false }));
vi.setConfig({ testTimeout: 60_000 });

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "keychain-providers-"));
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

const apple = {
  servicesId: "com.example.aftermath.signin",
  teamId: "ABCDE12345",
  keyId: "KEY1234567",
  privateKey: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString().trim(),
  returnUrl: "https://signin.example.com/apple/callback",
};
const sender = { accountId: "0123456789abcdef0123456789abcdef", apiToken: "cf_token_secret_0123456789abcdef", from: "signin@example.com" };

test("the Apple client and the email sender survive a relaunch, reach the server, and Clear removes them", async () => {
  const first = await load();
  expect(first.launchSecrets()).not.toHaveProperty("appleClient");
  first.writeAppleClient(apple);
  first.writeEmailSender(sender);

  const next = await load();
  expect(next.readAppleClient()).toEqual(apple);
  expect(next.readEmailSender()).toEqual(sender);
  const secrets = next.launchSecrets();
  expect(secrets.appleClient).toEqual(apple);
  expect(secrets.emailSender).toEqual(sender);

  // Ciphertext only: neither the key's body nor the token is readable in the files.
  const keychain = path.join(dir, "data", "keychain");
  const keyLine = apple.privateKey.split("\n")[1]!;
  for (const name of readdirSync(keychain)) {
    const bytes = readFileSync(path.join(keychain, name)).toString("latin1");
    expect(bytes).not.toContain(keyLine);
    expect(bytes).not.toContain(sender.apiToken);
  }

  next.writeAppleClient(null);
  next.writeEmailSender(null);
  expect(readdirSync(keychain).filter((n) => n === "apple-client.bin" || n === "email-sender.bin")).toEqual([]);
  const after = await load();
  expect(after.readAppleClient()).toBeNull();
  expect(after.readEmailSender()).toBeNull();
});
