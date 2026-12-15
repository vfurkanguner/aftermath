// Phase 14 (remote access), Task 1: secrets at rest. The desktop main holds a 32-byte data key and
// (signed in) the auth Worker's refresh token in the Keychain (Electron `safeStorage`), as
// ciphertext files under `<dataDir>/keychain/` (`account-token.bin` is sealed JSON
// `{ refreshToken }`, spec 2026-12-11); the files of retired credentials (the old Google and
// Apple clients, the email sender: `RETIRED_FILES`) are deleted at launch. Tests never reach the real
// Keychain: `AFTERMATH_TEST_KEYCHAIN` points the main at a file-backed stand-in, and a main-process
// probe refuses and counts any real call.
//
// How this can fail (written before the code):
// - a Worker token lands in plain text somewhere on disk: the database (or its WAL), a log, a
//   settings row, the Electron profile (Local Storage, a form cache), the stand-in dir;
// - a token reaches stdout/stderr (a logged config message, an error naming it);
// - the Keychain file holds the token readable (the "encryption" is an encoding);
// - the data key changes on every launch (every sealed value would then be lost);
// - `window.aftermath` gains a key (the renderer's surface widens beyond `serverUrl` and `token`);
// - a retired credential file (an old Google client, Apple key or email sender) survives a launch;
// - with the stand-in set, some path still calls the real `safeStorage` (the owner's Keychain is
//   touched, and an unsigned build may even raise a Keychain prompt);
// - a Keychain Deny or a locked Keychain makes the app give the data key up (moved aside, a new one
//   made), so everything it sealed is lost for good; or a corrupt key file bricks every launch;
// - a file read error (EACCES, EIO) or a Keychain that fails once and then works is taken as a
//   corrupt key, and the key is replaced;
// - the packaged probe (every phase-8/9 probe launch) reaches the real Keychain because its shim's
//   `safeStorage` is not the one the app's main resolves.
//
// Each test runs its instance on a fresh scratch HOME, data dir and stand-in dir, window hidden.
// Evidence holds file names, sizes, counts and booleans only: never the secret or the token.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { closeSettings, openSettings, rpcDetailed } from "./helpers/phase9";
import {
  ACCOUNT_TOKEN_FILE,
  BOOT_FAILED_TITLE,
  DATA_KEY_BYTES,
  DATA_KEY_FILE,
  DB_FILE,
  disposeInstances,
  type Instance,
  KEYCHAIN_DIR,
  KEYCHAIN_UNAVAILABLE,
  launchInstance,
  openStandIn,
  PROBE_KEYCHAIN_DIR,
  p14,
  relaunchInstance,
  SAFE_STORAGE_CALLS_GLOBAL,
  SAFE_STORAGE_MARK_GLOBAL,
  SAFE_STORAGE_PROBE,
  scanForSecrets,
  STAND_IN_KEY_FILE,
  STAND_IN_REFUSE_FILE,
  STAND_IN_REFUSE_ONCE_FILE,
  KEYCHAIN_READ_FAILED,
  UI_MS,
} from "./helpers/phase14";
import { launchApp, makeTempHome, removeTempRoot } from "./helpers/launch";
import { target } from "./helpers/target";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { captureBrowser, type CaptureBrowser, type VirtualCredential } from "./helpers/auth-browser";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { FAKE_ACCOUNTS, type FakeAccountName, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { signInAccount } from "./helpers/phase14-pairing";
import { openBoardViaKey } from "./helpers/board";
import { send } from "./helpers/project";
import { openTerminalViaKey, run, waitForLine } from "./helpers/terminal";

const { screenshot, evidence, record, writeReport } = p14;
const SECTION_TITLE = "Sign-in";
/** `apps/desktop/src/keychain.ts` `RETIRED_FILES`: deleted at launch. */
const RETIRED_KEYCHAIN_FILES = [...["apple", "google"].map((p) => `${p}-client.bin`), "email-sender.bin"];

let live: Instance[] = [];
const track = (inst: Instance): Instance => {
  live.push(inst);
  return inst;
};

// Parallel: every test launches its own instances (and issuer and browser), and the afterEach
// disposes them, so no test reads what another left. (Serial stopped at the first failure and hid
// the tests after it.)
test.describe.configure({ mode: "parallel" });

test.afterEach(async () => {
  const info = test.info();
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeInstances(live);
  live = [];
});

test.afterAll(() => writeReport());

const signInSection = async (page: Page): Promise<Locator> => {
  const panel = await openSettings(page, "accounts");
  const section = panel.getByTestId("settings-sign-in");
  await expect(section).toBeVisible({ timeout: UI_MS });
  await expect(section.getByRole("heading", { name: SECTION_TITLE })).toBeVisible();
  // UI 13: the section also points to this Mac's devices (the Remote access tab).
  await expect(section.getByTestId("sign-in-devices")).toBeVisible();
  return section;
};

const keychainFiles = (inst: Instance): { name: string; bytes: number }[] => {
  const dir = join(inst.dataDir, KEYCHAIN_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .map((name) => ({ name, bytes: statSync(join(dir, name)).size }));
};

const rendererSurface = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as { aftermath?: object; aftermathShell?: object };
    return {
      aftermath: Object.keys(w.aftermath ?? {}).sort(),
      shell: Object.keys(w.aftermathShell ?? {}).sort(),
    };
  });

// Was the Google client's Keychain test (saving and clearing a Google client in Settings, removed
// by spec 2026-12-11). What still exists is kept: the data key survives a relaunch, the
// renderer's surface stays `serverUrl` and `token`, and the retired credential files go at launch.
// The Worker token's own Keychain round trip is `sign-in-account-round-trip` (sign-in-account.spec.ts).
test("secrets-keychain-data-key-and-retired-files", async () => {
  const t = "secrets-keychain-data-key-and-retired-files";
  let a = track(await launchInstance("A"));
  await signInSection(a.page);
  await screenshot(a.page, t, "fresh");
  const filesAtBoot = keychainFiles(a);
  expect(filesAtBoot.map((f) => f.name)).toEqual([DATA_KEY_FILE]);
  for (const f of filesAtBoot) expect(f.bytes).toBeGreaterThan(0);
  const dataKeyBefore = readFileSync(join(a.dataDir, KEYCHAIN_DIR, DATA_KEY_FILE));
  // Explicitly: the database file exists (the scans below look at it).
  expect(existsSync(join(a.dataDir, DB_FILE))).toBe(true);
  const surface = await rendererSurface(a.page);
  expect(surface.aftermath).toEqual(["serverUrl", "token"]);
  expect(surface.shell).toEqual(expect.arrayContaining(["openAuthUrl", "pickFolder"]));
  expect(surface.shell).not.toEqual(expect.arrayContaining(["googleClientConfigured"]));
  expect(surface.shell).not.toEqual(expect.arrayContaining(["setGoogleClient"]));

  // An earlier build's credential files, left in the Keychain dir: the next launch deletes them.
  a = track(
    await relaunchInstance(a, {
      beforeLaunch: () => {
        for (const name of RETIRED_KEYCHAIN_FILES) writeFileSync(join(a.dataDir, KEYCHAIN_DIR, name), randomBytes(64));
      },
    }),
  );
  await signInSection(a.page);
  await screenshot(a.page, t, "relaunched");
  const filesAfterRelaunch = keychainFiles(a);
  expect(filesAfterRelaunch.map((f) => f.name)).toEqual([DATA_KEY_FILE]);
  const dataKeyAfter = readFileSync(join(a.dataDir, KEYCHAIN_DIR, DATA_KEY_FILE));
  const dataKeyStable = dataKeyAfter.equals(dataKeyBefore);
  expect(dataKeyStable).toBe(true);

  evidence(t, {
    keychainFilesAtBoot: filesAtBoot,
    retiredFilesPlanted: RETIRED_KEYCHAIN_FILES,
    keychainFilesAfterRelaunch: filesAfterRelaunch,
    dataKeyStableAcrossRelaunch: dataKeyStable,
    windowAftermathKeys: surface.aftermath,
    aftermathShellKeys: surface.shell,
  });
});

test("secrets-no-keychain-outside-stand-in", async () => {
  // `-r` exists only on a stock Electron; the probe target's isolation is proven by
  // secrets-probe-keychain-is-stand-in instead.
  test.skip(target() === "packaged", "the packaged probe has no -r preload (see secrets-probe-keychain-is-stand-in)");
  const rig = await startAuthRig();
  const readProbe = (inst: Instance) =>
    inst.app.evaluate(
      (_electron, names) => {
        const g = globalThis as Record<string, unknown>;
        const calls = (g[names.calls] as { api: string }[] | undefined) ?? null;
        return { mark: g[names.mark] as { installed: boolean; replaced: string[] } | undefined, calls: calls?.map((c) => c.api) ?? null };
      },
      { calls: SAFE_STORAGE_CALLS_GLOBAL, mark: SAFE_STORAGE_MARK_GLOBAL },
    );

  let b = track(await launchInstance("B", { preload: [SAFE_STORAGE_PROBE], env: authEnv() }));
  const first = await readProbe(b);
  // The probe is in place: every method that could reach the Keychain is the refusing counter.
  expect(first.mark?.installed).toBe(true);
  expect(first.mark?.replaced).toEqual(expect.arrayContaining(["encryptString", "decryptString", "isEncryptionAvailable"]));
  expect(first.calls).toEqual([]);
  // The data key was made through the stand-in (the boot did need the Keychain).
  expect(keychainFiles(b).map((f) => f.name)).toEqual([DATA_KEY_FILE]);
  expect(readdirSync(b.keychainDir).length).toBeGreaterThan(0);

  // Signing in seals the Worker's refresh token (encrypt path).
  await signInAccount(rig, b, "owner");
  await expect.poll(() => keychainFiles(b).map((f) => f.name), { timeout: UI_MS }).toEqual([ACCOUNT_TOKEN_FILE, DATA_KEY_FILE]);
  await screenshot(b.page, "secrets-no-keychain-outside-stand-in", "saved");
  const afterSave = await readProbe(b);
  expect(afterSave.calls).toEqual([]);

  // A relaunch reads both ciphertexts back (decrypt path) with the probe still in place.
  b = track(await relaunchInstance(b));
  await signInSection(b.page);
  expect(keychainFiles(b).map((f) => f.name)).toEqual([ACCOUNT_TOKEN_FILE, DATA_KEY_FILE]);
  expect(scanForSecrets(b, rig.issuer.refreshTokens())).toEqual([]);
  await screenshot(b.page, "secrets-no-keychain-outside-stand-in", "relaunched");
  const afterRelaunch = await readProbe(b);
  expect(afterRelaunch.mark?.installed).toBe(true);
  expect(afterRelaunch.calls).toEqual([]);

  // Control: the counter does count (a refused call of the test's own shows up as one).
  const controlCount = await b.app.evaluate(({ safeStorage }, name) => {
    try {
      safeStorage.isEncryptionAvailable();
    } catch {
      // refused by the probe, as intended
    }
    return ((globalThis as Record<string, unknown>)[name] as unknown[]).length;
  }, SAFE_STORAGE_CALLS_GLOBAL);
  expect(controlCount).toBe(1);

  evidence("secrets-no-keychain-outside-stand-in", {
    probeReplaced: first.mark?.replaced ?? [],
    realSafeStorageCalls: { atBoot: first.calls?.length ?? null, afterSave: afterSave.calls?.length ?? null, afterRelaunch: afterRelaunch.calls?.length ?? null },
    controlCallsCounted: controlCount,
    standInUsed: readdirSync(b.keychainDir).length > 0,
  });
});

const keychainNames = (inst: Instance): string[] => keychainFiles(inst).map((f) => f.name);
const dataKeyPath = (inst: Instance): string => join(inst.dataDir, KEYCHAIN_DIR, DATA_KEY_FILE);

test("secrets-keychain-refusal-keeps-data-key", async () => {
  const t = "secrets-keychain-refusal-keeps-data-key";
  let a = track(await launchInstance("A"));
  const original = readFileSync(dataKeyPath(a));
  const refuse = join(a.keychainDir, STAND_IN_REFUSE_FILE);

  // A Keychain Deny (the stand-in refuses every call): the boot stops with the typed code and the
  // data key file is left exactly as it was, nothing moved aside, nothing made.
  writeFileSync(refuse, "");
  a = track(await relaunchInstance(a, { ready: false }));
  await expect(a.page.locator("h1")).toHaveText(BOOT_FAILED_TITLE, { timeout: UI_MS });
  const refusedMessage = (await a.page.locator("pre").textContent()) ?? "";
  expect(refusedMessage.startsWith(`${KEYCHAIN_UNAVAILABLE}:`), refusedMessage).toBe(true);
  await screenshot(a.page, t, "refused");
  const namesWhileRefused = keychainNames(a);
  expect(namesWhileRefused).toEqual([DATA_KEY_FILE]);
  const keptWhileRefused = readFileSync(dataKeyPath(a)).equals(original);
  expect(keptWhileRefused).toBe(true);

  // Access allowed again: the same key opens, the app boots, still nothing aside.
  rmSync(refuse);
  a = track(await relaunchInstance(a));
  await screenshot(a.page, t, "allowed-again");
  const namesAfterAllow = keychainNames(a);
  expect(namesAfterAllow).toEqual([DATA_KEY_FILE]);
  const sameKeyAfterAllow = readFileSync(dataKeyPath(a)).equals(original);
  expect(sameKeyAfterAllow).toBe(true);

  // A key file a working Keychain cannot open (corrupt): kept aside, never deleted, a new key made.
  await a.app.close();
  const corrupt = randomBytes(original.length);
  writeFileSync(dataKeyPath(a), corrupt);
  a = track(await relaunchInstance(a));
  await screenshot(a.page, t, "corrupt-replaced");
  const namesAfterCorrupt = keychainNames(a);
  const aside = namesAfterCorrupt.filter((n) => n.startsWith(`${DATA_KEY_FILE}.unreadable-`));
  expect(aside.length).toBe(1);
  expect(namesAfterCorrupt).toEqual([DATA_KEY_FILE, aside[0]]);
  const asideKeepsCorrupt = readFileSync(join(a.dataDir, KEYCHAIN_DIR, aside[0]!)).equals(corrupt);
  expect(asideKeepsCorrupt).toBe(true);
  const newKeyDiffers = !readFileSync(dataKeyPath(a)).equals(corrupt);
  expect(newKeyDiffers).toBe(true);

  evidence(t, {
    refused: { messageCode: refusedMessage.split(":")[0], keychainFiles: namesWhileRefused, dataKeyUnchanged: keptWhileRefused },
    allowedAgain: { keychainFiles: namesAfterAllow, sameDataKey: sameKeyAfterAllow },
    corrupt: { keychainFiles: namesAfterCorrupt.map((n) => n.replace(/unreadable-\d+$/, "unreadable-<ms>")), asideKeepsCorruptBytes: asideKeepsCorrupt, newKeyMade: newKeyDiffers },
  });
});

test("secrets-probe-keychain-is-stand-in", async () => {
  const t = "secrets-probe-keychain-is-stand-in";
  // The packaged probe (target: "packaged") whatever the run's target: test switches are inert
  // there, so only hide-window.cjs's shim keeps it off the owner's Keychain.
  const { root, home, dataDir } = makeTempHome();
  try {
    const probe = await launchApp({}, { target: "packaged", home });
    try {
      await expect(probe.page.getByTestId("server-status")).toContainText("Connected", { timeout: UI_MS * 2 });
      await screenshot(probe.page, t);
      const keyFile = join(home, PROBE_KEYCHAIN_DIR, STAND_IN_KEY_FILE);
      const sealedFile = join(dataDir, KEYCHAIN_DIR, DATA_KEY_FILE);
      const standInKeyExists = existsSync(keyFile);
      expect(standInKeyExists).toBe(true);
      expect(existsSync(sealedFile)).toBe(true);
      // The data key the app wrote opens with the stand-in's key: the shim's safeStorage sealed it.
      const opened = Buffer.from(openStandIn(keyFile, sealedFile), "base64");
      expect(opened.length).toBe(DATA_KEY_BYTES);
      evidence(t, {
        standInKeyFile: `<home>/${PROBE_KEYCHAIN_DIR}/${STAND_IN_KEY_FILE}`,
        standInKeyExists,
        standInKeyBytes: statSync(keyFile).size,
        dataKeyOpensWithStandIn: true,
        dataKeyBytes: opened.length,
      });
    } finally {
      await probe.cleanup();
    }
  } finally {
    removeTempRoot(root);
  }
});

test("secrets-data-key-read-error-keeps-key", async () => {
  const t = "secrets-data-key-read-error-keeps-key";
  let a = track(await launchInstance("A"));
  const original = readFileSync(dataKeyPath(a));
  await a.app.close();

  // The key file cannot be read (EACCES): the boot stops with its own code, the file stays.
  chmodSync(dataKeyPath(a), 0o000);
  let readErrorMessage = "";
  try {
    a = track(await relaunchInstance(a, { ready: false }));
    await expect(a.page.locator("h1")).toHaveText(BOOT_FAILED_TITLE, { timeout: UI_MS });
    readErrorMessage = (await a.page.locator("pre").textContent()) ?? "";
    await screenshot(a.page, t, "read-error");
  } finally {
    chmodSync(dataKeyPath(a), 0o600);
  }
  expect(readErrorMessage.startsWith(`${KEYCHAIN_READ_FAILED}:`), readErrorMessage).toBe(true);
  const namesAfterReadError = keychainNames(a);
  expect(namesAfterReadError).toEqual([DATA_KEY_FILE]);
  const keptAfterReadError = readFileSync(dataKeyPath(a)).equals(original);
  expect(keptAfterReadError).toBe(true);

  // Readable again: the same key opens and the app boots.
  a = track(await relaunchInstance(a));
  await screenshot(a.page, t, "readable-again");
  const sameKeyAfter = readFileSync(dataKeyPath(a)).equals(original) && keychainNames(a).length === 1;
  expect(sameKeyAfter).toBe(true);

  evidence(t, {
    readError: { messageCode: readErrorMessage.split(":")[0], keychainFiles: namesAfterReadError, dataKeyUnchanged: keptAfterReadError },
    readableAgain: { sameDataKey: sameKeyAfter },
  });
});

test("secrets-data-key-transient-keychain-keeps-key", async () => {
  const t = "secrets-data-key-transient-keychain-keeps-key";
  let a = track(await launchInstance("A"));
  const original = readFileSync(dataKeyPath(a));

  // The Keychain fails once (the first decrypt) and then works: the same key, nothing aside.
  writeFileSync(join(a.keychainDir, STAND_IN_REFUSE_ONCE_FILE), "");
  a = track(await relaunchInstance(a));
  await screenshot(a.page, t);
  const refuseOnceConsumed = !existsSync(join(a.keychainDir, STAND_IN_REFUSE_ONCE_FILE));
  expect(refuseOnceConsumed).toBe(true);
  const namesAfterTransient = keychainNames(a);
  expect(namesAfterTransient).toEqual([DATA_KEY_FILE]);
  const keptAfterTransient = readFileSync(dataKeyPath(a)).equals(original);
  expect(keptAfterTransient).toBe(true);

  evidence(t, { refuseOnceConsumed, keychainFiles: namesAfterTransient, dataKeyUnchanged: keptAfterTransient });
});

// ---------------------------------------------------------------- Task 2: account sign-in
//
// Better Auth on each instance's loopback listener, the Aftermath account through the fake auth
// Worker (`AFTERMATH_AUTH_URL`, spec 2026-12-11), the system browser stood in for by the capture
// browser (`AFTERMATH_TEST_OPEN_EXTERNAL=capture`: `openAuthUrl` records the URL, the test follows it).
//
// How this can fail (written before the code):
// - the callback signs a stranger in on a Mac that already has an owner (no owner rule), or makes
//   a session row for them;
// - a session is made without a live attempt (a replayed URL, an expired or cancelled attempt, a
//   ceremony that finishes after the renderer gave up) and the app reads it as signed in;
// - the renderer never leaves `Signing in in your browser…` when the tab is closed (no Cancel, no
//   expiry), or says signed in when it is not;
// - the browser keeps a Better Auth cookie after `/auth/done` (the session would be usable from
//   the browser), or the renderer holds the session token;
// - the session token, a Worker ID or refresh token or the attempt id lands in the database, a log
//   or the output;
// - signing in locks local use (chat, board, terminal) behind sign-in;
// - `openAuthUrl` opens anything but the app's own `http://localhost:<port>/auth/…` (another port,
//   another path, another host spelling, https), handing an arbitrary URL to the OS;
// - the token guard's exemption for `/api/auth/*` and `/auth/*` lets a crafted path reach `/rpc`.

const AUTH_URLS_GLOBAL = "__aftermathAuthUrls";
const COPY_SIGN_IN_ACCOUNT = "Sign in";
const COPY_PENDING = "Signing in in your browser…";
const COPY_DIDNT_FINISH = "Sign-in didn't finish";
const COPY_NOT_SIGNED_IN = "Not signed in";
/** The ceremony pages (`packages/server/src/auth/ceremony-page.ts`). */
const PAGE_SIGNED_IN = "You're signed in to Aftermath";
const PAGE_REFUSED = "This Mac belongs to another account";
const PAGE_DIDNT_FINISH = "This sign-in didn't finish";
/** A short attempt TTL for the expiry case (`AFTERMATH_TEST_AUTH_ATTEMPT_TTL_MS`). */
const SHORT_ATTEMPT_TTL_MS = 3_000;
const BEGIN_URL = /^http:\/\/localhost:(\d+)\/auth\/begin\?attempt=([A-Za-z0-9_-]+)$/;
const SESSION_COOKIE_NAME = /better-auth|aftermath/i;

let issuer: FakeIssuer | undefined;
let browser: CaptureBrowser | undefined;

const authEnv = (extra: Record<string, string> = {}): Record<string, string> => {
  if (issuer === undefined) throw new Error("no fake issuer");
  return { AFTERMATH_AUTH_URL: issuer.authUrl, AFTERMATH_TEST_OPEN_EXTERNAL: "capture", ...extra };
};

/** No Worker (no `AFTERMATH_AUTH_URL`): the only setup where a Mac with no owner offers passkey-first sign-up. */
const passkeyOnlyEnv = (extra: Record<string, string> = {}): Record<string, string> => ({ AFTERMATH_TEST_OPEN_EXTERNAL: "capture", ...extra });

const startAuthRig = async (): Promise<{ issuer: FakeIssuer; browser: CaptureBrowser }> => {
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  return { issuer, browser };
};

test.afterEach(async () => {
  await browser?.close().catch(() => undefined);
  await issuer?.close().catch(() => undefined);
  browser = undefined;
  issuer = undefined;
});

/** The URLs the main recorded instead of opening the browser. */
const capturedUrls = (inst: Instance): Promise<string[]> =>
  inst.app.evaluate((_electron, key) => [...(((globalThis as Record<string, unknown>)[key] as string[] | undefined) ?? [])], AUTH_URLS_GLOBAL);

/** Waits for the `n`th captured URL (1-based) and returns it. */
const nthCapturedUrl = async (inst: Instance, n: number): Promise<string> => {
  await expect.poll(async () => (await capturedUrls(inst)).length, { timeout: UI_MS }).toBeGreaterThanOrEqual(n);
  return (await capturedUrls(inst))[n - 1]!;
};

const attemptOf = (url: string): string => BEGIN_URL.exec(url)?.[2] ?? "";

/** Rows of the auth tables, read from the instance's database (read-only, beside the running app). */
const authRows = (inst: Instance): { users: { name: string; email: string }[]; sessions: number; accounts: { accountId: string; idToken: string | null }[] } => {
  const db = new DatabaseSync(join(inst.dataDir, DB_FILE), { readOnly: true });
  try {
    const users = db.prepare(`SELECT name, email FROM auth_user ORDER BY createdAt`).all() as { name: string; email: string }[];
    const sessions = Number((db.prepare(`SELECT count(*) AS n FROM auth_session`).get() as { n: number }).n);
    const accounts = db.prepare(`SELECT accountId, idToken FROM auth_account`).all() as { accountId: string; idToken: string | null }[];
    return { users: users.map((u) => ({ name: u.name, email: u.email })), sessions, accounts: accounts.map((a) => ({ accountId: a.accountId, idToken: a.idToken })) };
  } finally {
    db.close();
  }
};

/** Settings → Sign-in on an instance launched with the fake Worker as its auth Worker. */
const readySignIn = async (inst: Instance): Promise<Locator> => {
  const section = await signInSection(inst.page);
  await expect(section.getByTestId("sign-in-aftermath")).toHaveText(COPY_SIGN_IN_ACCOUNT, { timeout: UI_MS });
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false");
  await expect(section.getByTestId("sign-in-account")).toHaveText(COPY_NOT_SIGNED_IN);
  await expectSignedOutEmptyState(section);
  return section;
};

/**
 * UI 13: signed out with nothing under way, the section is an empty state with the UI 8 sign-in
 * drawing, holding the account line and the Sign in button.
 */
const expectSignedOutEmptyState = async (section: Locator): Promise<Locator> => {
  const empty = section.locator('[data-slot="empty-state"]');
  await expect(empty).toBeVisible({ timeout: UI_MS });
  await expect(empty.locator('[data-slot="illustration"][data-illustration="signIn"]')).toBeVisible();
  await expect(empty.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false");
  await expect(empty.getByTestId("sign-in-aftermath")).toBeVisible();
  return empty;
};

/** Clicks `Sign in` (the Aftermath account), checks the pending copy and returns the captured begin URL. */
const startAccount = async (inst: Instance, section: Locator, n: number): Promise<string> => {
  await section.getByTestId("sign-in-aftermath").click();
  await expect(section.getByTestId("sign-in-pending")).toHaveText(COPY_PENDING, { timeout: UI_MS });
  await expect(section.getByTestId("sign-in-cancel")).toBeVisible();
  const url = await nthCapturedUrl(inst, n);
  const match = BEGIN_URL.exec(url);
  expect(match).not.toBeNull();
  expect(Number(match![1])).toBe(await inst.serverPort());
  return url;
};

/**
 * The browser ended on the Worker's own branded page (`/done`), not on this Mac's loopback page: its
 * URL carries one word and nothing secret, and a sign-in that went through opens `aftermath://signed-in`.
 */
const expectWorkerDone = async (page: Page, result: string): Promise<void> => {
  const landed = new URL(page.url());
  expect(landed.origin).toBe(issuer!.authUrl);
  expect(landed.pathname).toBe("/done");
  expect([...landed.searchParams.entries()]).toEqual([["result", result]]);
  for (const account of Object.values(FAKE_ACCOUNTS)) expect(page.url()).not.toContain(encodeURIComponent(account.email));
  for (const token of [...issuer!.refreshTokens(), ...issuer!.lastIdTokens()]) expect(page.url().includes(token)).toBe(false);
  await expect(page.getByTestId("open-aftermath")).toHaveAttribute("href", "aftermath://signed-in");
  const opensApp = page.locator('meta[http-equiv="refresh"]');
  if (["signed-in", "linked", "pair-verified"].includes(result)) await expect(opensApp).toHaveAttribute("content", "0;url=aftermath://signed-in");
  else await expect(opensApp).toHaveCount(0);
};

/** A full account sign-in through the Worker as `account`; returns the begin URL. */
const signInWithAccount = async (inst: Instance, section: Locator, account: FakeAccountName, n: number, t: string): Promise<string> => {
  const url = await startAccount(inst, section, n);
  issuer!.setNextLogin(account);
  const page = await browser!.follow(url);
  await expect(page.getByTestId("auth-result"), `browser trail:\n${browser!.trail().join("\n")}\nauth log:\n${inst.output().split("\n").filter((l) => l.includes("[auth]")).join("\n")}`).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await expectWorkerDone(page, "signed-in");
  await screenshot(page, t, `${inst.name}-browser-done`);
  const expected = FAKE_ACCOUNTS[account];
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "true", { timeout: UI_MS });
  await expect(section.getByTestId("sign-in-account")).toHaveText(`${expected.name} · ${expected.email}`);
  await expect(section.getByTestId("sign-in-pending")).toHaveCount(0);
  await expect(section.getByTestId("sign-out")).toBeVisible();
  return url;
};

/** The renderer's own view of everything a page script can read: globals and both storages. */
const rendererState = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    const storages: string[] = [];
    for (const store of [window.localStorage, window.sessionStorage]) {
      for (let i = 0; i < store.length; i++) {
        const key = store.key(i) ?? "";
        storages.push(`${key}=${store.getItem(key) ?? ""}`);
      }
    }
    return {
      aftermathKeys: Object.keys((w.aftermath as object | undefined) ?? {}).sort(),
      text: JSON.stringify({ aftermath: w.aftermath, storages, cookie: document.cookie }),
    };
  });

/** "Secrets never logged": none of `secrets` in the data dir (DB, WAL, logs, profile), the stand-in or the output. */
const noSecretsLeft = (inst: Instance, secrets: string[]): string[] => {
  const hits = scanForSecrets(inst, secrets);
  expect(hits).toEqual([]);
  return hits;
};

/** Every ID and refresh token the fake Worker issued so far (for the secret scans). */
const workerTokensSoFar = (): string[] => [...(issuer?.lastIdTokens() ?? []), ...(issuer?.refreshTokens() ?? [])];

test("signin-account-owner", async () => {
  const t = "signin-account-owner";
  await startAuthRig();
  const a = track(await launchInstance("A", { env: authEnv() }));
  const b = track(await launchInstance("B", { env: authEnv() }));
  const c = track(await launchInstance("C", { env: authEnv() }));

  const results: Record<string, unknown> = {};
  for (const [inst, account] of [[a, "owner"], [b, "owner"], [c, "ayse"]] as const) {
    const section = await readySignIn(inst);
    await screenshot(inst.page, t, `${inst.name}-signed-out`);
    const url = await signInWithAccount(inst, section, account, 1, t);
    await screenshot(inst.page, t, `${inst.name}-signed-in`);
    const rows = authRows(inst);
    expect(rows.users).toEqual([{ name: FAKE_ACCOUNTS[account].name, email: FAKE_ACCOUNTS[account].email }]);
    expect(rows.sessions).toBe(1);
    expect(rows.accounts.map((r) => r.accountId)).toEqual([FAKE_ACCOUNTS[account].sub]);
    // The ID token is not kept: Aftermath has no use for it.
    expect(rows.accounts.every((r) => r.idToken === null)).toBe(true);
    results[inst.name] = { account, users: rows.users.length, sessions: rows.sessions, idTokenStored: false, attemptIdLength: attemptOf(url).length };
  }
  const tokens = browser!.sessionTokens();
  expect(tokens.length).toBe(3);
  // One sign-in each (a refresh-token rotation may add more).
  const idTokens = issuer!.lastIdTokens();
  expect(idTokens.length).toBeGreaterThanOrEqual(3);
  const refreshTokens = issuer!.refreshTokens();
  expect(refreshTokens.length).toBeGreaterThanOrEqual(3);
  const hits: Record<string, string[]> = {};
  for (const inst of [a, b, c]) {
    const attempts = (await capturedUrls(inst)).map(attemptOf);
    hits[inst.name] = noSecretsLeft(inst, [...tokens, ...workerTokensSoFar(), ...attempts]);
  }
  evidence(t, { instances: results, sessionTokensSeen: tokens.length, idTokensIssued: idTokens.length, refreshTokensIssued: refreshTokens.length, secretHits: hits });
});

test("signin-stranger-refused", async () => {
  const t = "signin-stranger-refused";
  await startAuthRig();
  const a = track(await launchInstance("A", { env: authEnv() }));
  const section = await readySignIn(a);
  await signInWithAccount(a, section, "owner", 1, t);
  await section.getByTestId("sign-out").click();
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false", { timeout: UI_MS });
  await expect(section.getByTestId("sign-in-account")).toHaveText(COPY_NOT_SIGNED_IN);
  expect(authRows(a).sessions).toBe(0);
  await screenshot(a.page, t, "owner-signed-out");

  const url = await startAccount(a, section, 2);
  issuer!.setNextLogin("stranger");
  const page = await browser!.follow(url);
  await expect(page.getByTestId("auth-result")).toHaveText(PAGE_REFUSED, { timeout: UI_MS });
  await screenshot(page, t, "browser-refused");
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false");
  await expect(section.getByTestId("sign-in-pending")).toHaveCount(0, { timeout: UI_MS });
  await expect(section.getByTestId("sign-in-aftermath")).toBeVisible();
  await screenshot(a.page, t, "app-still-signed-out");
  const rows = authRows(a);
  expect(rows.sessions).toBe(0);
  expect(rows.users).toEqual([{ name: FAKE_ACCOUNTS.owner.name, email: FAKE_ACCOUNTS.owner.email }]);
  expect(rows.accounts.map((r) => r.accountId)).toEqual([FAKE_ACCOUNTS.owner.sub]);
  // The renderer still says signed out after a while (no late bind).
  await a.page.waitForTimeout(UI_MS / 10);
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false");

  const hits = noSecretsLeft(a, [...browser!.sessionTokens(), ...workerTokensSoFar(), ...(await capturedUrls(a)).map(attemptOf)]);
  evidence(t, { users: rows.users.length, sessions: rows.sessions, strangerUser: false, pageShowed: PAGE_REFUSED, secretHits: hits });
});

test("signin-local-use-unlocked", async () => {
  const t = "signin-local-use-unlocked";
  await startAuthRig();
  const zdotdir = mkdtempSync(join(tmpdir(), "aftermath-zdot-"));
  writeFileSync(join(zdotdir, ".zshrc"), "PROMPT='%% '\n");
  const a = track(await launchInstance("A", { env: authEnv({ SHELL: "/bin/zsh", ZDOTDIR: zdotdir }) }));
  const section = await readySignIn(a);
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false");
  // Close Settings (the modal), back to the project's draft chat.
  await closeSettings(a.page);

  // Chat: a scripted turn answers.
  await send(a.page, "echo signed out");
  await expect(a.page.getByTestId("message-assistant").last()).toHaveText("You said: echo signed out", { timeout: UI_MS });
  await screenshot(a.page, t, "chat");
  // Board.
  const board = await openBoardViaKey(a.page);
  await expect(board).toBeVisible();
  await screenshot(a.page, t, "board");
  // Terminal.
  const terminal = await openTerminalViaKey(a.page);
  await run(terminal, "echo terminal-$((40+2))");
  await waitForLine(terminal, "terminal-42");
  await screenshot(a.page, t, "terminal");
  rmSync(zdotdir, { recursive: true, force: true });

  const rows = authRows(a);
  expect(rows.sessions).toBe(0);
  const hits = noSecretsLeft(a, [...(await capturedUrls(a)).map(attemptOf)]);
  evidence(t, { signedIn: false, chat: true, board: true, terminal: true, sessions: rows.sessions, secretHits: hits });
});

test("signin-session-server-side", async () => {
  const t = "signin-session-server-side";
  await startAuthRig();
  const a = track(await launchInstance("A", { env: authEnv() }));
  const section = await readySignIn(a);
  const url = await startAccount(a, section, 1);
  issuer!.setNextLogin("owner");
  const page = await browser!.follow(url);
  await expect(page.getByTestId("auth-result")).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "true", { timeout: UI_MS });
  // The browser was handed the session cookie by the callback, and /auth/done took it back.
  const tokens = browser!.sessionTokens();
  expect(tokens.length).toBe(1);
  const jar = await page.context().cookies();
  // The app is `localhost`; the fake issuer (127.0.0.1) keeps its own cookies, which are not ours.
  const appCookies = jar.filter((c) => c.domain === "localhost");
  expect(appCookies.filter((c) => SESSION_COOKIE_NAME.test(c.name))).toEqual([]);
  expect(appCookies).toEqual([]);
  // A second visit to /auth/done: with the attempt cookie gone the page never says signed in.
  const done = new URL("/auth/done", url).toString();
  await page.goto(done);
  await expect(page.getByTestId("auth-result")).toHaveText(PAGE_DIDNT_FINISH, { timeout: UI_MS });
  // The renderer holds no token: not in its globals, its storages or document.cookie.
  const state = await rendererState(a.page);
  expect(state.aftermathKeys).toEqual(["serverUrl", "token"]);
  for (const token of tokens) expect(state.text.includes(token)).toBe(false);
  await screenshot(a.page, t, "app-signed-in");

  const hits = noSecretsLeft(a, [...tokens, ...workerTokensSoFar(), attemptOf(url)]);
  evidence(t, {
    appCookiesAfterDone: appCookies.map((c) => c.name),
    rendererAftermathKeys: state.aftermathKeys,
    rendererHoldsToken: false,
    sessionRows: authRows(a).sessions,
    secretHits: hits,
  });
});

test("signin-abandoned", async () => {
  const t = "signin-abandoned";
  await startAuthRig();
  const a = track(await launchInstance("A", { env: authEnv({ AFTERMATH_TEST_AUTH_ATTEMPT_TTL_MS: String(SHORT_ATTEMPT_TTL_MS) }) }));
  const section = await readySignIn(a);

  // 1. The tab is closed mid-ceremony (at the issuer's account step); Cancel returns to signed out.
  const first = await startAccount(a, section, 1);
  const tab = await browser!.follow(first);
  await expect(tab.getByTestId("fake-worker-waiting")).toBeVisible({ timeout: UI_MS });
  await tab.close();
  await screenshot(a.page, t, "pending");
  await section.getByTestId("sign-in-cancel").click();
  await expect(section.getByTestId("sign-in-pending")).toHaveCount(0, { timeout: UI_MS });
  await expect(section.getByTestId("sign-in-aftermath")).toBeVisible();
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false");
  await screenshot(a.page, t, "cancelled");

  // 2. A tab left open at the account step: the attempt expires and the renderer says so.
  const second = await startAccount(a, section, 2);
  const open = await browser!.follow(second);
  await expect(open.getByTestId("fake-worker-waiting")).toBeVisible({ timeout: UI_MS });
  const pendingSince = Date.now();
  await expect(section.getByTestId("sign-in-failed")).toHaveText(COPY_DIDNT_FINISH, { timeout: SHORT_ATTEMPT_TTL_MS + UI_MS });
  const expiredAfterMs = Date.now() - pendingSince;
  await expect(section.getByTestId("sign-in-pending")).toHaveCount(0);
  // UI 13: the failure reads inside the signed-out empty state, beside the Sign in that retries it.
  const empty = await expectSignedOutEmptyState(section);
  await expect(empty.getByTestId("sign-in-failed")).toHaveText(COPY_DIDNT_FINISH);
  await screenshot(a.page, t, "expired");
  // The ceremony finishes at the issuer after the attempt died: it binds nothing.
  issuer!.setNextLogin("owner");
  await expect(open.getByTestId("auth-result")).toHaveText(PAGE_DIDNT_FINISH, { timeout: UI_MS });
  await screenshot(open, t, "late-finish-browser");

  // 3. Replaying either URL later binds nothing either.
  const replays: Record<string, string> = {};
  for (const [label, url] of [["cancelled", first], ["expired", second]] as const) {
    issuer!.setNextLogin("owner");
    const replay = await browser!.follow(url);
    await expect(replay.getByTestId("auth-result")).toHaveText(PAGE_DIDNT_FINISH, { timeout: UI_MS });
    replays[label] = PAGE_DIDNT_FINISH;
  }
  await a.page.waitForTimeout(UI_MS / 10);
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false");
  const rows = authRows(a);
  expect(rows.sessions).toBe(0);
  // Not even the account: a dead attempt makes no owner.
  expect(rows.users).toEqual([]);
  expect(rows.accounts).toEqual([]);
  await screenshot(a.page, t, "after-replays");

  const hits = noSecretsLeft(a, [...browser!.sessionTokens(), ...workerTokensSoFar(), attemptOf(first), attemptOf(second)]);
  evidence(t, { cancelReturnedToSignedOut: true, expiredAfterMs, ttlMs: SHORT_ATTEMPT_TTL_MS, lateFinish: PAGE_DIDNT_FINISH, replays, sessions: rows.sessions, users: rows.users.length, secretHits: hits });
});

test("signin-auth-url-guard", async () => {
  const t = "signin-auth-url-guard";
  await startAuthRig();
  const a = track(await launchInstance("A", { env: authEnv() }));
  const port = await a.serverPort();
  const other = port === 65_535 ? port - 1 : port + 1;
  const open = (url: string): Promise<boolean> =>
    a.page.evaluate((u) => (window as unknown as { aftermathShell: { openAuthUrl: (x: string) => Promise<boolean> } }).aftermathShell.openAuthUrl(u), url);
  const refused = [
    `http://localhost:${other}/auth/begin?attempt=x`,
    `http://localhost:${port}/rpc`,
    `http://localhost:${port}/api/auth/sign-in/oauth2`,
    `http://localhost:${port}/authx/begin`,
    `http://localhost:${port}/auth`,
    `http://127.0.0.1:${port}/auth/begin?attempt=x`,
    `https://localhost:${port}/auth/begin?attempt=x`,
    `http://user@localhost:${port}/auth/begin?attempt=x`,
    `http://localhost:${port}/auth/../rpc`,
    `file:///etc/passwd`,
    `javascript:alert(1)`,
  ];
  const outcomes: Record<string, boolean> = {};
  for (const url of refused) outcomes[url] = await open(url);
  expect(Object.values(outcomes).every((v) => v === false)).toBe(true);
  expect(await capturedUrls(a)).toEqual([]);
  const good = `http://localhost:${port}/auth/begin?attempt=guard-probe`;
  const accepted = await open(good);
  expect(accepted).toBe(true);
  expect(await capturedUrls(a)).toEqual([good]);
  // Nothing reached the OS hand-off either.
  const blocked = await a.app.evaluate(() => ((globalThis as Record<string, unknown>).__aftermathBlocked as { api: string }[] | undefined) ?? []);
  expect(blocked.filter((b) => b.api === "shell.openExternal")).toEqual([]);

  // The token guard's exemption is exactly /api/auth/* and /auth/*: a crafted path never reaches /rpc.
  const statuses: Record<string, number> = {};
  for (const path of ["/auth/../rpc", "/auth/%2e%2e/rpc", "/api/auth/../../rpc", "/rpc"]) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`).catch(() => undefined);
    statuses[path] = res?.status ?? 0;
    expect(statuses[path]).toBe(401);
  }
  await screenshot(a.page, t);
  const hits = noSecretsLeft(a, ["guard-probe"]);
  evidence(t, { refused: outcomes, accepted, captured: 1, tokenGuardStatuses: statuses, secretHits: hits });
});

// ---------------------------------------------------------------- Task 2, fix round 1
//
// How this can still fail (review I1, M5; written before the fix):
// - another local process (a page or tool on any localhost port, which the browser hands the
//   port-unscoped attempt cookie) reaches Better Auth's router past the token guard: it starts
//   its own flow (`sign-in/social`, `sign-in/oauth2`) or posts an ID token (`sign-in/social` with
//   `idToken`), and with the live attempt cookie its own account becomes this Mac's first owner;
// - a callback from a flow the attempt did not begin (its OAuth state is another flow's) binds,
//   because the attempt cookie alone is taken as proof;
// - a recorded callback URL (code and state) replayed later, inside a new live attempt, binds;
// - the core `/api/auth/callback/aftermath` path is a second way in beside the spec's redirect.
//
// The OAuth `state` is not scanned for: Better Auth keeps it (single-use) in `auth_verification`
// until the callback, and it is not one of the spec's never-on-disk secrets.

const ATTEMPT_COOKIE = "aftermath_auth_attempt";
const HTTP_NOT_FOUND = 404;

test("signin-better-auth-routes-closed", async () => {
  const t = "signin-better-auth-routes-closed";
  await startAuthRig();
  const a = track(await launchInstance("A", { env: authEnv() }));
  const section = await readySignIn(a);
  const origin = `http://localhost:${await a.serverPort()}`;
  // A live, begun attempt: the browser holds its cookie, as any localhost caller would get it.
  const url = await startAccount(a, section, 1);
  const page = await browser!.follow(url);
  await expect(page.getByTestId("fake-worker-waiting")).toBeVisible({ timeout: UI_MS });
  const probes: [string, string, unknown][] = [
    ["POST", "/api/auth/sign-in/social", { provider: "aftermath", idToken: { token: "e2e.forged.id-token" } }],
    ["POST", "/api/auth/sign-in/social", { provider: "aftermath", callbackURL: "/auth/done" }],
    ["POST", "/api/auth/sign-in/oauth2", { providerId: "aftermath", callbackURL: "/auth/done" }],
    ["GET", "/api/auth/callback/aftermath?code=e2e&state=e2e", undefined],
    ["GET", "/api/auth/get-session", undefined],
    ["POST", "/api/auth/sign-out", {}],
    ["GET", "/api/auth/list-accounts", undefined],
    ["GET", "/api/auth/ok", undefined],
  ];
  const statuses: Record<string, number> = {};
  for (const [method, path, data] of probes) {
    const res = await page.context().request.fetch(`${origin}${path}`, {
      method,
      headers: { origin, "content-type": "application/json" },
      ...(data === undefined ? {} : { data }),
      maxRedirects: 0,
    });
    const withIdToken = data !== null && typeof data === "object" && "idToken" in data;
    statuses[`${method} ${path.split("?")[0]}${withIdToken ? " (idToken)" : ""}`] = res.status();
    expect(res.status(), `${method} ${path}`).toBe(HTTP_NOT_FOUND);
  }
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false");
  const rows = authRows(a);
  expect(rows.users).toEqual([]);
  expect(rows.sessions).toBe(0);
  await section.getByTestId("sign-in-cancel").click();
  await screenshot(a.page, t);
  const hits = noSecretsLeft(a, [attemptOf(url)]);
  evidence(t, { statuses, users: rows.users.length, sessions: rows.sessions, secretHits: hits });
});

test("signin-state-bound-to-attempt", async () => {
  const t = "signin-state-bound-to-attempt";
  await startAuthRig();
  const a = track(await launchInstance("A", { env: authEnv() }));
  const section = await readySignIn(a);
  // Flow 1 begins and waits at the issuer.
  const first = await startAccount(a, section, 1);
  const flow1 = await browser!.follow(first);
  await expect(flow1.getByTestId("fake-worker-waiting")).toBeVisible({ timeout: UI_MS });
  expect(browser!.states().length).toBe(1);
  // Attempt 1 is cancelled; attempt 2 begins and its tab is closed: it is live, with its own state.
  await section.getByTestId("sign-in-cancel").click();
  const second = await startAccount(a, section, 2);
  const flow2 = await browser!.follow(second);
  await expect(flow2.getByTestId("fake-worker-waiting")).toBeVisible({ timeout: UI_MS });
  await flow2.close();
  expect(browser!.states().length).toBe(2);
  // Flow 1's browser now carries attempt 2's cookies (stolen: since Task 3 their value is a key
  // minted at /auth/begin, not the attempt id, one cookie per path) and finishes its own flow.
  const stolen = (await flow2.context().cookies()).filter((c) => /^aftermath_auth_/.test(c.name));
  expect(stolen.map((c) => c.path).sort()).toEqual(["/api/auth/oauth2/callback/aftermath", "/auth/done"]);
  await flow1.context().addCookies(stolen);
  issuer!.setNextLogin("owner");
  await expect(flow1.getByTestId("auth-result"), `browser trail:\n${browser!.trail().join("\n")}`).toHaveText(PAGE_DIDNT_FINISH, {
    timeout: UI_MS,
  });
  await screenshot(flow1, t, "browser");
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false");
  await expect(section.getByTestId("sign-in-failed")).toHaveText(COPY_DIDNT_FINISH, { timeout: UI_MS });
  const rows = authRows(a);
  expect(rows.users).toEqual([]);
  expect(rows.sessions).toBe(0);
  await screenshot(a.page, t, "app");
  const hits = noSecretsLeft(a, [attemptOf(first), attemptOf(second), ...browser!.sessionTokens(), ...workerTokensSoFar()]);
  evidence(t, { forgedCallback: PAGE_DIDNT_FINISH, users: rows.users.length, sessions: rows.sessions, secretHits: hits });
});

test("signin-callback-replay-refused", async () => {
  const t = "signin-callback-replay-refused";
  await startAuthRig();
  const a = track(await launchInstance("A", { env: authEnv() }));
  const section = await readySignIn(a);
  const first = await signInWithAccount(a, section, "owner", 1, t);
  const recorded = browser!.callbackUrls();
  expect(recorded.length).toBe(1);
  await section.getByTestId("sign-out").click();
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false", { timeout: UI_MS });
  // A new live attempt, and the recorded callback (code and state) replayed inside it.
  const second = await startAccount(a, section, 2);
  const page = await browser!.follow(second);
  await expect(page.getByTestId("fake-worker-waiting")).toBeVisible({ timeout: UI_MS });
  await page.goto(recorded[0]!);
  await expect(page.getByTestId("auth-result"), `browser trail:\n${browser!.trail().join("\n")}`).toHaveText(PAGE_DIDNT_FINISH, { timeout: UI_MS });
  await screenshot(page, t, "replay-browser");
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false");
  const rows = authRows(a);
  expect(rows.sessions).toBe(0);
  await screenshot(a.page, t, "app");
  const hits = noSecretsLeft(a, [attemptOf(first), attemptOf(second), ...browser!.sessionTokens(), ...workerTokensSoFar()]);
  evidence(t, { replayed: PAGE_DIDNT_FINISH, sessions: rows.sessions, secretHits: hits });
});

// ---------------------------------------------------------------- Task 3: passkeys
//
// How this can fail (written before the code):
// - a passkey made on one Mac's page signs in from a page on another `localhost` port (the RP ID
//   `localhost` has no port, so only the origin check stands between them), or the expected
//   origin is the request's own (`Origin` header, `x-forwarded-host`) rather than the pinned
//   `http://localhost:<current port>`;
// - a local process (another app, a page on another port, a tool that read the begin URL from the
//   browser's history) reaches a passkey route past the token guard and registers its own passkey
//   for the owner, or signs up passkey-first and becomes this Mac's owner: no attempt, a dead
//   attempt, a forged attempt cookie, the attempt id (from the URL) used as the cookie, an attempt
//   that was never opened in the browser;
// - passkey-first sign-up still works once the Mac has an owner (a second account appears), or
//   the page offers it then;
// - an add-passkey attempt adds the passkey to some account other than the signed-in one, or
//   works while signed out;
// - the virtual authenticator is not asked for user verification or a resident key
//   (`residentKey: "required"`, `userVerification: "required"` not applied);
// - `/auth/begin` without an attempt, or with a dead one, still runs a ceremony, binds a session or
//   changes `AuthState`;
// - the attempt cookie is sent to every path on every localhost port (`Path=/`), not only to the
//   routes that need it (the callback, `/auth/done`, the passkey routes);
// - the ceremony page's script cannot load (a token-guard 401 on `/auth/assets/ceremony.js`, a
//   CSP that blocks it), or the page carries an inline script;
// - after a passkey ceremony the browser keeps a Better Auth cookie, or the session token, the
//   attempt id or the attempt cookie lands on disk or in the output.

const COPY_SIGN_IN_PASSKEY = "Sign in with a passkey";
const COPY_ADD_PASSKEY = "Add a passkey";
const PAGE_PASSKEY_ADDED = "Passkey added";
/** The passkey-only account of the spec's rig (C). Self-asserted, so made up here. */
const DENIZ = { name: "Deniz Kaya", email: "deniz@e2e.aftermath.test" } as const;
/** The passkey routes (Better Auth's passkey plugin under `/api/auth`). */
const PASSKEY_ROUTES: readonly [string, string][] = [
  ["GET", "/api/auth/passkey/generate-register-options"],
  ["POST", "/api/auth/passkey/verify-registration"],
  ["GET", "/api/auth/passkey/generate-authenticate-options"],
  ["POST", "/api/auth/passkey/verify-authentication"],
];
/** The app's attempt cookies (`aftermath_auth_*`, one per path) and the only paths they may be scoped to. */
const APP_ATTEMPT_COOKIE = /^aftermath_auth_/;
const ATTEMPT_COOKIE_PATHS = ["/api/auth/oauth2/callback/aftermath", "/auth/done", "/api/auth/passkey"];
/** A Cookie header naming `value` under every attempt cookie name a route could read. */
const attemptCookieHeader = (value: string): string => `aftermath_auth_passkey=${value}; ${ATTEMPT_COOKIE}=${value}`;

/** CDP names a credential in base64, Better Auth stores its id in base64url. */
const credentialIdOf = (credential: VirtualCredential): string => Buffer.from(credential.credentialId, "base64").toString("base64url");

const passkeyRows = (inst: Instance): { userId: string; credentialID: string }[] => {
  const db = new DatabaseSync(join(inst.dataDir, DB_FILE), { readOnly: true });
  try {
    return db.prepare(`SELECT userId, credentialID FROM auth_passkey ORDER BY createdAt`).all() as { userId: string; credentialID: string }[];
  } finally {
    db.close();
  }
};

const passkeyRowIds = (inst: Instance): string[] => {
  const db = new DatabaseSync(join(inst.dataDir, DB_FILE), { readOnly: true });
  try {
    return (db.prepare(`SELECT id FROM auth_passkey ORDER BY createdAt`).all() as { id: string }[]).map((r) => r.id);
  } finally {
    db.close();
  }
};

const userIds = (inst: Instance): string[] => {
  const db = new DatabaseSync(join(inst.dataDir, DB_FILE), { readOnly: true });
  try {
    return (db.prepare(`SELECT id FROM auth_user ORDER BY createdAt`).all() as { id: string }[]).map((r) => r.id);
  } finally {
    db.close();
  }
};

const bindingMethods = (inst: Instance): string[] => {
  const db = new DatabaseSync(join(inst.dataDir, DB_FILE), { readOnly: true });
  try {
    return (db.prepare(`SELECT method FROM auth_binding`).all() as { method: string }[]).map((r) => r.method);
  } finally {
    db.close();
  }
};

/** Clicks a passkey button (`sign-in-passkey` or `add-passkey`) and returns the captured begin URL. */
const startPasskey = async (inst: Instance, section: Locator, testId: "sign-in-passkey" | "add-passkey", n: number): Promise<string> => {
  await section.getByTestId(testId).click();
  await expect(section.getByTestId("sign-in-pending")).toBeVisible({ timeout: UI_MS });
  await expect(section.getByTestId("sign-in-cancel")).toBeVisible();
  const url = await nthCapturedUrl(inst, n);
  const match = BEGIN_URL.exec(url);
  expect(match).not.toBeNull();
  expect(Number(match![1])).toBe(await inst.serverPort());
  return url;
};

/** Opens a passkey begin URL in the capture browser with a virtual authenticator; checks the page's mode. */
const openPasskeyPage = async (url: string, mode: "register" | "authenticate" | "add", credentials?: readonly VirtualCredential[]): Promise<Page> => {
  const page = await browser!.follow(url);
  await browser!.addVirtualAuthenticator(credentials);
  await expect(page.getByTestId("passkey-ceremony"), `browser trail:\n${browser!.trail().join("\n")}`).toHaveAttribute("data-mode", mode, { timeout: UI_MS });
  await expect(page.getByTestId("passkey-go")).toBeEnabled({ timeout: UI_MS });
  return page;
};

const expectSignedInAs = async (section: Locator, who: { name: string; email: string }): Promise<void> => {
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "true", { timeout: UI_MS });
  await expect(section.getByTestId("sign-in-account")).toHaveText(`${who.name} · ${who.email}`);
  await expect(section.getByTestId("sign-in-pending")).toHaveCount(0);
};

const signOutOf = async (section: Locator): Promise<void> => {
  await section.getByTestId("sign-out").click();
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false", { timeout: UI_MS });
};

/** Owner signs in with the Aftermath account on `inst` and adds a passkey from Settings; returns the authenticator's credentials. */
const ownerWithPasskey = async (inst: Instance, t: string): Promise<{ section: Locator; credentials: VirtualCredential[]; captured: number }> => {
  const section = await readySignIn(inst);
  await signInWithAccount(inst, section, "owner", 1, t);
  await expect(section.getByTestId("add-passkey")).toHaveText(COPY_ADD_PASSKEY, { timeout: UI_MS });
  await screenshot(inst.page, t, "signed-in-account");
  const url = await startPasskey(inst, section, "add-passkey", 2);
  const page = await openPasskeyPage(url, "add");
  // While the ceremony runs, the attempt cookie is scoped to the routes that need it, never `/`.
  const attemptCookies = (await page.context().cookies()).filter((c) => APP_ATTEMPT_COOKIE.test(c.name));
  expect(attemptCookies.length).toBeGreaterThan(0);
  for (const c of attemptCookies) expect(ATTEMPT_COOKIE_PATHS).toContain(c.path);
  await screenshot(page, t, "add-page");
  await page.getByTestId("passkey-go").click();
  await expect(page.getByTestId("auth-result"), `browser trail:\n${browser!.trail().join("\n")}`).toHaveText(PAGE_PASSKEY_ADDED, { timeout: UI_MS });
  await screenshot(page, t, "add-done");
  // Still signed in with the account: adding a passkey makes no new session.
  await expectSignedInAs(section, FAKE_ACCOUNTS.owner);
  const credentials = await browser!.credentials();
  expect(credentials.length).toBe(1);
  expect(credentials[0]!.isResidentCredential).toBe(true);
  expect(credentials[0]!.rpId).toBe("localhost");
  return { section, credentials, captured: 2 };
};

test("passkey-add-sign-out-in", async () => {
  const t = "passkey-add-sign-out-in";
  await startAuthRig();
  const a = track(await launchInstance("A", { env: authEnv() }));
  const { section, credentials } = await ownerWithPasskey(a, t);
  const owner = userIds(a);
  expect(owner.length).toBe(1);
  const keys = passkeyRows(a);
  expect(keys.map((k) => k.userId)).toEqual(owner);
  expect(keys[0]!.credentialID).toBe(credentialIdOf(credentials[0]!));
  expect(bindingMethods(a)).toEqual(["account"]);
  await screenshot(a.page, t, "passkey-added");

  await signOutOf(section);
  expect(authRows(a).sessions).toBe(0);
  await expect(section.getByTestId("sign-in-passkey")).toHaveText(COPY_SIGN_IN_PASSKEY);
  await screenshot(a.page, t, "signed-out");

  const url = await startPasskey(a, section, "sign-in-passkey", 3);
  const page = await openPasskeyPage(url, "authenticate", credentials);
  await screenshot(page, t, "sign-in-page");
  await page.getByTestId("passkey-go").click();
  await expect(page.getByTestId("auth-result"), `browser trail:\n${browser!.trail().join("\n")}`).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await screenshot(page, t, "sign-in-done");
  await expectSignedInAs(section, FAKE_ACCOUNTS.owner);
  await screenshot(a.page, t, "signed-in-passkey");
  expect(bindingMethods(a)).toEqual(["passkey"]);
  const rows = authRows(a);
  expect(rows.sessions).toBe(1);
  expect(userIds(a)).toEqual(owner);
  // The browser keeps nothing of the app's once `/auth/done` ran.
  const appCookies = (await page.context().cookies()).filter((c) => c.domain === "localhost");
  expect(appCookies).toEqual([]);

  const hits = noSecretsLeft(a, [...browser!.sessionTokens(), ...browser!.attemptCookies(), ...workerTokensSoFar(), ...(await capturedUrls(a)).map(attemptOf)]);
  evidence(t, {
    passkeys: keys.length,
    passkeyOwnedByOwner: true,
    residentKey: credentials[0]!.isResidentCredential,
    rpId: credentials[0]!.rpId,
    methodsAfterSignIn: bindingMethods(a),
    sessions: rows.sessions,
    appCookiesAfterDone: appCookies.length,
    secretHits: hits,
  });
});

/** `deniz` signs up passkey-first on a fresh `inst` (launched with no Worker: `passkeyOnlyEnv`); returns the credentials. */
const denizSignsUp = async (inst: Instance, t: string): Promise<{ section: Locator; credentials: VirtualCredential[] }> => {
  const section = await signInSection(inst.page);
  await expect(section.getByTestId("sign-in-aftermath")).toHaveCount(0);
  await expect(section.getByTestId("sign-in-passkey")).toHaveText(COPY_SIGN_IN_PASSKEY, { timeout: UI_MS });
  await screenshot(inst.page, t, `${inst.name}-fresh`);
  const url = await startPasskey(inst, section, "sign-in-passkey", 1);
  const page = await openPasskeyPage(url, "register");
  await page.getByTestId("passkey-name").fill(DENIZ.name);
  await page.getByTestId("passkey-email").fill(DENIZ.email);
  await screenshot(page, t, "sign-up-page");
  await page.getByTestId("passkey-go").click();
  await expect(page.getByTestId("auth-result"), `browser trail:\n${browser!.trail().join("\n")}`).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await expect(page.getByTestId("auth-detail")).toHaveText(`${DENIZ.name} · ${DENIZ.email}`);
  await screenshot(page, t, "sign-up-done");
  await expectSignedInAs(section, DENIZ);
  await screenshot(inst.page, t, `${inst.name}-signed-in`);
  const credentials = await browser!.credentials();
  expect(credentials.length).toBe(1);
  return { section, credentials };
};

test("passkey-first-deniz", async () => {
  const t = "passkey-first-deniz";
  await startAuthRig();
  const c = track(await launchInstance("C", { env: passkeyOnlyEnv() }));
  // The spec passes no `AFTERMATH_AUTH_URL`; unset, the app would use the live Worker
  // (https://auth.getaftermath.co). The runner's `none` default keeps this a Mac with no Worker:
  // no "Sign in with Aftermath" (checked in `denizSignsUp`), passkey-first sign-up instead.
  const mainAuthUrl = await c.app.evaluate(() => process.env.AFTERMATH_AUTH_URL ?? null);
  expect(mainAuthUrl, "a launch with no Worker never points at auth.getaftermath.co").toBe("none");
  const { credentials } = await denizSignsUp(c, t);
  const rows = authRows(c);
  expect(rows.users).toEqual([{ name: DENIZ.name, email: DENIZ.email }]);
  expect(rows.sessions).toBe(1);
  // No Worker account: a passkey-only owner.
  expect(rows.accounts).toEqual([]);
  const keys = passkeyRows(c);
  expect(keys.map((k) => k.userId)).toEqual(userIds(c));
  expect(keys[0]!.credentialID).toBe(credentialIdOf(credentials[0]!));
  expect(bindingMethods(c)).toEqual(["passkey"]);
  const hits = noSecretsLeft(c, [...browser!.sessionTokens(), ...browser!.attemptCookies(), ...(await capturedUrls(c)).map(attemptOf)]);
  evidence(t, { users: rows.users, sessions: rows.sessions, workerAccounts: rows.accounts.length, passkeys: keys.length, method: "passkey", secretHits: hits });
});

test("passkey-first-refused-after-owner", async () => {
  const t = "passkey-first-refused-after-owner";
  await startAuthRig();
  const c = track(await launchInstance("C", { env: passkeyOnlyEnv() }));
  const { section, credentials } = await denizSignsUp(c, t);
  const owner = userIds(c);
  await signOutOf(section);
  await screenshot(c.page, t, "signed-out");

  // With an owner, the passkey page only signs in: it offers no sign-up.
  const url = await startPasskey(c, section, "sign-in-passkey", 2);
  const page = await openPasskeyPage(url, "authenticate");
  await expect(page.getByTestId("passkey-name")).toHaveCount(0);
  await screenshot(page, t, "sign-in-only");
  const origin = `http://localhost:${await c.serverPort()}`;
  // A second passkey-first sign-up, inside this live attempt, from the page itself.
  const fromPage = await page.evaluate(async (base) => {
    const context = JSON.stringify({ name: "Second Person", email: "second@e2e.aftermath.test" });
    const options = await fetch(`${base}/api/auth/passkey/generate-register-options?context=${encodeURIComponent(context)}`);
    const verify = await fetch(`${base}/api/auth/passkey/verify-registration`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ response: { id: "x", rawId: "x", type: "public-key", response: { clientDataJSON: "e30", attestationObject: "e30" } }, createSession: true }),
    });
    return { options: options.status, verify: verify.status };
  }, origin);
  expect(fromPage.options).toBe(HTTP_NOT_FOUND);
  expect(fromPage.verify).toBe(HTTP_NOT_FOUND);
  // The same from another process holding the attempt id (it was in the URL).
  const fromProcess: Record<string, number> = {};
  for (const [method, path] of PASSKEY_ROUTES.filter(([, p]) => p.includes("regist"))) {
    const res = await fetch(`${origin}${path}`, { method, headers: { cookie: attemptCookieHeader(attemptOf(url)), origin, "content-type": "application/json" }, ...(method === "POST" ? { body: "{}" } : {}) });
    fromProcess[`${method} ${path}`] = res.status;
    expect(res.status, path).toBe(HTTP_NOT_FOUND);
  }
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false");
  expect(userIds(c)).toEqual(owner);
  expect(passkeyRows(c).length).toBe(1);
  expect(authRows(c).sessions).toBe(0);

  // The owner's own passkey still signs in (the page works; only sign-up is closed).
  await section.getByTestId("sign-in-cancel").click();
  const again = await startPasskey(c, section, "sign-in-passkey", 3);
  const signIn = await openPasskeyPage(again, "authenticate", credentials);
  await signIn.getByTestId("passkey-go").click();
  await expect(signIn.getByTestId("auth-result")).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await expectSignedInAs(section, DENIZ);
  await screenshot(c.page, t, "owner-signed-in-again");
  expect(userIds(c)).toEqual(owner);

  const hits = noSecretsLeft(c, [...browser!.sessionTokens(), ...browser!.attemptCookies(), ...(await capturedUrls(c)).map(attemptOf)]);
  evidence(t, { secondSignUpFromPage: fromPage, secondSignUpFromProcess: fromProcess, users: userIds(c).length, passkeys: passkeyRows(c).length, secretHits: hits });
});

const HTTP_BAD_REQUEST = 400;
const b64urlToText = (value: string): string => Buffer.from(value, "base64url").toString("utf8");

test("passkey-other-port-refused", async () => {
  const t = "passkey-other-port-refused";
  await startAuthRig();
  const a = track(await launchInstance("A", { env: authEnv() }));
  const { section, credentials, captured } = await ownerWithPasskey(a, t);
  await signOutOf(section);
  const port = await a.serverPort();
  const origin = `http://localhost:${port}`;

  // Another local web server: a page on another `localhost` port.
  const evil = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>other port</title><p>another localhost app</p>");
  });
  await new Promise<void>((done) => evil.listen(0, "127.0.0.1", done));
  const evilOrigin = `http://localhost:${(evil.address() as AddressInfo).port}`;
  try {
    const url = await startPasskey(a, section, "sign-in-passkey", captured + 1);
    const page = await openPasskeyPage(url, "authenticate", credentials);
    // A's own challenge for this attempt...
    const options = await page.evaluate(async () => (await fetch("/api/auth/passkey/generate-authenticate-options")).json() as Promise<{ challenge: string }>);
    expect(typeof options.challenge).toBe("string");
    // ...signed by the same passkey on a page of another localhost port (same browser, same jar).
    await page.goto(evilOrigin);
    const assertion = await page.evaluate(async (challenge) => {
      const toBytes = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (ch) => ch.charCodeAt(0));
      const toB64url = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      const cred = (await navigator.credentials.get({ publicKey: { challenge: toBytes(challenge), rpId: "localhost", userVerification: "required" } })) as PublicKeyCredential;
      const r = cred.response as AuthenticatorAssertionResponse;
      return {
        id: cred.id,
        rawId: toB64url(cred.rawId),
        type: cred.type,
        response: {
          clientDataJSON: toB64url(r.clientDataJSON),
          authenticatorData: toB64url(r.authenticatorData),
          signature: toB64url(r.signature),
          userHandle: r.userHandle === null ? undefined : toB64url(r.userHandle),
        },
        clientExtensionResults: {},
        authenticatorAttachment: "platform",
      };
    }, options.challenge);
    const clientData = JSON.parse(b64urlToText(assertion.response.clientDataJSON)) as { origin: string; challenge: string };
    expect(clientData.origin).toBe(evilOrigin);
    expect(clientData.challenge).toBe(options.challenge);
    await screenshot(page, t, "other-port-page");
    // Handed to A as A's own page would (A's origin, the browser's cookies): refused.
    const res = await page.context().request.post(`${origin}/api/auth/passkey/verify-authentication`, {
      headers: { origin, "content-type": "application/json" },
      data: { response: assertion },
      maxRedirects: 0,
    });
    const status = res.status();
    expect(status).toBe(HTTP_BAD_REQUEST);
    // Refused by the origin check (Better Auth's, pinned to this server's origin), not by anything else.
    const originRefusal = `Unexpected authentication response origin "${evilOrigin}"`;
    await expect.poll(() => a.output().includes(originRefusal), { timeout: UI_MS }).toBe(true);
    await a.page.waitForTimeout(UI_MS / 10);
    await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false");
    expect(authRows(a).sessions).toBe(0);
    await screenshot(a.page, t, "app-still-signed-out");

    // Control: the same passkey on A's own page signs in.
    await section.getByTestId("sign-in-cancel").click();
    const control = await startPasskey(a, section, "sign-in-passkey", captured + 2);
    const good = await openPasskeyPage(control, "authenticate", credentials);
    await good.getByTestId("passkey-go").click();
    await expect(good.getByTestId("auth-result")).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
    await expectSignedInAs(section, FAKE_ACCOUNTS.owner);

    const hits = noSecretsLeft(a, [...browser!.sessionTokens(), ...browser!.attemptCookies(), ...workerTokensSoFar(), ...(await capturedUrls(a)).map(attemptOf)]);
    evidence(t, { assertionOrigin: "other localhost port", expectedOrigin: "this server's port", otherPortStatus: status, refusedBy: "origin check", sessionsAfterRefusal: 0, controlSignedIn: true, secretHits: hits });
  } finally {
    await new Promise<void>((done) => evil.close(() => done()));
  }
});

test("passkey-unbound-page", async () => {
  const t = "passkey-unbound-page";
  await startAuthRig();
  // No Worker: the Mac with no owner offers passkey-first sign-up (the "register" page below).
  const a = track(await launchInstance("A", { env: passkeyOnlyEnv() }));
  const section = await signInSection(a.page);
  await expect(section.getByTestId("sign-in-passkey")).toBeVisible({ timeout: UI_MS });
  const port = await a.serverPort();
  const origin = `http://localhost:${port}`;
  const before = { users: userIds(a).length, passkeys: passkeyRows(a).length, sessions: authRows(a).sessions };

  // 1. `/auth/begin` with no attempt, and with a made-up one: no ceremony.
  const pages: Record<string, string> = {};
  for (const [label, url] of [
    ["no-attempt", `${origin}/auth/begin`],
    ["made-up", `${origin}/auth/begin?attempt=${randomBytes(32).toString("base64url")}`],
  ] as const) {
    const page = await browser!.follow(url);
    await expect(page.getByTestId("auth-result")).toHaveText(PAGE_DIDNT_FINISH, { timeout: UI_MS });
    await expect(page.getByTestId("passkey-go")).toHaveCount(0);
    pages[label] = PAGE_DIDNT_FINISH;
    await screenshot(page, t, label);
  }

  // 2. A dead attempt (cancelled before its page opened): no ceremony either.
  const dead = await startPasskey(a, section, "sign-in-passkey", 1);
  await section.getByTestId("sign-in-cancel").click();
  await expect(section.getByTestId("sign-in-pending")).toHaveCount(0, { timeout: UI_MS });
  const deadPage = await browser!.follow(dead);
  await expect(deadPage.getByTestId("auth-result")).toHaveText(PAGE_DIDNT_FINISH, { timeout: UI_MS });
  await expect(deadPage.getByTestId("passkey-go")).toHaveCount(0);
  pages["dead-attempt"] = PAGE_DIDNT_FINISH;
  await screenshot(deadPage, t, "dead-attempt");

  // 3. Another process on every passkey route: no cookie, a forged cookie, the dead attempt's id.
  const live = await startPasskey(a, section, "sign-in-passkey", 2);
  const probes: Record<string, number> = {};
  const probe = async (label: string, cookie: string | undefined): Promise<void> => {
    for (const [method, path] of PASSKEY_ROUTES) {
      const res = await fetch(`${origin}${path}`, {
        method,
        headers: { origin, "content-type": "application/json", ...(cookie === undefined ? {} : { cookie }) },
        ...(method === "POST" ? { body: JSON.stringify({ response: {} }) } : {}),
        redirect: "manual",
      });
      probes[`${label} ${method} ${path}`] = res.status;
      expect(res.status, `${label} ${method} ${path}`).toBe(HTTP_NOT_FOUND);
    }
  };
  await probe("no-cookie", undefined);
  await probe("forged-cookie", attemptCookieHeader(randomBytes(32).toString("base64url")));
  await probe("dead-attempt-id", attemptCookieHeader(attemptOf(dead)));
  // A live attempt the browser never opened: its id alone is no ceremony.
  await probe("unopened-live-attempt-id", attemptCookieHeader(attemptOf(live)));
  // Opened in the browser: the id from the URL (a tool that read the browser's history) still is not the cookie.
  const livePage = await openPasskeyPage(live, "register");
  await probe("opened-attempt-id", attemptCookieHeader(attemptOf(live)));
  await screenshot(livePage, t, "live-page");
  await section.getByTestId("sign-in-cancel").click();
  // The cancelled page's own cookie no longer opens a route either.
  const leftover = await livePage.evaluate(async () => (await fetch("/api/auth/passkey/generate-register-options")).status);
  expect(leftover).toBe(HTTP_NOT_FOUND);
  probes["cancelled-page GET /api/auth/passkey/generate-register-options"] = leftover;

  await a.page.waitForTimeout(UI_MS / 10);
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false");
  await expect(section.getByTestId("sign-in-account")).toHaveText(COPY_NOT_SIGNED_IN);
  const after = { users: userIds(a).length, passkeys: passkeyRows(a).length, sessions: authRows(a).sessions };
  expect(after).toEqual(before);
  expect(after).toEqual({ users: 0, passkeys: 0, sessions: 0 });
  await screenshot(a.page, t, "app-unchanged");

  const hits = noSecretsLeft(a, [...browser!.attemptCookies(), attemptOf(dead), attemptOf(live)]);
  evidence(t, { pages, probes, before, after, secretHits: hits });
});

// ---------------------------------------------------------------- Task 3, fix round 1
//
// How this can still fail (written before the fix):
// - with an auth Worker set (`AFTERMATH_AUTH_URL`), a Mac with no owner still offers passkey-first
//   sign-up (spec Goal 1: the first owner is made by a passkey only when there is no Worker), so a
//   process that read a begin URL could take the owner slot with a software authenticator and no
//   account;
// - a passkey-first owner has no way to connect an Aftermath account: an account sign-in is refused
//   and nothing links it (spec: the account stays available as recovery), or linking happens
//   implicitly, by a matching (self-asserted, unverified) email, without the owner asking;
// - a lost passkey cannot be removed, or the last way to sign in can be (the account is locked out);
// - a failure between making the passkey-first account and storing its passkey leaves an account
//   with no credential that counts as the owner: the owner slot is taken for good;
// - a page on another localhost port (same-site, so it gets the Strict cookie) replaces the
//   attempt's challenge with a simple GET;
// - an authenticator that did not verify the user is accepted; a verify body is accepted twice;
// - an add-passkey attempt still works once this Mac signed out.

const COPY_LINK_ACCOUNT = "Connect Aftermath account";
const PAGE_ACCOUNT_CONNECTED = "Account connected";
const COPY_LAST_CREDENTIAL = "This is your only way to sign in. Add another passkey, or connect your Aftermath account first.";

/** Passkey-first sign-up of `who` on `inst` (attempt `n`); returns the credentials. */
const signUpPasskeyFirst = async (inst: Instance, section: Locator, who: { name: string; email: string }, n: number, t: string): Promise<VirtualCredential[]> => {
  const url = await startPasskey(inst, section, "sign-in-passkey", n);
  const page = await openPasskeyPage(url, "register");
  await page.getByTestId("passkey-name").fill(who.name);
  await page.getByTestId("passkey-email").fill(who.email);
  await page.getByTestId("passkey-go").click();
  await expect(page.getByTestId("auth-result"), `browser trail:\n${browser!.trail().join("\n")}`).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await screenshot(page, t, `sign-up-${n}`);
  await expectSignedInAs(section, who);
  return browser!.credentials();
};

/** Signs in with a passkey (attempt `n`) holding `credentials`. */
const passkeySignIn = async (inst: Instance, section: Locator, credentials: readonly VirtualCredential[], n: number): Promise<void> => {
  const url = await startPasskey(inst, section, "sign-in-passkey", n);
  const page = await openPasskeyPage(url, "authenticate", credentials);
  await page.getByTestId("passkey-go").click();
  await expect(page.getByTestId("auth-result"), `browser trail:\n${browser!.trail().join("\n")}`).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
};

/** In a page of this server's origin: A's options, an assertion for them, and the verify answer. */
const manualAssertion = (page: Page, opts: { userVerification: "required" | "discouraged"; post: boolean }) =>
  page.evaluate(async ({ userVerification, post }) => {
    const toBytes = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (ch) => ch.charCodeAt(0));
    const toB64url = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const options = (await (await fetch("/api/auth/passkey/generate-authenticate-options")).json()) as { challenge: string };
    const cred = (await navigator.credentials.get({ publicKey: { challenge: toBytes(options.challenge), rpId: "localhost", userVerification } })) as PublicKeyCredential;
    const r = cred.response as AuthenticatorAssertionResponse;
    const body = {
      response: {
        id: cred.id,
        rawId: toB64url(cred.rawId),
        type: cred.type,
        response: {
          clientDataJSON: toB64url(r.clientDataJSON),
          authenticatorData: toB64url(r.authenticatorData),
          signature: toB64url(r.signature),
          userHandle: r.userHandle === null ? undefined : toB64url(r.userHandle),
        },
        clientExtensionResults: {},
        authenticatorAttachment: "platform",
      },
    };
    if (!post) return { challenge: options.challenge, body: JSON.stringify(body), status: 0 };
    const res = await fetch("/api/auth/passkey/verify-authentication", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { challenge: options.challenge, body: JSON.stringify(body), status: res.status };
  }, opts);

const postVerify = (page: Page, body: string) =>
  page.evaluate(async (b) => (await fetch("/api/auth/passkey/verify-authentication", { method: "POST", headers: { "content-type": "application/json" }, body: b })).status, body);

// The Worker is set at launch now (no Settings field), so the old "attempt opened before the client
// was saved" step has no counterpart; the rule itself (no passkey-first with a Worker) is kept.
test("passkey-first-not-offered-with-account", async () => {
  const t = "passkey-first-not-offered-with-account";
  await startAuthRig();
  const c = track(await launchInstance("C", { env: authEnv() }));
  const section = await signInSection(c.page);
  // With a Worker, a Mac with no owner offers the Aftermath account only.
  await expect(section.getByTestId("sign-in-aftermath")).toBeVisible({ timeout: UI_MS });
  await expect(section.getByTestId("sign-in-passkey")).toHaveCount(0);
  const started = await rpcDetailed(c.page, "AuthStart", { method: "passkey", purpose: "sign-in" });
  expect(started.ok).toBe(false);
  expect((started as { ok: false; error: Record<string, unknown> | undefined }).error?.reason).toBe("method-unavailable");
  await screenshot(c.page, t, "account-only");
  expect(await capturedUrls(c)).toEqual([]);
  expect(userIds(c)).toEqual([]);
  expect(passkeyRows(c)).toEqual([]);
  const hits = noSecretsLeft(c, [...browser!.attemptCookies()]);
  evidence(t, { passkeyFirstWithWorker: "refused", authStartRefused: !started.ok, users: 0, secretHits: hits });
});

test("passkey-owner-links-account", async () => {
  const t = "passkey-owner-links-account";
  await startAuthRig();
  // Passkey-first needs a Mac with no Worker; the Worker is set at the next launch.
  let c = track(await launchInstance("C", { env: passkeyOnlyEnv() }));
  let section = await signInSection(c.page);
  // The passkey-first owner claims Ayşe's email (self-asserted, unverified).
  const who = { name: DENIZ.name, email: FAKE_ACCOUNTS.ayse.email };
  const credentials = await signUpPasskeyFirst(c, section, who, 1, t);
  const owner = userIds(c);
  await signOutOf(section);
  c = track(await relaunchInstance(c, { env: { AFTERMATH_AUTH_URL: issuer!.authUrl } }));
  section = await signInSection(c.page);
  await expect(section.getByTestId("sign-in-aftermath")).toBeVisible({ timeout: UI_MS });

  // No implicit linking: the account as Ayşe (same email, verified by the Worker) is refused.
  const refusedUrl = await startAccount(c, section, 1);
  issuer!.setNextLogin("ayse");
  const refused = await browser!.follow(refusedUrl);
  await expect(refused.getByTestId("auth-result")).toHaveText(PAGE_REFUSED, { timeout: UI_MS });
  await screenshot(refused, t, "implicit-link-refused");
  expect(authRows(c).accounts).toEqual([]);
  expect(userIds(c)).toEqual(owner);

  // Signed in with the passkey, the owner connects the Aftermath account on purpose.
  await passkeySignIn(c, section, credentials, 2);
  await expectSignedInAs(section, who);
  await expect(section.getByTestId("link-account")).toHaveText(COPY_LINK_ACCOUNT, { timeout: UI_MS });
  await screenshot(c.page, t, "link-offered");
  await section.getByTestId("link-account").click();
  await expect(section.getByTestId("sign-in-pending")).toBeVisible({ timeout: UI_MS });
  const linkUrl = await nthCapturedUrl(c, 3);
  issuer!.setNextLogin("ayse");
  const linked = await browser!.follow(linkUrl);
  await expect(linked.getByTestId("auth-result"), `browser trail:\n${browser!.trail().join("\n")}`).toHaveText(PAGE_ACCOUNT_CONNECTED, { timeout: UI_MS });
  await screenshot(linked, t, "linked-browser");
  await expect(section.getByTestId("sign-in-pending")).toHaveCount(0, { timeout: UI_MS });
  await expect(section.getByTestId("link-account")).toHaveCount(0, { timeout: UI_MS });
  await expect(section.getByTestId("account-connection")).toHaveAttribute("data-connected", "true", { timeout: UI_MS });
  await expectSignedInAs(section, who);
  expect(bindingMethods(c)).toEqual(["passkey"]);
  expect(authRows(c).accounts.map((a) => a.accountId)).toEqual([FAKE_ACCOUNTS.ayse.sub]);
  expect(userIds(c)).toEqual(owner);

  // Recovery: signed out, the Aftermath account signs the owner in.
  await signOutOf(section);
  const recoverUrl = await startAccount(c, section, 4);
  issuer!.setNextLogin("ayse");
  const recovered = await browser!.follow(recoverUrl);
  await expect(recovered.getByTestId("auth-result"), `browser trail:\n${browser!.trail().join("\n")}`).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await expectSignedInAs(section, who);
  expect(userIds(c)).toEqual(owner);
  expect(bindingMethods(c)).toEqual(["account"]);
  await screenshot(c.page, t, "recovered-with-account");
  const hits = noSecretsLeft(c, [...browser!.sessionTokens(), ...browser!.attemptCookies(), ...workerTokensSoFar(), ...(await capturedUrls(c)).map(attemptOf)]);
  evidence(t, { implicitLinkSameEmail: "refused", explicitLink: PAGE_ACCOUNT_CONNECTED, linkedSub: "ayse", recoveredWithAccount: true, users: 1, secretHits: hits });
});

test("passkey-delete", async () => {
  const t = "passkey-delete";
  await startAuthRig();
  const c = track(await launchInstance("C", { env: passkeyOnlyEnv() }));
  const section = await signInSection(c.page);
  const first = await signUpPasskeyFirst(c, section, DENIZ, 1, t);
  // A second passkey, on another authenticator.
  const url = await startPasskey(c, section, "add-passkey", 2);
  const page = await openPasskeyPage(url, "add");
  await page.getByTestId("passkey-go").click();
  await expect(page.getByTestId("auth-result")).toHaveText(PAGE_PASSKEY_ADDED, { timeout: UI_MS });
  const second = await browser!.credentials();
  const rows = section.getByTestId("passkey-row");
  await expect(rows).toHaveCount(2, { timeout: UI_MS });
  await screenshot(c.page, t, "two-passkeys");

  // The first passkey is deleted.
  const firstId = credentialIdOf(first[0]!);
  await section.locator(`[data-testid="passkey-row"][data-credential="${firstId}"]`).getByTestId("passkey-delete").click();
  await expect(rows).toHaveCount(1, { timeout: UI_MS });
  expect(passkeyRows(c).map((r) => r.credentialID)).toEqual([credentialIdOf(second[0]!)]);
  await screenshot(c.page, t, "one-left");

  // The last one, with no Aftermath account connected, is refused with copy.
  await rows.first().getByTestId("passkey-delete").click();
  await expect(section.getByTestId("passkey-delete-refused")).toHaveText(COPY_LAST_CREDENTIAL, { timeout: UI_MS });
  await expect(rows).toHaveCount(1);
  expect(passkeyRows(c).length).toBe(1);
  const direct = await rpcDetailed(c.page, "DeletePasskey", { id: passkeyRowIds(c)[0]! });
  expect(direct.ok).toBe(false);
  expect(passkeyRows(c).length).toBe(1);
  await screenshot(c.page, t, "last-refused");

  // The deleted passkey no longer signs in; the kept one does.
  await signOutOf(section);
  const gone = await startPasskey(c, section, "sign-in-passkey", 3);
  const gonePage = await openPasskeyPage(gone, "authenticate", first);
  await gonePage.getByTestId("passkey-go").click();
  await expect(gonePage.getByTestId("auth-result")).toHaveText(PAGE_DIDNT_FINISH, { timeout: UI_MS });
  expect(authRows(c).sessions).toBe(0);
  await passkeySignIn(c, section, second, 4);
  await expectSignedInAs(section, DENIZ);
  const hits = noSecretsLeft(c, [...browser!.attemptCookies(), ...(await capturedUrls(c)).map(attemptOf)]);
  evidence(t, { deleted: 1, lastRefused: COPY_LAST_CREDENTIAL, directDeleteOfLastRefused: !direct.ok, deletedPasskeySignsIn: false, keptPasskeySignsIn: true, secretHits: hits });
});

test("passkey-first-atomic", async () => {
  const t = "passkey-first-atomic";
  await startAuthRig();
  const failDir = mkdtempSync(join(tmpdir(), "aftermath-passkey-fail-"));
  const failFile = join(failDir, "fail");
  writeFileSync(failFile, "1");
  try {
    const c = track(await launchInstance("C", { env: passkeyOnlyEnv({ AFTERMATH_TEST_FAIL_PASSKEY_INSERT_FILE: failFile }) }));
    const section = await signInSection(c.page);
    // The passkey insert fails after the account was made: nothing of it may stay.
    const url = await startPasskey(c, section, "sign-in-passkey", 1);
    const page = await openPasskeyPage(url, "register");
    await page.getByTestId("passkey-name").fill(DENIZ.name);
    await page.getByTestId("passkey-email").fill(DENIZ.email);
    await page.getByTestId("passkey-go").click();
    await expect(page.getByTestId("auth-result")).toHaveText(PAGE_DIDNT_FINISH, { timeout: UI_MS });
    await screenshot(page, t, "insert-failed");
    await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false");
    expect(userIds(c)).toEqual([]);
    expect(passkeyRows(c)).toEqual([]);
    expect(authRows(c).sessions).toBe(0);
    // The owner slot is still open: the same person signs up once the store works again.
    rmSync(failFile);
    await expect(section.getByTestId("sign-in-passkey")).toBeVisible({ timeout: UI_MS });
    await signUpPasskeyFirst(c, section, DENIZ, 2, t);
    expect(userIds(c).length).toBe(1);
    expect(passkeyRows(c).length).toBe(1);
    await screenshot(c.page, t, "signed-up-after");
    evidence(t, { failedSignUpLeft: { users: 0, passkeys: 0, sessions: 0 }, ownerSlotOpenAfterFailure: true });
  } finally {
    rmSync(failDir, { recursive: true, force: true });
  }
});

test("passkey-other-port-cannot-replace-challenge", async () => {
  const t = "passkey-other-port-cannot-replace-challenge";
  await startAuthRig();
  const a = track(await launchInstance("A", { env: authEnv() }));
  const { section, credentials } = await ownerWithPasskey(a, t);
  await signOutOf(section);
  const port = await a.serverPort();
  const evil = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>other port</title><p>another localhost app</p>");
  });
  await new Promise<void>((done) => evil.listen(0, "127.0.0.1", done));
  const evilOrigin = `http://localhost:${(evil.address() as AddressInfo).port}`;
  try {
    const url = await startPasskey(a, section, "sign-in-passkey", 3);
    const page = await openPasskeyPage(url, "authenticate", credentials);
    const ours = await manualAssertion(page, { userVerification: "required", post: false });
    // A page on another localhost port is same-site: the browser sends it the Strict cookie.
    const other = await page.context().newPage();
    await other.goto(evilOrigin);
    await other.evaluate(async (base) => {
      await fetch(`${base}/api/auth/passkey/generate-authenticate-options`, { credentials: "include", mode: "no-cors" }).catch(() => undefined);
      await fetch(`${base}/api/auth/passkey/generate-authenticate-options`, { credentials: "include" }).catch(() => undefined);
    }, `http://localhost:${port}`);
    await screenshot(other, t, "other-port");
    // Had either request reached Better Auth, the attempt's challenge would be another one now.
    const status = await postVerify(page, ours.body);
    expect(status).toBe(200);
    await page.goto(`http://localhost:${port}/auth/done`);
    await expect(page.getByTestId("auth-result")).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
    await expectSignedInAs(section, FAKE_ACCOUNTS.owner);
    evidence(t, { otherPortRequests: 2, challengeKept: true, verifyStatus: status });
  } finally {
    await new Promise<void>((done) => evil.close(() => done()));
  }
});

test("passkey-uv-required", async () => {
  const t = "passkey-uv-required";
  await startAuthRig();
  const a = track(await launchInstance("A", { env: authEnv() }));
  const { section, credentials } = await ownerWithPasskey(a, t);
  await signOutOf(section);
  const url = await startPasskey(a, section, "sign-in-passkey", 3);
  const page = await browser!.follow(url);
  await browser!.addVirtualAuthenticator(credentials, { userVerified: false });
  await expect(page.getByTestId("passkey-ceremony")).toHaveAttribute("data-mode", "authenticate", { timeout: UI_MS });
  const result = await manualAssertion(page, { userVerification: "discouraged", post: true });
  expect(result.status).toBe(HTTP_BAD_REQUEST);
  await expect.poll(() => a.output().includes("User verification required, but user could not be verified"), { timeout: UI_MS }).toBe(true);
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false");
  expect(authRows(a).sessions).toBe(0);
  await screenshot(a.page, t, "refused");
  evidence(t, { userVerified: false, status: result.status, refusedBy: "user verification", sessions: 0 });
});

test("passkey-verify-replay-refused", async () => {
  const t = "passkey-verify-replay-refused";
  await startAuthRig();
  const a = track(await launchInstance("A", { env: authEnv() }));
  const { section, credentials } = await ownerWithPasskey(a, t);
  await signOutOf(section);
  const port = await a.serverPort();
  const url = await startPasskey(a, section, "sign-in-passkey", 3);
  const page = await openPasskeyPage(url, "authenticate", credentials);
  const first = await manualAssertion(page, { userVerification: "required", post: true });
  expect(first.status).toBe(200);
  // Replayed in the same (now bound) attempt.
  const sameAttempt = await postVerify(page, first.body);
  expect(sameAttempt).toBe(HTTP_NOT_FOUND);
  await page.goto(`http://localhost:${port}/auth/done`);
  await expect(page.getByTestId("auth-result")).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await expectSignedInAs(section, FAKE_ACCOUNTS.owner);
  await signOutOf(section);
  // Replayed inside a new live attempt (after its own options were handed out, too).
  const again = await startPasskey(a, section, "sign-in-passkey", 4);
  const next = await openPasskeyPage(again, "authenticate", credentials);
  const newAttempt = await postVerify(next, first.body);
  expect(newAttempt).toBe(HTTP_NOT_FOUND);
  await next.evaluate(async () => (await fetch("/api/auth/passkey/generate-authenticate-options")).status);
  const afterOptions = await postVerify(next, first.body);
  expect(afterOptions).toBe(HTTP_NOT_FOUND);
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false");
  expect(authRows(a).sessions).toBe(0);
  await screenshot(a.page, t, "replays-refused");
  evidence(t, { firstStatus: first.status, replaySameAttempt: sameAttempt, replayNewAttempt: newAttempt, replayAfterNewOptions: afterOptions, sessions: 0 });
});

test("passkey-add-signed-out-refused", async () => {
  const t = "passkey-add-signed-out-refused";
  await startAuthRig();
  const a = track(await launchInstance("A", { env: authEnv() }));
  const section = await readySignIn(a);
  await signInWithAccount(a, section, "owner", 1, t);
  // An add-passkey attempt opened while signed in; this Mac signs out before its page opens.
  const started = await rpcDetailed(a.page, "AuthStart", { method: "passkey", purpose: "add-passkey" });
  expect(started.ok).toBe(true);
  const url = (started as { ok: true; value: { url: string } }).value.url;
  const signedOut = await rpcDetailed(a.page, "SignOut", {});
  expect(signedOut.ok).toBe(true);
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false", { timeout: UI_MS });
  const page = await browser!.follow(url);
  await expect(page.getByTestId("auth-result")).toHaveText(PAGE_DIDNT_FINISH, { timeout: UI_MS });
  await expect(page.getByTestId("passkey-go")).toHaveCount(0);
  // With the browser's cookies (the refused page's CSP allows no fetch from the page itself).
  const route = (await page.context().request.get(`http://localhost:${await a.serverPort()}/api/auth/passkey/generate-register-options`, { maxRedirects: 0 })).status();
  expect(route).toBe(HTTP_NOT_FOUND);
  // And none can be opened while signed out.
  const refused = await rpcDetailed(a.page, "AuthStart", { method: "passkey", purpose: "add-passkey" });
  expect(refused.ok).toBe(false);
  expect((refused as { ok: false; error: Record<string, unknown> | undefined }).error?.reason).toBe("not-signed-in");
  expect(passkeyRows(a)).toEqual([]);
  await screenshot(page, t, "refused-page");
  evidence(t, { pageAfterSignOut: PAGE_DIDNT_FINISH, registerRoute: route, authStartWhileSignedOut: "not-signed-in", passkeys: 0 });
});

// The local step's errors land on the Worker's branded page too, with a next step: a login
// cancelled at the Worker (OAuth `access_denied` back to the loopback callback), and a callback
// whose `state` is not the attempt's. Nobody is signed in, and no URL carries a code or token.
test("signin-local-errors-end-on-worker-page", async () => {
  const t = "signin-local-errors-end-on-worker-page";
  await startAuthRig();
  const a = track(await launchInstance("A", { env: authEnv() }));
  const section = await readySignIn(a);
  const results: Record<string, string> = {};
  for (const [n, kind] of [[1, "cancelled"], [2, "failed"]] as const) {
    const url = await startAccount(a, section, n);
    // No login is set: the Worker's page waits, as it would while the person decides.
    const page = await browser!.follow(url);
    await expect(page.getByTestId("fake-worker-waiting")).toBeVisible({ timeout: UI_MS });
    const asked = issuer!.authorizeQueries().at(-1)!;
    const back = new URL(asked.get("redirect_uri")!);
    back.searchParams.set("state", kind === "cancelled" ? asked.get("state")! : "not-the-attempts-state");
    if (kind === "cancelled") back.searchParams.set("error", "access_denied");
    else back.searchParams.set("code", "forged-code");
    await page.goto(back.toString());
    await expect(page.getByTestId("auth-result")).toHaveText(PAGE_DIDNT_FINISH, { timeout: UI_MS });
    await expectWorkerDone(page, kind);
    await expect(page.locator("p.next")).toContainText("choose Sign in to start again");
    results[kind] = page.url();
    await screenshot(page, t, `browser-${kind}`);
    await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false", { timeout: UI_MS });
    // The app's own copy of the attempt ended: the screen offers Sign in again.
    if (await section.getByTestId("sign-in-cancel").isVisible()) await section.getByTestId("sign-in-cancel").click();
    await expect(section.getByTestId("sign-in-aftermath")).toBeVisible({ timeout: UI_MS });
    await page.close();
  }
  expect(issuer!.refreshTokens()).toEqual([]);
  evidence(t, { landed: results, doneUrls: issuer!.doneUrls() });
});
