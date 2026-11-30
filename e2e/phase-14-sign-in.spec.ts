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
//   touched, and an unsigned build may even raise a Keychain prompt).
//
// Each test runs its instance on a fresh scratch HOME, data dir and stand-in dir, window hidden.
// Evidence holds file names, sizes, counts and booleans only: never the secret or the token.
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { openSettings } from "./helpers/phase9";
import {
  DATA_KEY_FILE,
  disposeInstances,
  GOOGLE_CLIENT_FILE,
  type Instance,
  KEYCHAIN_DIR,
  launchInstance,
  p14,
  relaunchInstance,
  SAFE_STORAGE_CALLS_GLOBAL,
  SAFE_STORAGE_MARK_GLOBAL,
  SAFE_STORAGE_PROBE,
  scanForSecrets,
  UI_MS,
} from "./helpers/phase14";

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

test.afterEach(async ({}, info) => {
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
  expect(existsSync(join(a.dataDir, "aftermath.db"))).toBe(true);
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
  const client = madeUpClient();
  const env = { NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require ${SAFE_STORAGE_PROBE}`].filter(Boolean).join(" ") };
  const readProbe = (inst: Instance) =>
    inst.app.evaluate(
      (_electron, names) => {
        const g = globalThis as Record<string, unknown>;
        const calls = (g[names.calls] as { api: string }[] | undefined) ?? null;
        return { mark: g[names.mark] as { installed: boolean; replaced: string[] } | undefined, calls: calls?.map((c) => c.api) ?? null };
      },
      { calls: SAFE_STORAGE_CALLS_GLOBAL, mark: SAFE_STORAGE_MARK_GLOBAL },
    );

  let b = track(await launchInstance("B", { env }));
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
