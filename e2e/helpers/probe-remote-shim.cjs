// Remote-access Task 13 (`remote-packaged`), test instrumentation for the packaged PROBE's server
// only: never shipped, never an app switch. The test makes it the probe's server entry (it wraps
// the main's `utilityProcess.fork` from `app.evaluate`, then lets the server respawn); it patches,
// then imports the real main (PROBE_SERVER_MAIN), so the server's first ESM import already sees the
// patched builtins.
//
// The packaged app ignores every `AFTERMATH_TEST_*` switch, so on its own it would bind the LAN
// listener to `0.0.0.0` and advertise the production service `_aftermath._tcp` on the owner's LAN.
// This shim RECORDS what the packaged code asked for (the proof that the shipped build binds and
// advertises exactly the production values) and REDIRECTS it to the harness's safe values:
// - `net.Server.prototype.listen({ host: "0.0.0.0", … })` → the same call on `127.0.0.1`;
// - `child_process.spawn` of the `dns-sd` guard naming `_aftermath._tcp` → the same argv with the
//   run's own `_aftermath-e2e-<id>._tcp` (still macOS's own `/usr/bin/dns-sd`).
// Each request is appended to the record file as one JSON line `{ kind, asked, used }`.
//
// Harness env (not `AFTERMATH_*`, which the packaged main strips from the server's env):
// - PROBE_REMOTE_RECORD: the record file (absolute);
// - PROBE_REMOTE_TYPE: the per-run service type (`_aftermath-e2e-<hex>._tcp`).
// Missing or malformed values fail closed: the server exits before it can bind or advertise.
//
// Scope (review M7): only a `listen` on exactly `0.0.0.0` and a `dns-sd` started through
// `child_process.spawn` with `_aftermath._tcp` in its argv are redirected. A bind on `::` or with
// no host, or an advert started any other way, would reach the real LAN once before the test's
// record assertions fail.
"use strict";

const { appendFileSync } = require("node:fs");
const childProcess = require("node:child_process");
const net = require("node:net");
const nodeModule = require("node:module");

const PRODUCTION_TYPE = "_aftermath._tcp";
const PRODUCTION_BIND = "0.0.0.0";
const LOOPBACK = "127.0.0.1";
/** A per-run type, or the probe's own listed one (`helpers/probe.ts` `PROBE_BONJOUR_TYPE`). */
const E2E_TYPE = /^_aftermath-e2e-(probe|[0-9a-f]{6,32})\._tcp$/;

const recordFile = process.env.PROBE_REMOTE_RECORD ?? "";
const runType = process.env.PROBE_REMOTE_TYPE ?? "";
if (!recordFile.startsWith("/") || !E2E_TYPE.test(runType)) {
  process.stderr.write("[probe-remote-shim] PROBE_REMOTE_RECORD / PROBE_REMOTE_TYPE missing or malformed: exiting\n");
  process.exit(1);
}
const record = (entry) => appendFileSync(recordFile, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
record({ kind: "loaded", pid: process.pid });

const realListen = net.Server.prototype.listen;
net.Server.prototype.listen = function listen(...args) {
  const first = args[0];
  if (first !== null && typeof first === "object" && first.host === PRODUCTION_BIND) {
    record({ kind: "listen", asked: first.host, used: LOOPBACK, port: first.port ?? null });
    args[0] = { ...first, host: LOOPBACK };
  } else if (typeof args[1] === "string" && args[1] === PRODUCTION_BIND) {
    record({ kind: "listen", asked: args[1], used: LOOPBACK, port: args[0] ?? null });
    args[1] = LOOPBACK;
  }
  return realListen.apply(this, args);
};

const realSpawn = childProcess.spawn;
childProcess.spawn = function spawn(command, args, ...rest) {
  if (Array.isArray(args) && args.includes(PRODUCTION_TYPE)) {
    record({ kind: "advert", command, asked: args.slice(), used: args.map((a) => (a === PRODUCTION_TYPE ? runType : a)) });
    return realSpawn.call(this, command, args.map((a) => (a === PRODUCTION_TYPE ? runType : a)), ...rest);
  }
  return realSpawn.call(this, command, args, ...rest);
};
// The server's bundle imports `spawn` as an ESM named binding of the builtin: re-sync it.
nodeModule.syncBuiltinESMExports();

// The packaged utility process ignores `--require` in `execArgv`, so the test forks THIS file as
// the server's entry and names the real one in PROBE_SERVER_MAIN: it loads after the patches.
const serverMain = process.env.PROBE_SERVER_MAIN ?? "";
if (serverMain === "") {
  process.stderr.write("[probe-remote-shim] PROBE_SERVER_MAIN missing: exiting\n");
  process.exit(1);
}
const { pathToFileURL } = require("node:url");
import(pathToFileURL(serverMain).href).catch((error) => {
  process.stderr.write(`[probe-remote-shim] the server's main failed to load: ${error && error.stack ? error.stack : error}\n`);
  process.exit(1);
});
