// E2E-only (run by the stock Electron, never shipped): holds the packaged app's single-instance lock
// for one temp HOME, so a probe launched on that HOME quits at `requestSingleInstanceLock()` before
// it can create any window. Creates no window and no Dock tile (accessory activation policy, set
// first). The lock dir (the packaged app's Electron profile dir) comes as argv[last], built by the
// caller from the shared constants in `e2e/helpers/target.ts`, never spelled here. Prints
// `HOLDING`, then one `SECOND-INSTANCE` line per refused launch; quits on SIGTERM.
"use strict";
const { app } = require("electron");

const ACCESSORY = "accessory";
app.setActivationPolicy?.(ACCESSORY);

const lockDir = process.argv.at(-1);
if (!lockDir || !lockDir.startsWith("/")) {
  console.log("NO-LOCK-DIR");
  app.exit(1);
} else {
  app.setPath("userData", lockDir);
  if (!app.requestSingleInstanceLock()) {
    console.log("NO-LOCK");
    app.exit(1);
  } else {
    void app.whenReady().then(() => {
      app.setActivationPolicy?.(ACCESSORY);
      app.dock?.hide();
    });
    app.on("second-instance", () => console.log("SECOND-INSTANCE"));
    app.on("window-all-closed", () => undefined);
    console.log("HOLDING");
  }
}
