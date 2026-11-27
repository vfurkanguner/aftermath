import path from "node:path";
import { app, type BrowserWindow } from "electron";
import { superviseServer, type SupervisedServer } from "./server-process.js";
import { installAppMenu } from "./menu.js";
import { e2eHidden, openWindow, showError, STOPPED_TITLE } from "./window.js";

// Tests (and anyone overriding the data dir) get an Electron profile inside it too,
// so the single-instance lock never collides with a real install. Must precede the lock.
const dataDir = process.env.AFTERMATH_DATA_DIR;
if (dataDir) app.setPath("userData", path.join(dataDir, "electron"));

declare const __AFTERMATH_VERSION__: string;
const APP_VERSION = __AFTERMATH_VERSION__;
// Undocumented but present; keeps app.getVersion() in agreement with the baked-in version.
(app as unknown as { setVersion?: (v: string) => void }).setVersion?.(APP_VERSION);

let server: SupervisedServer | undefined;
let window: BrowserWindow | undefined;
/** Set when the server stopped for good before the window existed. */
let stoppedWith: string | undefined;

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
    server?.stop();
  });

  // The server lives with the window: quitting here avoids an orphaned server.
  app.on("window-all-closed", () => app.quit());

  void app.whenReady().then(async () => {
    if (e2eHidden()) app.dock?.hide();
    installAppMenu();
    try {
      server = await superviseServer(APP_VERSION, onServerStopped);
      console.error(
        `[desktop] server ready on port ${server.endpoint.port} (version ${APP_VERSION})`,
      );
      window = await openWindow(server.endpoint);
      if (stoppedWith !== undefined) await showError(window, STOPPED_TITLE, stoppedWith);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[desktop] server failed to start: ${message}`);
      window = await openWindow({ error: message });
    }
  });
}
