// PROBE-ONLY entry point (test instrumentation, never shipped). `ensureProbe` copies this file and
// hide-window.cjs into the probe's asar and points its package.json `main` here; the shipped
// `.app` is untouched. A packaged Electron app ignores `-r` (a default_app-only option), so this is
// how the harness runs hide-window.cjs in the probe: after Electron's own init (as default_app
// would), before the app's real main is resolved. The real main's ESM `import … from "electron"`
// then binds to the hiding subclass.
//
// Fail closed: if the hider cannot install (it throws), this file throws, the main never loads and
// no window is ever created.
"use strict";

const path = require("node:path");
const { pathToFileURL } = require("node:url");

require("./aftermath-probe-hide-window.cjs");

const { aftermathProbe } = require("./package.json");
if (!aftermathProbe || typeof aftermathProbe.main !== "string") {
  throw new Error("probe bootstrap: package.json has no aftermathProbe.main");
}

import(pathToFileURL(path.join(__dirname, aftermathProbe.main)).href).catch((error) => {
  console.error(`[probe] the app's main failed to load: ${error && error.stack ? error.stack : error}`);
  process.exit(1);
});
