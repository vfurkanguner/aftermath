// Test instrumentation for the packaged PROBE only (never shipped, never an app switch), loaded by
// the probe-only bootstrap (`probe-bootstrap.cjs`, which `ensureProbe` makes the probe's entry) before
// the app's real main: the shipped app has no hidden mode, so the harness hides it from outside.
// (A packaged app ignores `-r`, a default_app-only option, hence the bootstrap entry.)
//
// - No Dock icon and no activation: the accessory activation policy is set before anything else
//   (and the Dock icon hidden again once ready), as the payload does in E2E mode.
// - Every BrowserWindow the app constructs is forced `show: false`, `paintWhenInitiallyHidden: true`
//   and `webPreferences.backgroundThrottling: false`; `show()`, `showInactive()` and `focus()` are
//   no-ops. Screenshots still paint, and nothing ever takes over the owner's screen.
// - The options the app ASKED for are recorded on `globalThis.__aftermathRequested`, so a test can
//   prove what the app requested (for example that it did not ask to be hidden).
// - `Notification` is a recording no-op (phase 9, pre-flight A2): the packaged app shows real
//   notifications, and its hidden window counts as "in the background", so every approval and turn
//   end would reach Notification Center (and the first-run permission prompt) on the owner's screen.
//   The shim never calls the real `Notification`; construction, `show()` and `close()` are logged on
//   `globalThis.__aftermathProbeNotifications` (`{ constructed, shown: [{ at, title, body, silent,
//   closedAt? }] }`) and `isSupported()` is true, so the app's own path runs up to `show()`.
// - No native alert, dialog or OS hand-off: an uncaught exception or unhandled rejection is logged and
//   the process exits (Electron's default shows an alert); every `dialog.*`, `shell.openExternal`,
//   `openPath`, `showItemInFolder` and `app.focus` is a recording no-op (`globalThis.__aftermathBlocked`).
// - No menu bar item (AFT-657): `Tray` throws, which the app takes as "there is none": it then stays
//   as it was without one (closing the window keeps it running, quitting quits). `dock.show()` is a
//   no-op, so nothing brings the Dock icon back.
// - With `PROBE_HIDER_REPORT` set (the hiding proof's first stage) it writes its status there and the
//   process exits BEFORE a native window is constructed: that stage can never show a window.
//
// Why a module hook and not a property swap: `require("electron").BrowserWindow` is a
// non-configurable getter, and the app's `main.js` is ESM (`import { BrowserWindow } from
// "electron"` binds at link time). So the hook resolves the app's `electron` specifier to a shim
// module whose named exports are the real ones except `BrowserWindow`, the hiding subclass. The
// bootstrap installs the hook before it imports `main.js`, so the binding is the subclass from the
// start. If the hook API is missing, this file throws: the probe then fails to start rather than
// ever showing a window.
"use strict";

const electron = require("electron");
const { EventEmitter } = require("node:events");
const { writeFileSync, writeSync } = require("node:fs");
const nodeModule = require("node:module");

// Before anything else: a throw or a rejection anywhere in the probe's main is logged and the
// process exits. Electron's default handler would show a native "A JavaScript error occurred in
// the main process" alert, which LSUIElement does not stop. This file's own fail-closed throws
// (below) take the same path.
const failClosed = (kind, error) => {
  const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
  try {
    writeSync(2, `[hide-window] ${kind} (exiting, no native alert): ${text}\n`);
  } catch {
    // stderr gone: exit anyway.
  }
  process.kill(process.pid, "SIGKILL");
};
process.on("uncaughtException", (error) => failClosed("uncaught exception", error));
process.on("unhandledRejection", (reason) => failClosed("unhandled rejection", reason));

// Every native dialog and every hand-off to the OS is a recording no-op, for every probe launch
// (not per test). The real objects are patched in place, so the ESM shim (which re-exports the
// same objects) and a test's `app.evaluate(({ dialog }) => ...)` stub see one method; a test that
// needs the folder picker or a link replaces the method afterwards, as before.
const BLOCKED_GLOBAL = "__aftermathBlocked";
const NOOP_MARK = "__aftermathNoop";
const blocked = [];
globalThis[BLOCKED_GLOBAL] = blocked;
const noop = (api, result) => {
  const fn = () => {
    blocked.push({ api, at: Date.now() });
    return result();
  };
  Object.defineProperty(fn, NOOP_MARK, { value: true });
  return fn;
};
const blockOs = () => {
  const { app, dialog, shell } = electron;
  dialog.showErrorBox = noop("dialog.showErrorBox", () => undefined);
  dialog.showMessageBox = noop("dialog.showMessageBox", async () => ({ response: 0, checkboxChecked: false }));
  dialog.showMessageBoxSync = noop("dialog.showMessageBoxSync", () => 0);
  dialog.showOpenDialog = noop("dialog.showOpenDialog", async () => ({ canceled: true, filePaths: [] }));
  dialog.showOpenDialogSync = noop("dialog.showOpenDialogSync", () => undefined);
  dialog.showSaveDialog = noop("dialog.showSaveDialog", async () => ({ canceled: true, filePath: "" }));
  dialog.showSaveDialogSync = noop("dialog.showSaveDialogSync", () => undefined);
  dialog.showCertificateTrustDialog = noop("dialog.showCertificateTrustDialog", async () => undefined);
  shell.openExternal = noop("shell.openExternal", async () => undefined);
  shell.openPath = noop("shell.openPath", async () => "");
  shell.showItemInFolder = noop("shell.showItemInFolder", () => undefined);
  app.focus = noop("app.focus", () => undefined);
};
blockOs();
/** True when the dialogs, the shell and app.focus are the recording no-ops (the hiding proof checks it). */
const osBlocked = () =>
  electron.dialog.showErrorBox[NOOP_MARK] === true &&
  electron.dialog.showOpenDialog[NOOP_MARK] === true &&
  electron.dialog.showMessageBox[NOOP_MARK] === true &&
  electron.shell.openExternal[NOOP_MARK] === true &&
  electron.app.focus[NOOP_MARK] === true;

// First of all: no Dock tile, no activation (macOS).
const ACCESSORY = "accessory";
electron.app.setActivationPolicy?.(ACCESSORY);
void electron.app.whenReady().then(() => {
  electron.app.setActivationPolicy?.(ACCESSORY);
  electron.app.dock?.hide();
});
if (electron.app.dock) electron.app.dock.show = async () => undefined;

/** Harness-only: where the hiding proof wants this file's status (not an AFTERMATH_* app switch). */
const REPORT_ENV = "PROBE_HIDER_REPORT";
let redirected = 0;
let exitedBeforeWindow = false;
/** True once the shim's exports carry the recording `Notification` (set below, before any report). */
let notificationShimmed = false;
const report = () => {
  const file = process.env[REPORT_ENV];
  if (!file) return;
  writeFileSync(
    file,
    JSON.stringify({ installed: true, redirected, windows: requested.length, exitedBeforeWindow, notificationShimmed, osBlocked: osBlocked() }),
  );
};

const SHIM_URL = "aftermath-hide-window:electron";
const SHIM_GLOBAL = "__aftermathHideWindowElectron";
const REQUESTED_GLOBAL = "__aftermathRequested";
const ELECTRON_SPECIFIERS = new Set(["electron", "electron/main"]);
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

if (typeof nodeModule.registerHooks !== "function") {
  throw new Error("hide-window: node:module registerHooks is unavailable; refusing to start a visible probe");
}

const Original = electron.BrowserWindow;
const requested = [];
globalThis[REQUESTED_GLOBAL] = requested;

/** A plain copy of what the app asked for (functions and native handles dropped). */
const snapshot = (options) => {
  try {
    return JSON.parse(JSON.stringify(options ?? {}));
  } catch {
    return {};
  }
};

class HiddenBrowserWindow extends Original {
  constructor(options = {}) {
    requested.push(snapshot(options));
    if (process.env[REPORT_ENV]) {
      // The proof's first stage: the main reached the hiding subclass. Leave before super(), at
      // once: Electron's process.exit returns and lets this constructor go on, so the process
      // kills itself (the report is already on disk; the proof expects SIGKILL).
      exitedBeforeWindow = true;
      report();
      process.kill(process.pid, "SIGKILL");
      // Never reached; if it ever were, no native window may follow.
      throw new Error("hide-window: the proof stage must not construct a window");
    }
    report();
    super({
      ...options,
      show: false,
      paintWhenInitiallyHidden: true,
      webPreferences: { ...(options.webPreferences ?? {}), backgroundThrottling: false },
    });
  }
  show() {}
  showInactive() {}
  focus() {}
}
Object.defineProperty(HiddenBrowserWindow, "name", { value: Original.name });

// The shim reads the real module (plus the subclass) from a global, so it never imports
// `electron` itself and the hook cannot recurse.
const NOTIFICATIONS_GLOBAL = "__aftermathProbeNotifications";
const notificationLog = { constructed: 0, shown: [] };
globalThis[NOTIFICATIONS_GLOBAL] = notificationLog;

/** Never reaches Notification Center: records and emits what the real one would, nothing more. */
class RecordingNotification extends EventEmitter {
  static isSupported() {
    return true;
  }
  constructor(options = {}) {
    super();
    notificationLog.constructed += 1;
    this.options = snapshot(options);
    this.entry = undefined;
  }
  show() {
    if (this.entry !== undefined) return;
    this.entry = {
      at: Date.now(),
      title: String(this.options.title ?? ""),
      body: String(this.options.body ?? ""),
      silent: this.options.silent === true,
    };
    notificationLog.shown.push(this.entry);
    setImmediate(() => this.emit("show", {}));
  }
  close() {
    if (this.entry === undefined || this.entry.closedAt !== undefined) return;
    this.entry.closedAt = Date.now();
    setImmediate(() => this.emit("close", {}));
  }
}
Object.defineProperty(RecordingNotification, "name", { value: "Notification" });

const exportsForShim = {};
for (const key of Object.keys(electron)) exportsForShim[key] = electron[key];
exportsForShim.BrowserWindow = HiddenBrowserWindow;
exportsForShim.Notification = RecordingNotification;
exportsForShim.Tray = class Tray {
  constructor() {
    throw new Error("hide-window: the probe has no menu bar item");
  }
};

// Phase 14 (remote access): the packaged app keeps its data key and Google client through
// `safeStorage`, which on a packaged build is the real login Keychain (test switches are inert
// there). The probe's `safeStorage` is a file-backed stand-in instead: AES-256-GCM under a key file
// in the scratch HOME. A HOME that is the owner's real one refuses to start (fail closed).
const PROBE_KEYCHAIN_DIR = ".aftermath-probe-keychain";
const PROBE_KEYCHAIN_KEY = "stand-in.key";
const probeSafeStorage = (() => {
  const crypto = require("node:crypto");
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const home = process.env.HOME ?? "";
  const realHome = os.userInfo().homedir;
  const same = (a, b) => {
    try {
      return fs.realpathSync(a) === fs.realpathSync(b);
    } catch {
      return a === b;
    }
  };
  if (home === "" || same(home, realHome)) {
    throw new Error("hide-window: the probe's HOME is not a scratch home; refusing the Keychain stand-in");
  }
  const IV = 12;
  const TAG = 16;
  const keyOf = () => {
    const dir = path.join(home, PROBE_KEYCHAIN_DIR);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, PROBE_KEYCHAIN_KEY);
    if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32), { mode: 0o600 });
    return fs.readFileSync(file);
  };
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => {
      const iv = crypto.randomBytes(IV);
      const cipher = crypto.createCipheriv("aes-256-gcm", keyOf(), iv);
      const ct = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ct]);
    },
    decryptString: (sealed) => {
      const decipher = crypto.createDecipheriv("aes-256-gcm", keyOf(), sealed.subarray(0, IV));
      decipher.setAuthTag(sealed.subarray(IV, IV + TAG));
      return Buffer.concat([decipher.update(sealed.subarray(IV + TAG)), decipher.final()]).toString("utf8");
    },
  };
})();
exportsForShim.safeStorage = probeSafeStorage;
notificationShimmed = true;
globalThis[SHIM_GLOBAL] = exportsForShim;

const shimSource = [
  `const e = globalThis[${JSON.stringify(SHIM_GLOBAL)}];`,
  "export default e;",
  ...Object.keys(exportsForShim)
    .filter((key) => IDENTIFIER.test(key) && key !== "default")
    .map((key) => `export const ${key} = e[${JSON.stringify(key)}];`),
].join("\n");

nodeModule.registerHooks({
  resolve(specifier, context, nextResolve) {
    // Only ESM imports go to the shim; `require("electron")` (CJS) keeps Electron's own module,
    // whose BrowserWindow constructs no window by itself in this app.
    if (ELECTRON_SPECIFIERS.has(specifier) && context.conditions?.includes("import")) {
      redirected += 1;
      report();
      return { url: SHIM_URL, format: "module", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === SHIM_URL) return { format: "module", source: shimSource, shortCircuit: true };
    return nextLoad(url, context);
  },
});
report();
