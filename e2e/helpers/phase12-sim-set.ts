// Phase 12, Task 5b: Aftermath's own simctl device set (owner ruling 2026-12-01). In production
// the app lists, creates, boots, streams, shuts down and deletes simulators only in
// `<dataDir>/simulators`, so nothing it boots shows in the owner's Simulator.app, and the owner's
// default set is never touched.
//
// The app runs here WITHOUT the dev-only `AFTERMATH_TEST_DEVICE_SET` (its production behaviour),
// on a data dir inside a fixture root named like a fixture device set
// (`aftermath-p12-devices-XXXXXX`, with `owner.pid`), so a killed run's leftovers (the app's set
// included, `NESTED_SETS`) are swept by `run.mjs`'s preflight like any other fixture set.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEVICE_SET_PREFIX, OWNER_FILE, destroySet } from "./device-sets.mjs";
import { PACKAGED_DATA_SUBPATH } from "./target";

/** The app's own set below its data dir (server `SIM_SET_DIR`). */
export const APP_SET_DIR = "simulators";
const UDID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;

const roots = new Set<string>();

export type AppRoot = { root: string; dataDir: string; home: string; set: string };

/** A fixture root for a dev launch: data at `<root>/data`, its set at `<root>/data/simulators`. */
export function createDevRoot(): AppRoot {
  const root = mkdtempSync(join(tmpdir(), DEVICE_SET_PREFIX));
  writeFileSync(join(root, OWNER_FILE), `${process.pid}\n`);
  roots.add(root);
  const dataDir = join(root, "data");
  return { root, dataDir, home: join(root, "home"), set: join(dataDir, APP_SET_DIR) };
}

/** A fixture root for a packaged launch: `HOME` = `<root>/home`, data below it. */
export function createPackagedRoot(): AppRoot {
  const root = mkdtempSync(join(tmpdir(), DEVICE_SET_PREFIX));
  writeFileSync(join(root, OWNER_FILE), `${process.pid}\n`);
  roots.add(root);
  const home = join(root, "home");
  const dataDir = join(home, PACKAGED_DATA_SUBPATH);
  return { root, dataDir, home, set: join(dataDir, APP_SET_DIR) };
}

/** Shuts down and deletes every device of the root's sets, then removes it. */
export function destroyRoot(r: AppRoot): void {
  if (!roots.has(r.root)) return;
  if (existsSync(r.root)) destroySet(r.root);
  roots.delete(r.root);
}

const cleanUp = (): void => {
  for (const root of [...roots]) {
    try {
      if (existsSync(root)) destroySet(root);
    } catch {}
  }
};
process.on("exit", cleanUp);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => {
    cleanUp();
    process.kill(process.pid, signal);
  });
}

const xcrun = (args: string[], timeout = 60_000): string =>
  execFileSync("/usr/bin/xcrun", args, { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] });

export type SetDevice = { udid: string; name: string; state: string; runtime: string };

/** The devices of a set (simctl's JSON; states lowercased). Empty when the set dir does not exist. */
export function setDevices(set: string): SetDevice[] {
  if (!existsSync(set)) return [];
  const out = JSON.parse(xcrun(["simctl", "--set", set, "list", "-j", "devices"])) as {
    devices: Record<string, { udid: string; name: string; state: string }[]>;
  };
  return Object.entries(out.devices).flatMap(([runtime, list]) => list.map((d) => ({ udid: d.udid, name: d.name, state: d.state.toLowerCase(), runtime })));
}

/** The owner's default set, read only: every UDID `xcrun simctl list` (no `--set`) prints, JSON and text. */
export function defaultSetUdids(): { json: string[]; text: string } {
  const out = JSON.parse(xcrun(["simctl", "list", "-j", "devices"])) as { devices: Record<string, { udid: string }[]> };
  return { json: Object.values(out.devices).flatMap((l) => l.map((d) => d.udid)), text: xcrun(["simctl", "list"]) };
}

type RuntimeJson = {
  runtimes: { identifier: string; name: string; platform?: string; isAvailable: boolean; version: string; supportedDeviceTypes?: { identifier: string; name: string; productFamily?: string }[] }[];
};

/**
 * What the "New simulator" form should preselect, read independently of the app: the newest
 * available iOS runtime, and the first iPhone it lists (simctl lists a runtime's device types
 * newest first).
 */
export function expectedDefault(): { runtime: string; runtimeName: string; deviceType: string; deviceTypeName: string } {
  const { runtimes } = JSON.parse(xcrun(["simctl", "list", "-j", "runtimes"])) as RuntimeJson;
  const ios = runtimes
    .filter((r) => r.isAvailable && r.identifier.includes("SimRuntime.iOS-"))
    .sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
  const runtime = ios[0];
  if (runtime === undefined) throw new Error("phase 12 needs an installed iOS simulator runtime");
  const iphone = (runtime.supportedDeviceTypes ?? []).find((t) => t.productFamily === "iPhone");
  if (iphone === undefined) throw new Error(`${runtime.identifier} supports no iPhone`);
  return { runtime: runtime.identifier, runtimeName: runtime.name, deviceType: iphone.identifier, deviceTypeName: iphone.name };
}

export type AuditLine = { who: string; fields: string[] };

/**
 * The device-call audit (server `device/audit.ts`) judged for the private set: every simctl call,
 * guard and helper names `--set <set>` (Aftermath's own), and every UDID it names is in `udids`.
 */
export function auditAgainstSet(file: string, set: string, udids: ReadonlySet<string>): { violations: string[]; counts: Record<string, number>; lines: AuditLine[] } {
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const lines = text
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => {
      const [who, ...fields] = l.split("\t");
      return { who: who ?? "", fields };
    });
  const counts: Record<string, number> = {};
  const violations: string[] = [];
  for (const l of lines) {
    counts[l.who] = (counts[l.who] ?? 0) + 1;
    const f = l.fields;
    // `exec` is every xcrun call (simctl, all of them); the guards and helpers carry their argv
    // (`helper-kill` after the pid). `guard-shutdown-skipped` names only its marker file.
    const simctlCall =
      (l.who === "exec" && f.includes("simctl")) || l.who === "guard-shutdown" || l.who === "guard-shutdown-armed" || l.who === "helper-spawn" || l.who === "helper-kill";
    if (!simctlCall) continue;
    const at = f.indexOf("--set");
    if (at === -1 || f[at + 1] !== set) violations.push(`not Aftermath's set: ${l.who} ${f.join(" ")}`);
    for (const x of f) if (UDID.test(x) && !udids.has(x)) violations.push(`a device outside Aftermath's set: ${l.who} ${f.join(" ")}`);
  }
  return { violations, counts, lines };
}

/** Whether Simulator.app runs now (the owner's; never started or touched here). */
export const simulatorAppRunning = (): boolean => spawnSync("/usr/bin/pgrep", ["-x", "Simulator"], { encoding: "utf8" }).stdout.trim() !== "";
