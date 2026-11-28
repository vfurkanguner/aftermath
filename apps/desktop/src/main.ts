import { app, type BrowserWindow } from "electron";
import { superviseServer, type SupervisedServer } from "./server-process.js";
import { installAppMenu } from "./menu.js";
import { resolveProfile } from "./profile.js";
import { announceWindowState, installNotifier } from "./notify.js";
import { e2eHidden, openWindow, showError, STOPPED_TITLE, watchWindowState } from "./window.js";

// The profile picks the data dir, and Electron's own profile (and with it the single-instance
// lock, session data and crash dumps) moves inside it before anything else runs: no Electron
// default may create `~/Library/Application Support/Aftermath` behind it. Must precede the lock.
const profile = resolveProfile();

declare const __AFTERMATH_VERSION__: string;
const APP_VERSION = __AFTERMATH_VERSION__;
// Undocumented but present; keeps app.getVersion() in agreement with the baked-in version.
(app as unknown as { setVersion?: (v: string) => void }).setVersion?.(APP_VERSION);

let server: SupervisedServer | undefined;
let window: BrowserWindow | undefined;
/** Set when the server stopped for good before the window existed. */
let stoppedWith: string | undefined;

const getWindow = (): BrowserWindow | undefined => window;
const notifier = installNotifier(getWindow, (m) => server?.post(m));
/** Tells the CURRENT server child whether the window is focused / visible. */
const sendWindowState = (): void => announceWindowState(getWindow, (m) => server?.post(m));

/** The server is gone for good: replace the shell with the "Server stopped" page. */
const onServerStopped = (lastError: string): void => {
  if (window && !window.isDestroyed()) void showError(window, STOPPED_TITLE, lastError);
  else stoppedWith = lastError;
};

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    console.error("[desktop] second-instance: focusing window");
    // A hidden E2E window is never restored or focused.
    if (!window || e2eHidden()) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });

  app.on("before-quit", () => {
    notifier.dispose();
    server?.stop();
  });

  // The server lives with the window: quitting here avoids an orphaned server.
  app.on("window-all-closed", () => app.quit());

  void app.whenReady().then(async () => {
    if (e2eHidden()) app.dock?.hide();
    installAppMenu();
    try {
      // The server learns the window state after every (re)ready, never before: its first
      // parentPort message must stay the config. A respawn starts blind, so it is told again.
      server = await superviseServer(APP_VERSION, profile, onServerStopped, {
        onShellMessage: notifier.handle,
        onReady: () => queueMicrotask(sendWindowState),
      });
      console.error(
        `[desktop] server ready on port ${server.endpoint.port} (version ${APP_VERSION})`,
      );
      window = await openWindow(server.endpoint);
      watchWindowState(window, sendWindowState);
      sendWindowState();
      if (stoppedWith !== undefined) await showError(window, STOPPED_TITLE, stoppedWith);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[desktop] server failed to start: ${message}`);
      window = await openWindow({ error: message });
    }
  });
}
