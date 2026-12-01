// Phase 14 (remote access), Task 1: secrets at rest. The desktop main holds a 32-byte data key and
// the owner's Google OAuth client in the Keychain (Electron `safeStorage`), as ciphertext files
// under `<dataDir>/keychain/`; the server gets them in its config message and keeps the Google
// client in memory only. Tests never reach the real Keychain: `AFTERMATH_TEST_KEYCHAIN` points the
// main at a file-backed stand-in, and a main-process probe refuses and counts any real call.
//
// How this can fail (written before the code):
// - the client secret lands in plain text somewhere on disk: the database (or its WAL), a log, a
//   settings row, the Electron profile (Local Storage, a form cache), the stand-in dir;
// - the secret reaches stdout/stderr (a logged config message, an error naming it);
// - the Keychain file holds the secret readable (the "encryption" is an encoding);
// - the saved client is gone after a relaunch, or the data key changes on every launch (every
//   sealed value would then be lost);
// - `window.aftermath` gains a key (the renderer's surface widens beyond `serverUrl` and `token`);
// - Clear leaves the ciphertext behind, or the app still says it is configured;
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
import { openSettings } from "./helpers/phase9";
import {
  BOOT_FAILED_TITLE,
  DATA_KEY_BYTES,
  DATA_KEY_FILE,
  DB_FILE,
  disposeInstances,
  GOOGLE_CLIENT_FILE,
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
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { FAKE_ACCOUNTS, FAKE_CLIENT, type FakeAccountName, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { openBoardViaKey } from "./helpers/board";
import { send } from "./helpers/project";
import { openTerminalViaKey, run, waitForLine } from "./helpers/terminal";

const { screenshot, evidence, record, writeReport } = p14;
const SECTION_TITLE = "Sign-in";
const COPY_CONFIGURED = "Google sign-in is set up";
const COPY_NOT_CONFIGURED = "Google sign-in is not set up";

let live: Instance[] = [];
const track = (inst: Instance): Instance => {
  live.push(inst);
  return inst;
};

test.describe.configure({ mode: "serial" });

test.afterEach(async () => {
  const info = test.info();
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeInstances(live);
  live = [];
});

test.afterAll(() => writeReport());

/** A client pair the test made up: unique per run, so a hit can only come from this test. */
const madeUpClient = () => ({
  clientId: `${randomBytes(8).toString("hex")}-e2e.apps.googleusercontent.com`,
  clientSecret: `GOCSPX-e2e-${randomBytes(16).toString("hex")}`,
});

const signInSection = async (page: Page): Promise<Locator> => {
  const panel = await openSettings(page);
  const section = panel.getByTestId("settings-sign-in");
  await expect(section).toBeVisible({ timeout: UI_MS });
  await expect(section.getByRole("heading", { name: SECTION_TITLE })).toBeVisible();
  return section;
};

const saveClient = async (section: Locator, client: { clientId: string; clientSecret: string }) => {
  await section.getByTestId("google-client-id").fill(client.clientId);
  await section.getByTestId("google-client-secret").fill(client.clientSecret);
  await section.getByTestId("google-client-save").click();
  await expect(section.getByTestId("google-client-status")).toHaveAttribute("data-configured", "true", { timeout: UI_MS });
  await expect(section.getByTestId("google-client-status")).toHaveText(COPY_CONFIGURED);
  // The fields are emptied once saved: the secret does not stay in the page.
  await expect(section.getByTestId("google-client-secret")).toHaveValue("");
  await expect(section.getByTestId("google-client-id")).toHaveValue("");
};

const keychainFiles = (inst: Instance): { name: string; bytes: number }[] => {
  const dir = join(inst.dataDir, KEYCHAIN_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .map((name) => ({ name, bytes: statSync(join(dir, name)).size }));
};

const configured = (page: Page): Promise<boolean> =>
  page.evaluate(() => (window as unknown as { aftermathShell: { googleClientConfigured: () => Promise<boolean> } }).aftermathShell.googleClientConfigured());

const rendererSurface = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as { aftermath?: object; aftermathShell?: object };
    return {
      aftermath: Object.keys(w.aftermath ?? {}).sort(),
      shell: Object.keys(w.aftermathShell ?? {}).sort(),
    };
  });

test("secrets-google-client-in-keychain-only", async () => {
  const client = madeUpClient();
  let a = track(await launchInstance("A"));
  let section = await signInSection(a.page);
  await expect(section.getByTestId("google-client-status")).toHaveText(COPY_NOT_CONFIGURED);
  expect(await configured(a.page)).toBe(false);
  await screenshot(a.page, "secrets-google-client-in-keychain-only", "empty");

  await saveClient(section, client);
  await screenshot(a.page, "secrets-google-client-in-keychain-only", "saved");
  const filesAfterSave = keychainFiles(a);
  expect(filesAfterSave.map((f) => f.name)).toEqual([DATA_KEY_FILE, GOOGLE_CLIENT_FILE]);
  for (const f of filesAfterSave) expect(f.bytes).toBeGreaterThan(0);
  const dataKeyBefore = readFileSync(join(a.dataDir, KEYCHAIN_DIR, DATA_KEY_FILE));
  const hitsAfterSave = scanForSecrets(a, [client.clientSecret, client.clientId]);
  expect(hitsAfterSave).toEqual([]);
  // Explicitly: the database file was looked at (it exists) and holds neither.
  expect(existsSync(join(a.dataDir, DB_FILE))).toBe(true);
  const surface = await rendererSurface(a.page);
  expect(surface.aftermath).toEqual(["serverUrl", "token"]);
  expect(surface.shell).toEqual(expect.arrayContaining(["googleClientConfigured", "pickFolder", "setGoogleClient"]));

  a = track(await relaunchInstance(a));
  section = await signInSection(a.page);
  await expect(section.getByTestId("google-client-status")).toHaveText(COPY_CONFIGURED);
  const configuredAfterRelaunch = await configured(a.page);
  expect(configuredAfterRelaunch).toBe(true);
  await screenshot(a.page, "secrets-google-client-in-keychain-only", "relaunched");
  const dataKeyAfter = readFileSync(join(a.dataDir, KEYCHAIN_DIR, DATA_KEY_FILE));
  const dataKeyStable = dataKeyAfter.equals(dataKeyBefore);
  expect(dataKeyStable).toBe(true);
  const hitsAfterRelaunch = scanForSecrets(a, [client.clientSecret, client.clientId]);
  expect(hitsAfterRelaunch).toEqual([]);

  await section.getByTestId("google-client-clear").click();
  await expect(section.getByTestId("google-client-status")).toHaveAttribute("data-configured", "false", { timeout: UI_MS });
  await expect(section.getByTestId("google-client-status")).toHaveText(COPY_NOT_CONFIGURED);
  expect(await configured(a.page)).toBe(false);
  const filesAfterClear = keychainFiles(a);
  expect(filesAfterClear.map((f) => f.name)).toEqual([DATA_KEY_FILE]);
  await screenshot(a.page, "secrets-google-client-in-keychain-only", "cleared");

  evidence("secrets-google-client-in-keychain-only", {
    keychainFilesAfterSave: filesAfterSave,
    keychainFilesAfterClear: filesAfterClear,
    plaintextHitsAfterSave: hitsAfterSave,
    plaintextHitsAfterRelaunch: hitsAfterRelaunch,
    configuredAfterRelaunch,
    dataKeyStableAcrossRelaunch: dataKeyStable,
    windowAftermathKeys: surface.aftermath,
    aftermathShellKeys: surface.shell,
  });
});

test("secrets-no-keychain-outside-stand-in", async () => {
  // `-r` exists only on a stock Electron; the probe target's isolation is proven by
  // secrets-probe-keychain-is-stand-in instead.
  test.skip(target() === "packaged", "the packaged probe has no -r preload (see secrets-probe-keychain-is-stand-in)");
  const client = madeUpClient();
  const readProbe = (inst: Instance) =>
    inst.app.evaluate(
      (_electron, names) => {
        const g = globalThis as Record<string, unknown>;
        const calls = (g[names.calls] as { api: string }[] | undefined) ?? null;
        return { mark: g[names.mark] as { installed: boolean; replaced: string[] } | undefined, calls: calls?.map((c) => c.api) ?? null };
      },
      { calls: SAFE_STORAGE_CALLS_GLOBAL, mark: SAFE_STORAGE_MARK_GLOBAL },
    );

  let b = track(await launchInstance("B", { preload: [SAFE_STORAGE_PROBE] }));
  const first = await readProbe(b);
  // The probe is in place: every method that could reach the Keychain is the refusing counter.
  expect(first.mark?.installed).toBe(true);
  expect(first.mark?.replaced).toEqual(expect.arrayContaining(["encryptString", "decryptString", "isEncryptionAvailable"]));
  expect(first.calls).toEqual([]);
  // The data key was made through the stand-in (the boot did need the Keychain).
  expect(keychainFiles(b).map((f) => f.name)).toEqual([DATA_KEY_FILE]);
  expect(readdirSync(b.keychainDir).length).toBeGreaterThan(0);

  const section = await signInSection(b.page);
  await saveClient(section, client);
  await screenshot(b.page, "secrets-no-keychain-outside-stand-in", "saved");
  const afterSave = await readProbe(b);
  expect(afterSave.calls).toEqual([]);

  // A relaunch reads both ciphertexts back (decrypt path) with the probe still in place.
  b = track(await relaunchInstance(b));
  await expect((await signInSection(b.page)).getByTestId("google-client-status")).toHaveText(COPY_CONFIGURED);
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

// ---------------------------------------------------------------- Task 2: Google sign-in
//
// Better Auth on each instance's loopback listener, Google through the fake issuer
// (`AFTERMATH_TEST_OIDC_DISCOVERY`), the system browser stood in for by the capture browser
// (`AFTERMATH_TEST_OPEN_EXTERNAL=capture`: `openAuthUrl` records the URL, the test follows it).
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
// - the session token, an ID token or the attempt id lands in the database, a log or the output;
// - signing in locks local use (chat, board, terminal) behind sign-in;
// - `openAuthUrl` opens anything but the app's own `http://localhost:<port>/auth/…` (another port,
//   another path, another host spelling, https), handing an arbitrary URL to the OS;
// - the token guard's exemption for `/api/auth/*` and `/auth/*` lets a crafted path reach `/rpc`.

const AUTH_URLS_GLOBAL = "__aftermathAuthUrls";
const COPY_SIGN_IN_GOOGLE = "Sign in with Google";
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
  return { AFTERMATH_TEST_OIDC_DISCOVERY: issuer.discoveryUrl, AFTERMATH_TEST_OPEN_EXTERNAL: "capture", ...extra };
};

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

/** Settings → Sign-in with the fake issuer's client saved. */
const readySignIn = async (inst: Instance): Promise<Locator> => {
  const section = await signInSection(inst.page);
  await saveClient(section, FAKE_CLIENT);
  await expect(section.getByTestId("sign-in-google")).toHaveText(COPY_SIGN_IN_GOOGLE, { timeout: UI_MS });
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false");
  await expect(section.getByTestId("sign-in-account")).toHaveText(COPY_NOT_SIGNED_IN);
  return section;
};

/** Clicks `Sign in with Google`, checks the pending copy and returns the captured begin URL. */
const startGoogle = async (inst: Instance, section: Locator, n: number): Promise<string> => {
  await section.getByTestId("sign-in-google").click();
  await expect(section.getByTestId("sign-in-pending")).toHaveText(COPY_PENDING, { timeout: UI_MS });
  await expect(section.getByTestId("sign-in-cancel")).toBeVisible();
  const url = await nthCapturedUrl(inst, n);
  const match = BEGIN_URL.exec(url);
  expect(match).not.toBeNull();
  expect(Number(match![1])).toBe(await inst.serverPort());
  return url;
};

/** A full Google sign-in as `account`; returns the begin URL. */
const signInWithGoogle = async (inst: Instance, section: Locator, account: FakeAccountName, n: number, t: string): Promise<string> => {
  const url = await startGoogle(inst, section, n);
  issuer!.setNextLogin(account);
  const page = await browser!.follow(url);
  await expect(page.getByTestId("auth-result"), `browser trail:\n${browser!.trail().join("\n")}\nauth log:\n${inst.output().split("\n").filter((l) => l.includes("[auth]")).join("\n")}`).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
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

const idTokensSoFar = (): string[] => issuer?.lastIdTokens() ?? [];

test("signin-google-owner", async () => {
  const t = "signin-google-owner";
  await startAuthRig();
  const a = track(await launchInstance("A", { env: authEnv() }));
  const b = track(await launchInstance("B", { env: authEnv() }));
  const c = track(await launchInstance("C", { env: authEnv() }));

  const results: Record<string, unknown> = {};
  for (const [inst, account] of [[a, "owner"], [b, "owner"], [c, "ayse"]] as const) {
    const section = await readySignIn(inst);
    await screenshot(inst.page, t, `${inst.name}-signed-out`);
    const url = await signInWithGoogle(inst, section, account, 1, t);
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
  const idTokens = idTokensSoFar();
  expect(idTokens.length).toBe(3);
  const hits: Record<string, string[]> = {};
  for (const inst of [a, b, c]) {
    const attempts = (await capturedUrls(inst)).map(attemptOf);
    hits[inst.name] = noSecretsLeft(inst, [...tokens, ...idTokens, ...attempts]);
  }
  evidence(t, { instances: results, sessionTokensSeen: tokens.length, idTokensIssued: idTokens.length, secretHits: hits });
});

test("signin-stranger-refused", async () => {
  const t = "signin-stranger-refused";
  await startAuthRig();
  const a = track(await launchInstance("A", { env: authEnv() }));
  const section = await readySignIn(a);
  await signInWithGoogle(a, section, "owner", 1, t);
  await section.getByTestId("sign-out").click();
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false", { timeout: UI_MS });
  await expect(section.getByTestId("sign-in-account")).toHaveText(COPY_NOT_SIGNED_IN);
  expect(authRows(a).sessions).toBe(0);
  await screenshot(a.page, t, "owner-signed-out");

  const url = await startGoogle(a, section, 2);
  issuer!.setNextLogin("stranger");
  const page = await browser!.follow(url);
  await expect(page.getByTestId("auth-result")).toHaveText(PAGE_REFUSED, { timeout: UI_MS });
  await screenshot(page, t, "browser-refused");
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false");
  await expect(section.getByTestId("sign-in-pending")).toHaveCount(0, { timeout: UI_MS });
  await expect(section.getByTestId("sign-in-google")).toBeVisible();
  await screenshot(a.page, t, "app-still-signed-out");
  const rows = authRows(a);
  expect(rows.sessions).toBe(0);
  expect(rows.users).toEqual([{ name: FAKE_ACCOUNTS.owner.name, email: FAKE_ACCOUNTS.owner.email }]);
  expect(rows.accounts.map((r) => r.accountId)).toEqual([FAKE_ACCOUNTS.owner.sub]);
  // The renderer still says signed out after a while (no late bind).
  await a.page.waitForTimeout(UI_MS / 10);
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false");

  const hits = noSecretsLeft(a, [...browser!.sessionTokens(), ...idTokensSoFar(), ...(await capturedUrls(a)).map(attemptOf)]);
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
  // Close Settings (its tab), back to the project's draft chat.
  await a.page.keyboard.press("Meta+KeyW");
  await expect(a.page.getByTestId("settings-panel")).toHaveCount(0, { timeout: UI_MS });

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
  const url = await startGoogle(a, section, 1);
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

  const hits = noSecretsLeft(a, [...tokens, ...idTokensSoFar(), attemptOf(url)]);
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
  const first = await startGoogle(a, section, 1);
  const tab = await browser!.follow(first);
  await expect(tab.getByTestId("fake-google-waiting")).toBeVisible({ timeout: UI_MS });
  await tab.close();
  await screenshot(a.page, t, "pending");
  await section.getByTestId("sign-in-cancel").click();
  await expect(section.getByTestId("sign-in-pending")).toHaveCount(0, { timeout: UI_MS });
  await expect(section.getByTestId("sign-in-google")).toBeVisible();
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false");
  await screenshot(a.page, t, "cancelled");

  // 2. A tab left open at the account step: the attempt expires and the renderer says so.
  const second = await startGoogle(a, section, 2);
  const open = await browser!.follow(second);
  await expect(open.getByTestId("fake-google-waiting")).toBeVisible({ timeout: UI_MS });
  const pendingSince = Date.now();
  await expect(section.getByTestId("sign-in-failed")).toHaveText(COPY_DIDNT_FINISH, { timeout: SHORT_ATTEMPT_TTL_MS + UI_MS });
  const expiredAfterMs = Date.now() - pendingSince;
  await expect(section.getByTestId("sign-in-pending")).toHaveCount(0);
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

  const hits = noSecretsLeft(a, [...browser!.sessionTokens(), ...idTokensSoFar(), attemptOf(first), attemptOf(second)]);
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
// - the core `/api/auth/callback/google` path is a second way in beside the spec's redirect.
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
  const url = await startGoogle(a, section, 1);
  const page = await browser!.follow(url);
  await expect(page.getByTestId("fake-google-waiting")).toBeVisible({ timeout: UI_MS });
  const probes: [string, string, unknown][] = [
    ["POST", "/api/auth/sign-in/social", { provider: "google", idToken: { token: "e2e.forged.id-token" } }],
    ["POST", "/api/auth/sign-in/social", { provider: "google", callbackURL: "/auth/done" }],
    ["POST", "/api/auth/sign-in/oauth2", { providerId: "google", callbackURL: "/auth/done" }],
    ["GET", "/api/auth/callback/google?code=e2e&state=e2e", undefined],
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
  const first = await startGoogle(a, section, 1);
  const flow1 = await browser!.follow(first);
  await expect(flow1.getByTestId("fake-google-waiting")).toBeVisible({ timeout: UI_MS });
  expect(browser!.states().length).toBe(1);
  // Attempt 1 is cancelled; attempt 2 begins and its tab is closed: it is live, with its own state.
  await section.getByTestId("sign-in-cancel").click();
  const second = await startGoogle(a, section, 2);
  const flow2 = await browser!.follow(second);
  await expect(flow2.getByTestId("fake-google-waiting")).toBeVisible({ timeout: UI_MS });
  await flow2.close();
  expect(browser!.states().length).toBe(2);
  // Flow 1's browser now carries attempt 2's cookie (a stolen cookie) and finishes its own flow.
  await flow1.context().addCookies([
    { name: ATTEMPT_COOKIE, value: attemptOf(second), domain: "localhost", path: "/", httpOnly: true, sameSite: "Lax" },
  ]);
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
  const hits = noSecretsLeft(a, [attemptOf(first), attemptOf(second), ...browser!.sessionTokens(), ...idTokensSoFar()]);
  evidence(t, { forgedCallback: PAGE_DIDNT_FINISH, users: rows.users.length, sessions: rows.sessions, secretHits: hits });
});

test("signin-callback-replay-refused", async () => {
  const t = "signin-callback-replay-refused";
  await startAuthRig();
  const a = track(await launchInstance("A", { env: authEnv() }));
  const section = await readySignIn(a);
  const first = await signInWithGoogle(a, section, "owner", 1, t);
  const recorded = browser!.callbackUrls();
  expect(recorded.length).toBe(1);
  await section.getByTestId("sign-out").click();
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false", { timeout: UI_MS });
  // A new live attempt, and the recorded callback (code and state) replayed inside it.
  const second = await startGoogle(a, section, 2);
  const page = await browser!.follow(second);
  await expect(page.getByTestId("fake-google-waiting")).toBeVisible({ timeout: UI_MS });
  await page.goto(recorded[0]!);
  await expect(page.getByTestId("auth-result"), `browser trail:\n${browser!.trail().join("\n")}`).toHaveText(PAGE_DIDNT_FINISH, { timeout: UI_MS });
  await screenshot(page, t, "replay-browser");
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false");
  const rows = authRows(a);
  expect(rows.sessions).toBe(0);
  await screenshot(a.page, t, "app");
  const hits = noSecretsLeft(a, [attemptOf(first), attemptOf(second), ...browser!.sessionTokens(), ...idTokensSoFar()]);
  evidence(t, { replayed: PAGE_DIDNT_FINISH, sessions: rows.sessions, secretHits: hits });
});
