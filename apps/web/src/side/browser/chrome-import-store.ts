import type { AppSettings, BrowserPrefs } from "@aftermath/contracts";
import { useSyncExternalStore } from "react";
import { call } from "@/data/connection";
import { appSettingsNow } from "@/data/accounts";

/*
 * Chrome session import (card 2026-12-14), the renderer's side: the import's status as the desktop
 * main keeps it (names and counts only; cookie values never reach a renderer), the ask-once
 * dialog's trigger, and the copy shared by the dialogs and Settings › Browser › Browser sessions.
 */

export const CHROME_IMPORT_COPY = {
  askTitle: "Use your Chrome sign-ins here?",
  askBody:
    "Aftermath can copy your Chrome cookies for the sites you pick, one time, into this browser, so GitHub, Vercel, Linear and others open signed in. Passwords, history, extensions and payment data are not copied. macOS will ask for your Keychain password to unlock Chrome's cookies.",
  askImport: "Import from Chrome",
  askLater: "Not now",
  askNever: "Don't ask again",
  sectionTitle: "Browser sessions",
  switchLabel: "Import browser sessions from Chrome",
  switchHint: "Off removes the imported sign-ins from every project's browser.",
  importLabel: "Signed in from Chrome",
  never: "Not imported yet.",
  importButton: "Import from Chrome",
  refresh: "Refresh",
  remove: "Remove",
  projectsLabel: "Projects",
  projectsHint: "Which projects' browsers get the imported sign-ins. A change applies at the next import or refresh.",
  allProjects: "All projects",
  chosenProjects: "Chosen projects",
  dialogTitle: "Import from Chrome",
  profileStep: "Chrome profile",
  sitesStep: "Sites",
  allSites: "All sites",
  pickSites: "Pick sites",
  search: "Search sites",
  importing: "Importing…",
  start: "Import",
  back: "Back",
  cancel: "Cancel",
  closeChrome: "Quit Chrome (⌘Q), then try again: Chrome keeps its cookies locked while it runs.",
  marker: "Signed in from Chrome",
  markerTitle: "This browser uses sign-ins imported from Chrome (Settings › Browser › Browser sessions).",
  removeFailed: "Could not remove the imported sign-ins. Try again.",
} as const;

export const failureCopy = (reason: ChromeImportFailure): string => {
  switch (reason) {
    case "no-chrome":
      return "Google Chrome is not installed on this Mac, or has never been opened.";
    case "no-profile":
      return "That Chrome profile is gone. Pick another.";
    case "locked":
      return CHROME_IMPORT_COPY.closeChrome;
    case "no-cookies":
      return "That Chrome profile has no cookies to import.";
    case "bad-db":
      return "Chrome's cookie file could not be read.";
    case "no-key":
      return "Chrome's cookies did not open with the Keychain's key.";
    case "keychain-denied":
      return "The Keychain did not unlock Chrome's cookies. Choose Allow (or Always Allow) when macOS asks.";
    case "failed":
      return "The import failed. Try again.";
  }
};

/** The desktop's import bridge; absent in a browser or a host's window. */
export const chromeBridge = (): ChromeImportBridge | undefined => window.aftermathShell?.chromeImport;

const EMPTY: ChromeImportStatus = { lastImport: null, projects: [] };
let status: ChromeImportStatus = EMPTY;
const listeners = new Set<() => void>();
const publish = (next: ChromeImportStatus): void => {
  status = next;
  for (const l of listeners) l();
};

/** Reads the main's status again. */
export const refreshChromeImportStatus = async (): Promise<ChromeImportStatus> => {
  const b = chromeBridge();
  if (b === undefined) return EMPTY;
  const next = await b.status().catch(() => EMPTY);
  publish(next);
  return next;
};
export const setChromeImportStatus = (next: ChromeImportStatus): void => publish(next);

let loaded = false;
export const useChromeImportStatus = (): ChromeImportStatus =>
  useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      if (!loaded) {
        loaded = true;
        void refreshChromeImportStatus();
      }
      return () => listeners.delete(cb);
    },
    () => status,
  );

/** Removes the imported sign-ins everywhere; resolves `false` when the main could not. */
export const removeChromeImport = async (): Promise<boolean> => {
  const b = chromeBridge();
  if (b === undefined) return false;
  try {
    publish(await b.remove());
    return true;
  } catch {
    return false;
  }
};

/** The projects an import writes into: the chosen ones, or every project of the workspace. */
export const importProjectIds = (prefs: BrowserPrefs, allProjects: readonly string[]): string[] =>
  prefs.chromeImportProjects === null ? [...allProjects] : prefs.chromeImportProjects.filter((id) => allProjects.includes(id));

/** Saves a change to the browser settings (the whole struct, as Settings does). */
export const saveBrowserPrefs = async (patch: Partial<BrowserPrefs>): Promise<boolean> => {
  const current: AppSettings | null = appSettingsNow();
  if (current === null) return false;
  const r = await call((c) => c.UpdateSettings({ browser: { ...current.browser, ...patch } }));
  return r.ok;
};

// ------------------------------------------------------------ the dialogs' triggers

const OPEN_IMPORT_EVENT = "aftermath:chrome-import-open";
const ASK_EVENT = "aftermath:chrome-import-ask";

/** Opens the import dialog (profile, then sites). */
export const openChromeImport = (): void => {
  window.dispatchEvent(new Event(OPEN_IMPORT_EVENT));
};
export const onOpenChromeImport = (listener: () => void): (() => void) => {
  window.addEventListener(OPEN_IMPORT_EVENT, listener);
  return () => window.removeEventListener(OPEN_IMPORT_EVENT, listener);
};

/**
 * The browser pane opened: shows the ask-once dialog if it was never answered, the feature is on
 * and this window has the import bridge. Never asks again once answered (the answer is stored).
 */
let askedThisLaunch = false;
export const maybeAskChromeImport = (): void => {
  const prefs = appSettingsNow()?.browser;
  const b = chromeBridge();
  if (prefs === undefined || b === undefined || askedThisLaunch) return;
  if (!prefs.chromeImport || prefs.chromeImportPrompt !== "unasked") return;
  askedThisLaunch = true;
  // A Mac with no Chrome profile is not asked (nor is the question used up).
  void b
    .profiles()
    .then((r) => {
      if (r.ok && r.profiles.length > 0) window.dispatchEvent(new Event(ASK_EVENT));
    })
    .catch(() => undefined);
};
export const onAskChromeImport = (listener: () => void): (() => void) => {
  window.addEventListener(ASK_EVENT, listener);
  return () => window.removeEventListener(ASK_EVENT, listener);
};
