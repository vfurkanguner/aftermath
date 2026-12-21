import { app, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import {
  CHROME_IMPORT_PROFILES_CHANNEL,
  CHROME_IMPORT_REMOVE_CHANNEL,
  CHROME_IMPORT_RUN_CHANNEL,
  CHROME_IMPORT_SITES_CHANNEL,
  CHROME_IMPORT_STATUS_CHANNEL,
  type ChromeImportResult,
  type ChromeImportStatus,
  type ChromeProfilesResult,
  type ChromeSitesResult,
} from "../../ipc.js";
import { e2eHidden, isAppPage } from "../../window.js";
import { browserSession } from "../session.js";
import { ChromeImportError, chromeUserDataDir, listChromeProfilesAsync, listChromeSites, safeProfileDir } from "./chrome.js";
import { ChromeImporter, keychainChromePassword, SITES_MAX } from "./sessions.js";

/*
 * Chrome session import's IPC (card 2026-12-14). Only the app's own page's main frame may call.
 *
 * Tests never reach the owner's Chrome or Keychain: in an unpackaged build
 * `AFTERMATH_TEST_CHROME_DIR` names a fixture Chrome folder and `AFTERMATH_TEST_CHROME_PASSWORD` the
 * "Chrome Safe Storage" password; a hidden E2E launch without them has no Chrome at all.
 */

const DIR_ENV = "AFTERMATH_TEST_CHROME_DIR";
const PASSWORD_ENV = "AFTERMATH_TEST_CHROME_PASSWORD";
const KEY_MAX = 256;
const PROJECTS_MAX = 500;
const NAME_MAX = 200;

const testValue = (name: string): string | undefined => {
  const v = process.env[name];
  return !app.isPackaged && typeof v === "string" && v !== "" ? v : undefined;
};

/** A folder that never holds a Chrome: hidden E2E launches without a fixture. */
const NO_CHROME = "/nonexistent-aftermath-e2e-chrome";

const chromeDir = (): string => testValue(DIR_ENV) ?? (e2eHidden() ? NO_CHROME : chromeUserDataDir());

const password = (): Promise<string> => {
  const injected = testValue(PASSWORD_ENV);
  if (injected !== undefined) return Promise.resolve(injected);
  if (e2eHidden()) return Promise.reject(new Error("no keychain in tests"));
  return keychainChromePassword();
};

const fromApp = (event: IpcMainInvokeEvent): boolean => {
  const frame = event.senderFrame;
  return frame !== null && frame.parent === null && isAppPage(frame.url);
};

const record = (p: unknown): Record<string, unknown> => (typeof p === "object" && p !== null ? (p as Record<string, unknown>) : {});
const key = (v: unknown): string | null => (typeof v === "string" && v !== "" && v.length <= KEY_MAX ? v : null);

let importer: ChromeImporter | undefined;

/** The one importer of this app (its manifest lives in the data dir). */
export const chromeImporter = (dataDir: string): ChromeImporter => {
  importer ??= new ChromeImporter({ dataDir, chromeDir, password, sessionOf: browserSession });
  return importer;
};

/** Installs the handlers on `win`. */
export const installChromeImportIpc = (win: BrowserWindow, dataDir: string): void => {
  const imp = chromeImporter(dataDir);
  const ipc = win.webContents.ipc;
  const EMPTY: ChromeImportStatus = { lastImport: null, projects: [] };
  ipc.handle(CHROME_IMPORT_STATUS_CHANNEL, (event): ChromeImportStatus => (fromApp(event) ? imp.status() : EMPTY));
  ipc.handle(CHROME_IMPORT_PROFILES_CHANNEL, async (event): Promise<ChromeProfilesResult> => {
    if (!fromApp(event)) return { ok: false, reason: "failed" };
    try {
      return { ok: true, profiles: await listChromeProfilesAsync(chromeDir()) };
    } catch (error) {
      return { ok: false, reason: error instanceof ChromeImportError ? error.code : "failed" };
    }
  });
  ipc.handle(CHROME_IMPORT_SITES_CHANNEL, async (event, payload: unknown): Promise<ChromeSitesResult> => {
    const dir = key(record(payload)["profileDir"]);
    if (!fromApp(event) || dir === null || !safeProfileDir(chromeDir(), dir)) return { ok: false, reason: "no-profile" };
    try {
      return { ok: true, sites: await listChromeSites(chromeDir(), dir) };
    } catch (error) {
      return { ok: false, reason: error instanceof ChromeImportError ? error.code : "failed" };
    }
  });
  ipc.handle(CHROME_IMPORT_RUN_CHANNEL, async (event, payload: unknown): Promise<ChromeImportResult> => {
    const p = record(payload);
    const dir = key(p["profileDir"]);
    const name = typeof p["profileName"] === "string" ? p["profileName"].slice(0, NAME_MAX) : "";
    const sites = p["sites"];
    const projects = p["projectIds"];
    const sitesOk = sites === null || (Array.isArray(sites) && sites.length <= SITES_MAX && sites.every((s) => key(s) !== null));
    const projectsOk = Array.isArray(projects) && projects.length > 0 && projects.length <= PROJECTS_MAX && projects.every((s) => key(s) !== null);
    if (!fromApp(event) || dir === null || !sitesOk || !projectsOk) return { ok: false, reason: "failed" };
    return imp.run(dir, name || dir, sites as string[] | null, [...new Set(projects as string[])]);
  });
  ipc.handle(CHROME_IMPORT_REMOVE_CHANNEL, (event): Promise<ChromeImportStatus> | ChromeImportStatus => (fromApp(event) ? imp.remove() : EMPTY));
};
