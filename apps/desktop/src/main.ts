import path from "node:path";
import { app, type BrowserWindow } from "electron";
import { startServerProcess, type RunningServer } from "./server-process.js";
import { openWindow } from "./window.js";

// Tests (and anyone overriding the data dir) get an Electron profile inside it too,
// so the single-instance lock never collides with a real install. Must precede the lock.
const dataDir = process.env.AFTERMATH_DATA_DIR;
if (dataDir) app.setPath("userData", path.join(dataDir, "electron"));

declare const __AFTERMATH_VERSION__: string;
const APP_VERSION = __AFTERMATH_VERSION__;
// Undocumented but present; keeps app.getVersion() in agreement with the baked-in version.
(app as unknown as { setVersion?: (v: string) => void }).setVersion?.(APP_VERSION);

let server: RunningServer | undefined;
let window: BrowserWindow | undefined;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });

  app.on("before-quit", () => {
    server?.child.kill();
  });

  // The server lives with the window: quitting here avoids an orphaned server.
  app.on("window-all-closed", () => app.quit());

  void app.whenReady().then(async () => {
    try {
      server = await startServerProcess(APP_VERSION);
      console.error(`[desktop] server ready on port ${server.port} (version ${APP_VERSION})`);
      window = await openWindow(server);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[desktop] server failed to start: ${message}`);
      window = await openWindow({ error: message });
    }
  });
}
