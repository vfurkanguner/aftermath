import { writeSync } from "node:fs";
import { app, dialog, shell } from "electron";

/**
 * E2E hidden mode only (`e2eHidden()`, never in a packaged app): nothing a run does may reach the
 * owner's screen, failure paths included.
 *
 * - An uncaught exception or unhandled rejection in the main is logged and the app exits: Electron's
 *   default handler shows a native "A JavaScript error occurred" alert.
 * - Every native dialog and every hand-off to the OS (browser, Finder, activation) is a recording
 *   no-op. A test that needs one (the folder picker, a link) replaces the method afterwards, as it
 *   always has: the app looks them up at call time.
 *
 * The packaged probe gets the same guards from the harness's `hide-window.cjs`.
 */

/** What was blocked, for a test to read from the main process. */
export const E2E_BLOCKED_GLOBAL = "__aftermathBlocked";
/** Set on every replacement, so a test can tell the no-op from the real method. */
export const E2E_NOOP_MARK = "__aftermathNoop";
const EXIT_CODE = 1;

type Blocked = { api: string; at: number }[];

const fail = (kind: string, error: unknown): void => {
  const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
  // Synchronous: the process exits right after.
  try {
    writeSync(2, `[desktop] ${kind} (E2E: exiting, no native alert): ${text}\n`);
  } catch {
    // stderr gone: exit anyway.
  }
  app.exit(EXIT_CODE);
};

let installed = false;

export function installE2eGuards(): void {
  if (installed) return;
  installed = true;
  process.on("uncaughtException", (error) => fail("uncaught exception", error));
  process.on("unhandledRejection", (reason) => fail("unhandled rejection", reason));
  const blocked: Blocked = [];
  (globalThis as Record<string, unknown>)[E2E_BLOCKED_GLOBAL] = blocked;
  const noop = <T>(api: string, result: () => T) => {
    const fn = (): T => {
      blocked.push({ api, at: Date.now() });
      return result();
    };
    Object.defineProperty(fn, E2E_NOOP_MARK, { value: true });
    return fn as never;
  };
  const canceledOpen = () => ({ canceled: true, filePaths: [] as string[] });
  const canceledSave = () => ({ canceled: true, filePath: "" });
  const firstButton = () => ({ response: 0, checkboxChecked: false });
  dialog.showErrorBox = noop("dialog.showErrorBox", () => undefined);
  dialog.showMessageBox = noop("dialog.showMessageBox", async () => firstButton());
  dialog.showMessageBoxSync = noop("dialog.showMessageBoxSync", () => 0);
  dialog.showOpenDialog = noop("dialog.showOpenDialog", async () => canceledOpen());
  dialog.showOpenDialogSync = noop("dialog.showOpenDialogSync", () => undefined);
  dialog.showSaveDialog = noop("dialog.showSaveDialog", async () => canceledSave());
  dialog.showSaveDialogSync = noop("dialog.showSaveDialogSync", () => undefined);
  dialog.showCertificateTrustDialog = noop("dialog.showCertificateTrustDialog", async () => undefined);
  shell.openExternal = noop("shell.openExternal", async () => undefined);
  shell.openPath = noop("shell.openPath", async () => "");
  shell.showItemInFolder = noop("shell.showItemInFolder", () => undefined);
  app.focus = noop("app.focus", () => undefined);
}

/**
 * Installed when this module is evaluated: `main.ts` imports it first, and the bundle evaluates
 * modules in import order, so the guards are in place before any other module (bundled `effect`
 * and contracts included) runs a line. The same test as `window.ts` `e2eHidden()`, inlined: this
 * module imports nothing of the app.
 */
if (!app.isPackaged && process.env.AFTERMATH_E2E_HIDDEN === "1") installE2eGuards();

/** `AFTERMATH_TEST_OPEN_EXTERNAL=capture`: sign-in URLs the main would open, for a test to follow. */
export const AUTH_URLS_GLOBAL = "__aftermathAuthUrls";
const OPEN_EXTERNAL_ENV = "AFTERMATH_TEST_OPEN_EXTERNAL";
const CAPTURE = "capture";

/**
 * Unpackaged test runs with `AFTERMATH_TEST_OPEN_EXTERNAL=capture` only: records `url` on
 * `globalThis.__aftermathAuthUrls` instead of handing it to the OS, and says so. Inert otherwise.
 */
export function captureAuthUrl(url: string): boolean {
  if (app.isPackaged || process.env[OPEN_EXTERNAL_ENV] !== CAPTURE) return false;
  const store = globalThis as Record<string, unknown>;
  const urls = Array.isArray(store[AUTH_URLS_GLOBAL]) ? (store[AUTH_URLS_GLOBAL] as string[]) : [];
  urls.push(url);
  store[AUTH_URLS_GLOBAL] = urls;
  return true;
}
