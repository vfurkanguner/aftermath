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
