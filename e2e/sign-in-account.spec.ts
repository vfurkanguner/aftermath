// Sign-in 2 (spec 2026-12-11, "Desktop"): the desktop signs in through the auth Worker, and no
// sign-in credential is ever typed into Settings.
//
// How this can fail (written before the code):
// - Settings → Sign-in still shows a Google client, Apple, email-sender or test-mail field, or any
//   password input;
// - with no `AFTERMATH_AUTH_URL` an account button shows anyway (or passkeys stop working);
// - sign-in does not go to the Worker as the public client `aftermath-desktop` with PKCE on the
//   loopback redirect, or the session never lands;
// - the Worker refresh token lands in the data dir, a log line or the renderer instead of only the
//   Keychain (`keychain/account-token.bin`, sealed);
// - this Mac's directory row is not written when remote access is on, or survives sign-out; sign-out
//   leaves the token in the Keychain or unrevoked at the Worker.
//
// Rig: one instance on its own HOME, data dir and Keychain stand-in, the fake auth Worker
// (`helpers/fake-oidc.ts`: OIDC + refresh rotation + revocation + directory) as `AFTERMATH_AUTH_URL`,
// the system browser stood in for by the capture browser (`AFTERMATH_TEST_OPEN_EXTERNAL=capture`).
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { expect, type Locator, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { FAKE_ACCOUNTS, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { disposeInstances, type Instance, KEYCHAIN_DIR, launchInstance, openStandIn, p14, scanForSecrets, STAND_IN_KEY_FILE, UI_MS } from "./helpers/phase14";
import { accountEnv, remoteHost, signInAccount } from "./helpers/phase14-pairing";
import { openSettings } from "./helpers/phase9";
import { rawRpc } from "./helpers/observe";
import { target } from "./helpers/target";

const { screenshot, evidence, record, writeReport } = p14;
// Parallel: each test launches its own instance, issuer and browser; the afterEach disposes them.
test.describe.configure({ mode: "parallel" });
test.skip(target() === "packaged", "the packaged app ignores test switches: it would bind 0.0.0.0 and advertise the real service type");

/**
 * A password input that is a sign-in credential. An agent account's own API key (Settings →
 * Accounts, `account-api-key-input-<id>`: Codex with an API key) is not one: it belongs to that
 * account, not to signing in to Aftermath.
 */
const SIGN_IN_PASSWORD = 'input[type="password"]:not([data-testid^="account-api-key-input-"])';
/** `apps/desktop/src/keychain.ts`: the sealed account token. */
const ACCOUNT_TOKEN_FILE = "account-token.bin";
/** Testids of every credential field earlier builds had in Settings → Sign-in (none may remain). */
const CREDENTIAL_TESTIDS = [
  "google-client-id",
  "google-client-secret",
  "google-client-save",
  "google-client-clear",
  "google-client-status",
  "apple-services-id",
  "apple-team-id",
  "apple-key-id",
  "apple-private-key",
  "apple-return-url",
  "email-account-id",
  "email-api-token",
  "email-from",
  "email-test-to",
  "email-test-send",
  "allow-sign-up",
  "sign-in-google",
  "sign-in-apple",
  "sign-in-email-link",
];
const LOOPBACK = "127.0.0.1";

let live: Instance[] = [];
let issuer: FakeIssuer | undefined;
let browser: CaptureBrowser | undefined;

test.afterEach(async () => {
  const info = test.info();
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeInstances(live);
  live = [];
  await browser?.close().catch(() => undefined);
  await issuer?.close().catch(() => undefined);
  browser = undefined;
  issuer = undefined;
});
test.afterAll(() => writeReport());

const testEnv = () => ({ AFTERMATH_TEST_REMOTE_BIND: LOOPBACK, AFTERMATH_TEST_BONJOUR_TYPE: `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp` });

/**
 * Password fields that would be sign-in credentials (Google client, Apple key, email sender). An
 * agent account's own API key (Settings › Accounts, Codex: `account-api-key-input-<id>`) is that
 * agent's login, not Aftermath's sign-in, and is allowed.
 */
const SIGN_IN_SECRET_INPUTS = (panel: Locator): Locator => panel.locator('input[type="password"]:not([data-testid^="account-api-key-input-"])');

test("sign-in-account-no-credential-fields: Settings has no credential field; without a Worker no account button, passkeys stay", async () => {
  const a = await launchInstance("A", { env: testEnv() });
  live.push(a);
  const panel = await openSettings(a.page, "accounts");
  const section = panel.getByTestId("settings-sign-in");
  await expect(section.getByTestId("sign-in-account")).toBeVisible({ timeout: UI_MS });
  await expect(section.getByTestId("sign-in-passkey")).toBeVisible({ timeout: UI_MS });
  await expect(section.getByTestId("sign-in-aftermath")).toHaveCount(0);
  for (const id of CREDENTIAL_TESTIDS) await expect(panel.getByTestId(id), id).toHaveCount(0);
<<<<<<< HEAD
  await expect(panel.locator(SIGN_IN_PASSWORD)).toHaveCount(0);
=======
  await expect(SIGN_IN_SECRET_INPUTS(panel)).toHaveCount(0);
>>>>>>> 8c5945278cf95575608387b59afec077abaf1471
  await expect(panel.locator("textarea")).toHaveCount(0);
  await screenshot(a.page, "sign-in-account-no-credential-fields");
  evidence("sign-in-account-no-credential-fields", { checked: CREDENTIAL_TESTIDS, accountButton: false });
});

test("sign-in-account-round-trip: sign in through the Worker, the row is written, sign out removes it and the token", async () => {
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  const a = await launchInstance("A", { env: { ...testEnv(), ...accountEnv(issuer) } });
  live.push(a);

  // Settings: still no credential field, now with the account button.
  const panel = await openSettings(a.page, "accounts");
  for (const id of CREDENTIAL_TESTIDS) await expect(panel.getByTestId(id), id).toHaveCount(0);
<<<<<<< HEAD
  await expect(panel.locator(SIGN_IN_PASSWORD)).toHaveCount(0);
=======
  await expect(SIGN_IN_SECRET_INPUTS(panel)).toHaveCount(0);
>>>>>>> 8c5945278cf95575608387b59afec077abaf1471
  await a.page.keyboard.press("Escape");

  await signInAccount({ issuer, browser }, a, "owner");
  const reopened = await openSettings(a.page, "accounts");
  await expect(reopened.getByTestId("account-connection")).toHaveAttribute("data-connected", "true", { timeout: UI_MS });
  await screenshot(a.page, "sign-in-account-round-trip", "signed-in");
  await a.page.keyboard.press("Escape");

  // The Worker saw the public client with PKCE on the loopback redirect, and gave out a refresh token.
  const authorize = issuer.requests().filter((p) => p === "/auth" || p === "/authorize");
  expect(authorize.length, "the browser went to the Worker's authorize endpoint").toBeGreaterThan(0);
  const issued = issuer.refreshTokens();
  expect(issued.length).toBeGreaterThan(0);

  // The token is in the Keychain stand-in, sealed: the newest one the Worker issued (a rotation may follow).
  const sealed = join(a.dataDir, KEYCHAIN_DIR, ACCOUNT_TOKEN_FILE);
  await expect.poll(() => existsSync(sealed), { timeout: UI_MS }).toBe(true);
  const kept = () => (JSON.parse(openStandIn(join(a.keychainDir, STAND_IN_KEY_FILE), sealed)) as { refreshToken: string }).refreshToken;
  expect(issuer.refreshTokens()).toContain(kept());
  // Nowhere in the clear: not the data dir (database, WAL, logs, Electron profile), not the output.
  expect(scanForSecrets(a, issuer.refreshTokens())).toEqual([]);

  // Remote access on: this Mac's row lands in the account's directory, with its host id and Noise key.
  const on = await rawRpc(a.page, "SetRemoteAccess", { on: true });
  expect(on.ok, "remote access turned on").toBe(true);
  const host = await remoteHost(a.page, (h) => h.on && h.hostId !== null && h.port !== null);
  await expect.poll(() => issuer!.macs().map((m) => m.hostId), { timeout: UI_MS }).toEqual([host.hostId]);
  const row = issuer.macs()[0]!;
  expect(row.sub).toBe(FAKE_ACCOUNTS.owner.sub);
  expect(row.noisePub).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect((row.routes as string[]).some((r) => r.endsWith(`:${host.port}`))).toBe(true);
  expect(scanForSecrets(a, issuer.refreshTokens())).toEqual([]);

  // Sign out: the row goes, the token is revoked at the Worker and gone from the Keychain.
  const settings = await openSettings(a.page, "accounts");
  const tokenBefore = kept();
  await settings.getByTestId("sign-out").click();
  await expect(settings.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false", { timeout: UI_MS });
  await expect.poll(() => issuer!.macs().length, { timeout: UI_MS }).toBe(0);
  await expect.poll(() => issuer!.revoked(), { timeout: UI_MS }).toContain(tokenBefore);
  await expect.poll(() => existsSync(sealed), { timeout: UI_MS }).toBe(false);
  await expect(settings.getByTestId("sign-in-aftermath")).toBeVisible({ timeout: UI_MS });
  await screenshot(a.page, "sign-in-account-round-trip", "signed-out");
  evidence("sign-in-account-round-trip", {
    hostId: host.hostId,
    rowWritten: true,
    rowAfterSignOut: issuer.macs().length,
    revoked: issuer.revoked().length,
    keychainFileAfterSignOut: existsSync(sealed),
  });
});
