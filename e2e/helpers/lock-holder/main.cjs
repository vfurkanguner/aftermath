// E2E-only (run by the stock Electron, never shipped): holds the packaged app's single-instance lock
// for one temp HOME, so a probe launched on that HOME quits at `requestSingleInstanceLock()` before
// it can create any window. Creates no window itself. Prints `HOLDING`, then one
// `SECOND-INSTANCE` line per refused launch; quits on SIGTERM.
"use strict";
const path = require("node:path");
const { app } = require("electron");

app.setPath("userData", path.join(process.env.HOME, "Library", "Application Support", "Aftermath", "electron"));
if (!app.requestSingleInstanceLock()) {
  console.log("NO-LOCK");
  app.exit(1);
} else {
  app.on("second-instance", () => console.log("SECOND-INSTANCE"));
  app.on("window-all-closed", () => undefined);
  console.log("HOLDING");
}
