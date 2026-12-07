// iPhone M6's simulators (`e2e/ios`): one per run, created for it and deleted after it. XCUITest only
// runs through `xcodebuild`, and `xcodebuild` only sees the default simctl device set (it has no
// `--set`), so unlike phase 12's fixture sets this device lives in the default set, under a name
// that says whose it is: `aftermath-e2e-ios-<creator pid>-<8 hex>`. Only such names are ever shut
// down or deleted here; the owner's own simulators are never touched.
//
// A device is stale when its creator is gone (a worker killed by SIGKILL never reaches `afterAll`).
// Plain ESM so that both `e2e/run.mjs` (its preflight) and `e2e/helpers/ios-sim.ts` sweep with one
// definition.
import { spawnSync } from "node:child_process";

export const IOS_DEVICE_PREFIX = "aftermath-e2e-ios-";
const NAME = /^aftermath-e2e-ios-([1-9]\d*)-[0-9a-f]{8}$/;
const UDID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;
const SIMCTL_TIMEOUT_MS = 60_000;

/** The creator's pid a run-owned device's name carries, or null for any other name. */
export function ownerPidOf(name) {
  const m = NAME.exec(name);
  return m === null ? null : Number(m[1]);
}

/** A fresh run-owned name for this process. */
export function iosDeviceName(pid, hex8) {
  if (!Number.isInteger(pid) || pid <= 0 || !/^[0-9a-f]{8}$/.test(hex8)) throw new Error(`bad device name parts: ${pid} ${hex8}`);
  return `${IOS_DEVICE_PREFIX}${pid}-${hex8}`;
}

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

/**
 * Which of `devices` (simctl's `{ udid, name }`) are run-owned and stale: the name has the exact
 * shape, the UDID is a UDID, and `alive(pid)` says its creator is gone.
 */
export function staleIosDevices(devices, alive = pidAlive) {
  return devices.filter((d) => {
    const pid = ownerPidOf(d.name);
    return pid !== null && UDID.test(d.udid) && !alive(pid);
  });
}

/** Every device of the default set, `{ udid, name, state }`. Empty when simctl can't answer. */
export function defaultSetDevices() {
  const out = spawnSync("/usr/bin/xcrun", ["simctl", "list", "-j", "devices"], { encoding: "utf8", timeout: SIMCTL_TIMEOUT_MS });
  if (out.status !== 0) return [];
  try {
    return Object.values(JSON.parse(out.stdout).devices).flat();
  } catch {
    return [];
  }
}

/** Shuts down and deletes one run-owned device. Refuses any other name. */
export function destroyIosDevice(device) {
  if (ownerPidOf(device.name) === null || !UDID.test(device.udid)) throw new Error(`refusing to touch ${device.name}: not an e2e/ios device`);
  for (const step of ["shutdown", "delete"]) {
    spawnSync("/usr/bin/xcrun", ["simctl", step, device.udid], { stdio: "ignore", timeout: SIMCTL_TIMEOUT_MS });
  }
}

/** Sweeps stale run-owned devices; returns how many were swept and how many live ones were kept. */
export function sweepStaleIosDevices() {
  const result = { swept: 0, kept: 0 };
  if (process.platform !== "darwin") return result;
  const ours = defaultSetDevices().filter((d) => ownerPidOf(d.name) !== null);
  const stale = staleIosDevices(ours);
  for (const d of stale) destroyIosDevice(d);
  result.swept = stale.length;
  result.kept = ours.length - stale.length;
  return result;
}
