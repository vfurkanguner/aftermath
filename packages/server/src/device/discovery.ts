import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { AndroidDevice, IosDevice } from "@aftermath/contracts";
import { processTable } from "../kanban/suite-pids.js";
import { audit } from "./audit.js";

/*
 * What devices exist, read only: nothing here boots, stops or writes a device.
 *
 * - iOS: `xcrun simctl --set <set> list -j devices`, always in Aftermath's own device set
 *   (`<dataDir>/simulators`, owner ruling 2026-12-01: never the default set, so nothing Aftermath
 *   boots shows in Simulator.app), or in the dev-profile test set (`AFTERMATH_TEST_DEVICE_SET`,
 *   ruling D-R1). Every simctl call names its set. Available iOS devices only.
 * - Android: the AVDs of the AVD home (`ANDROID_AVD_HOME`, else `$ANDROID_USER_HOME/avd`, else
 *   `~/.android/avd`), read from their `.ini` files; and the running emulators, from the discovery
 *   files every emulator writes under `$HOME` (`pid_<pid>.ini`: AVD name, ports, the gRPC token).
 *   A discovery file counts only while its pid is alive and started before the file was written
 *   (a SIGKILLed emulator leaves its file behind; a reused pid started later).
 */

const SYSTEM_XCRUN = "/usr/bin/xcrun";
let xcrunPath = SYSTEM_XCRUN;
/**
 * The `xcrun` every simctl call runs. E2E only (`AFTERMATH_TEST_XCRUN`, dev profile): a wrapper
 * that passes through to the real one, except that it can report a fixture simulator in a state
 * the test holds (`Shutting Down`, `Booting`, `Shutdown`), so the transitional branches are
 * driven, not raced.
 */
export const xcrun = (): string => xcrunPath;
export const setXcrun = (path: string | undefined): void => {
  xcrunPath = path ?? SYSTEM_XCRUN;
};
const SIMCTL_TIMEOUT_MS = 30_000;
const MAX_BUFFER = 16 * 1024 * 1024;
/** `ps lstart` has one-second resolution. */
const START_TOLERANCE_MS = 2_000;
const MAC = process.platform === "darwin";
const DISCOVERY_SUBPATH = "Library/Caches/TemporaryItems/avd/running";
/** Where Android Studio puts the SDK when it is not told. */
const SDK_SUBPATH = MAC ? "Library/Android/sdk" : "Android/Sdk";
const IOS_RUNTIME = /SimRuntime\.iOS-(\d+(?:-\d+)*)$/;
const API_FROM_IMAGE = /android-(\d+)/;

export interface DevicePaths {
  /** The Android SDK root, or null when none is installed where we look. */
  readonly sdk: string | null;
  readonly avdHome: string;
  /** Where the emulator writes `pid_<pid>.ini` for this `HOME`. */
  readonly discoveryDir: string;
  /** Aftermath's simctl device set (every simctl call names it; never the default set). */
  readonly simSet: string;
}

export const devicePaths = (env: NodeJS.ProcessEnv, simSet: string): DevicePaths => {
  const home = homedir();
  const sdkCandidates = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT, join(home, SDK_SUBPATH)];
  const sdk = sdkCandidates.find((p): p is string => p !== undefined && p !== "" && existsSync(join(p, "emulator/emulator"))) ?? null;
  const avdHome =
    env.ANDROID_AVD_HOME ||
    (env.ANDROID_USER_HOME ? join(env.ANDROID_USER_HOME, "avd") : "") ||
    (env.ANDROID_SDK_HOME ? join(env.ANDROID_SDK_HOME, ".android/avd") : "") ||
    join(home, ".android/avd");
  // On Linux the emulator writes them in the session's runtime folder, else beside its own files.
  const discoveryDir = MAC ? join(home, DISCOVERY_SUBPATH) : join(env.XDG_RUNTIME_DIR || join(home, ".android"), "avd/running");
  return { sdk, avdHome, discoveryDir, simSet };
};

/** `simctl --set <set> …`: there is no form without a set (the default set is the owner's). */
export const simctlArgs = (set: string, args: ReadonlyArray<string>): string[] => ["simctl", "--set", set, ...args];

export const run = (
  file: string,
  args: ReadonlyArray<string>,
  timeout = SIMCTL_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<{ ok: boolean; stdout: string; stderr: string }> =>
  new Promise((resolve) => {
    audit("exec", [file, ...args]);
    execFile(file, [...args], { timeout, maxBuffer: MAX_BUFFER, encoding: "utf8", ...(signal === undefined ? {} : { signal }) }, (error, stdout, stderr) =>
      resolve({ ok: error === null, stdout: String(stdout), stderr: String(stderr) }),
    );
  });

const IOS_STATES: Record<string, IosDevice["state"]> = {
  Booted: "booted",
  Booting: "booting",
  Shutdown: "shutdown",
  "Shutting Down": "shutting-down",
};

/** `com.apple.CoreSimulator.SimRuntime.iOS-26-5` → `iOS 26.5`; null for other platforms. */
export const iosRuntimeName = (key: string): string | null => {
  const m = IOS_RUNTIME.exec(key);
  return m === null ? null : `iOS ${(m[1] ?? "").replaceAll("-", ".")}`;
};

interface SimctlDevice {
  readonly udid: string;
  readonly name: string;
  readonly state: string;
  readonly isAvailable?: boolean;
}

export const listIos = async (set: string): Promise<IosDevice[]> => {
  const out = await run(xcrun(), simctlArgs(set, ["list", "-j", "devices"]));
  if (!out.ok) return [];
  let parsed: { devices?: Record<string, SimctlDevice[]> };
  try {
    parsed = JSON.parse(out.stdout) as typeof parsed;
  } catch {
    return [];
  }
  const devices: IosDevice[] = [];
  for (const [runtimeKey, list] of Object.entries(parsed.devices ?? {})) {
    const runtime = iosRuntimeName(runtimeKey);
    if (runtime === null) continue;
    for (const d of list) {
      if (d.isAvailable === false) continue;
      devices.push({ udid: d.udid, name: d.name, runtime, state: IOS_STATES[d.state] ?? "unknown" });
    }
  }
  return devices;
};

/** The state of one simulator (`missing` when it is not in the set). */
export const iosState = async (set: string, udid: string): Promise<IosDevice["state"] | "missing"> => {
  const all = await listIos(set);
  return all.find((d) => d.udid === udid)?.state ?? "missing";
};

const parseIni = (text: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const at = line.indexOf("=");
    if (at <= 0) continue;
    out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return out;
};

const readIni = async (path: string): Promise<Record<string, string> | null> => {
  try {
    return parseIni(await readFile(path, "utf8"));
  } catch {
    return null;
  }
};

export interface AvdInfo {
  readonly avd: string;
  readonly name: string;
  readonly api: number;
  /** The `.avd` dir (`path=` of its `.ini`). */
  readonly dir: string;
  /** From config.ini: the portrait LCD size in pixels and its density (dpi). */
  readonly lcd: { readonly width: number; readonly height: number; readonly density: number } | null;
  /**
   * `hw.keyboard=yes` (Android Studio's default): the emulator has a key input device. Without it
   * every key event (gRPC `sendKey`, the console's `event send`) is dropped by the emulator.
   */
  readonly keyboard: boolean;
}

export const listAvds = async (avdHome: string): Promise<AvdInfo[]> => {
  let entries: string[];
  try {
    entries = await readdir(avdHome);
  } catch {
    return [];
  }
  const avds: AvdInfo[] = [];
  for (const entry of entries.sort()) {
    if (!entry.endsWith(".ini")) continue;
    const avd = basename(entry, ".ini");
    const outer = await readIni(join(avdHome, entry));
    if (outer === null) continue;
    const dir = outer.path || join(avdHome, `${avd}.avd`);
    const config = (await readIni(join(dir, "config.ini"))) ?? {};
    const apiMatch = API_FROM_IMAGE.exec(outer.target ?? "") ?? API_FROM_IMAGE.exec(config["image.sysdir.1"] ?? "");
    const width = Number(config["hw.lcd.width"]);
    const height = Number(config["hw.lcd.height"]);
    const density = Number(config["hw.lcd.density"]);
    avds.push({
      avd,
      name: config["avd.ini.displayname"] || avd.replaceAll("_", " "),
      api: apiMatch === null ? 0 : Number(apiMatch[1]),
      dir,
      lcd: width > 0 && height > 0 && density > 0 ? { width, height, density } : null,
      keyboard: (config["hw.keyboard"] ?? "").toLowerCase() === "yes",
    });
  }
  return avds;
};

export interface RunningEmulator {
  readonly pid: number;
  readonly startedAt: number;
  readonly avd: string;
  readonly serialPort: number | undefined;
  /** The emulator's adb port (`port.adb`, else the console port + 1, as the emulator assigns it). */
  readonly adbPort: number | undefined;
  readonly grpcPort: number | undefined;
  /** The emulator's gRPC token when it runs with `-grpc-use-token`; never logged. */
  readonly grpcToken: string | undefined;
}

const positive = (raw: string | undefined): number | undefined => {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : undefined;
};

export const runningEmulators = async (discoveryDir: string): Promise<RunningEmulator[]> => {
  let entries: string[];
  try {
    entries = await readdir(discoveryDir);
  } catch {
    return [];
  }
  const files = entries.map((e) => ({ e, m: /^pid_(\d+)\.ini$/.exec(e) })).filter((x) => x.m !== null);
  if (files.length === 0) return [];
  const table = await processTable();
  if (table === null) return [];
  const found: RunningEmulator[] = [];
  for (const { e, m } of files) {
    const pid = Number(m![1]);
    const row = table.get(pid);
    if (row === undefined) continue;
    const path = join(discoveryDir, e);
    const written = await stat(path).then((s) => s.mtimeMs, () => null);
    if (written === null || row.startedAt > written + START_TOLERANCE_MS) continue;
    const ini = await readIni(path);
    if (ini === null || !ini["avd.name"]) continue;
    found.push({
      pid,
      startedAt: row.startedAt,
      avd: ini["avd.name"],
      serialPort: positive(ini["port.serial"]),
      adbPort: positive(ini["port.adb"]) ?? (positive(ini["port.serial"]) === undefined ? undefined : Number(ini["port.serial"]) + 1),
      grpcPort: positive(ini["grpc.port"]),
      grpcToken: ini["grpc.token"] || undefined,
    });
  }
  return found;
};
