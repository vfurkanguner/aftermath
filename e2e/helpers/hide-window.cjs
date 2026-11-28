// Test instrumentation, loaded with `-r` into the packaged PROBE only (never shipped, never an app
// switch): the shipped app has no hidden mode, so the harness hides its windows from outside.
//
// - Every BrowserWindow the app constructs is forced `show: false`, `paintWhenInitiallyHidden: true`
//   and `webPreferences.backgroundThrottling: false`; `show()`, `showInactive()` and `focus()` are
//   no-ops. Screenshots still paint, and nothing ever takes over the owner's screen.
// - The options the app ASKED for are recorded on `globalThis.__aftermathRequested`, so a test can
//   prove what the app requested (for example that it did not ask to be hidden).
//
// Why a module hook and not a property swap: `require("electron").BrowserWindow` is a
// non-configurable getter, and the app's `main.js` is ESM (`import { BrowserWindow } from
// "electron"` binds at link time). So the hook resolves the app's `electron` specifier to a shim
// module whose named exports are the real ones except `BrowserWindow`, the hiding subclass. The
// shim is installed before `main.js` is even resolved (`-r` runs first), so the binding is the
// subclass from the start. If the hook API is missing, this file throws: the probe then fails to
// start rather than ever showing a window.
"use strict";

const electron = require("electron");
const { writeFileSync } = require("node:fs");
const nodeModule = require("node:module");

/** Harness-only: where the hiding proof wants this file's status (not an AFTERMATH_* app switch). */
const REPORT_ENV = "PROBE_HIDER_REPORT";
let redirected = 0;
const report = () => {
  const file = process.env[REPORT_ENV];
  if (!file) return;
  writeFileSync(file, JSON.stringify({ installed: true, redirected, windows: requested.length }));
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
const exportsForShim = {};
for (const key of Object.keys(electron)) exportsForShim[key] = electron[key];
exportsForShim.BrowserWindow = HiddenBrowserWindow;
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
