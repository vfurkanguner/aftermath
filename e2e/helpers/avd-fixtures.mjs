// Phase 12's fixture Android Virtual Devices: one dir per run under the OS temp dir as
// `aftermath-p12-avd-XXXXXX`, holding the creating process's pid in `owner.pid`, an `avd/` dir
// (the run's private `ANDROID_AVD_HOME`, so `avdmanager` and the emulator never see the owner's
// AVDs and the owner's tools never see these) and a `home/` dir (the `HOME` of every app and
// emulator the run starts: the emulator's discovery files, console token and `.android` state
// land there, never in the owner's home). Plain ESM so that both `e2e/run.mjs` (its preflight)
// and the phase 12 spec sweep with one definition.
//
// An emulator is stopped only when its discovery file (`pid_<pid>.ini`) lies in such a dir's own
// `home/`, it is still running, and it started after the dir was made: an emulator of this run.
// Nothing is ever found or killed by name. A dir is stale when its creator is gone, or when it has
// no owner file and is older than a minute; anything that is not a real directory directly under
// the temp dir with the exact name shape (a symlink above all) is refused, never followed.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

export const AVD_HOME_PREFIX = "aftermath-p12-avd-";
const HOME_NAME = /^aftermath-p12-avd-[A-Za-z0-9]{6}$/;
export const OWNER_FILE = "owner.pid";
export const AVD_NAME_PREFIX = "aftermath-e2e-";
const OWNERLESS_GRACE_MS = 60_000;
const STOP_GRACE_MS = 10_000;
const POLL_MS = 100;
/** `ps lstart` has one-second resolution. */
const START_TOLERANCE_MS = 2_000;
/** Where the emulator writes `pid_<pid>.ini` for a `HOME` (macOS). */
export const DISCOVERY_SUBPATH = "Library/Caches/TemporaryItems/avd/running";

/** The installed Android SDK (the runner's own env first, then Android Studio's default). */
export const ANDROID_SDK =
  process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(homedir(), "Library/Android/sdk");
export const EMULATOR = join(ANDROID_SDK, "emulator/emulator");
export const AVDMANAGER = join(ANDROID_SDK, "cmdline-tools/latest/bin/avdmanager");
/** Preferred fixture images, lightest first; the first installed one is used. */
const IMAGES = [
  ["android-33", "google_apis", "arm64-v8a"],
  ["android-34", "google_apis", "arm64-v8a"],
  ["android-35", "google_apis", "arm64-v8a"],
  ["android-36.1", "google_apis_playstore", "arm64-v8a"],
];

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The start time of `pid` (epoch ms), or null when it is gone. */
export function startedAt(pid) {
  const r = spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  const t = Date.parse(r.stdout.trim());
  return Number.isFinite(t) ? t : null;
}

/** True only for a real (not symlinked) directory directly under the temp dir, named like ours. */
export function isOwnedAvdHome(dir) {
  if (dirname(dir) !== tmpdir() || !HOME_NAME.test(basename(dir))) return false;
  let stat;
  try {
    stat = lstatSync(dir);
  } catch {
    return false;
  }
  return stat.isDirectory() && !stat.isSymbolicLink();
}

/** The fixture image, as `avdmanager`'s package path, or null when none is installed. */
export function fixtureImage() {
  for (const [api, tag, abi] of IMAGES) {
    if (existsSync(join(ANDROID_SDK, "system-images", api, tag, abi, "system.img"))) return { pkg: `system-images;${api};${tag};${abi}`, api };
  }
  return null;
}

/**
 * Task 5: an installed Google Play image (`google_apis_playstore`, `ro.adb.secure=1`, Android
 * Studio's default), newest first; null when none is installed (nothing is ever downloaded).
 */
export function secureImage() {
  const root = join(ANDROID_SDK, "system-images");
  if (!existsSync(root)) return null;
  const apis = readdirSync(root).filter((d) => /^android-\d/.test(d)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const api of apis) {
    if (existsSync(join(root, api, "google_apis_playstore", "arm64-v8a", "system.img"))) return { pkg: `system-images;${api};google_apis_playstore;arm64-v8a`, api };
  }
  return null;
}

/** A fresh fixture dir (`avd/`, `home/`, `owner.pid`). */
export function createAvdHome() {
  const dir = mkdtempSync(join(tmpdir(), AVD_HOME_PREFIX));
  writeFileSync(join(dir, OWNER_FILE), `${process.pid}\n`);
  mkdirSync(join(dir, "avd"));
  mkdirSync(join(dir, "home"));
  return { dir, avd: join(dir, "avd"), home: join(dir, "home") };
}

/** The env every Android tool of this dir runs with: its own AVD home and `HOME`. */
export const avdEnv = (dir) => ({
  ...process.env,
  HOME: join(dir, "home"),
  ANDROID_AVD_HOME: join(dir, "avd"),
  ANDROID_USER_HOME: join(dir, "home/.android"),
  ANDROID_EMULATOR_HOME: join(dir, "home/.android"),
  ANDROID_HOME: ANDROID_SDK,
  ANDROID_SDK_ROOT: ANDROID_SDK,
});

/** Creates the AVD `name` (prefix `aftermath-e2e-`) inside the fixture dir. */
/**
 * `opts.keyboard` (default true): give the AVD a key input device (`hw.keyboard=yes`, Android
 * Studio's default, as on the owner's AVDs). `false` keeps avdmanager's own default, none: such an
 * AVD drops every key event, and only a test of the adb fallback should ask for one.
 */
export function createAvd(dir, name, opts = {}) {
  if (!isOwnedAvdHome(dir)) throw new Error(`refusing ${basename(dir)}: not a phase 12 AVD dir`);
  if (!name.startsWith(AVD_NAME_PREFIX)) throw new Error(`fixture AVD names start with ${AVD_NAME_PREFIX}`);
  const image = opts.secure === true ? secureImage() : fixtureImage();
  if (image === null) throw new Error(opts.secure === true ? "no Google Play system image is installed" : "phase 12 needs an installed arm64 Android system image (android-33 google_apis preferred)");
  execFileSync(AVDMANAGER, ["create", "avd", "-n", name, "-k", image.pkg, "-d", "pixel_5"], {
    input: "no\n",
    env: avdEnv(dir),
    stdio: ["pipe", "ignore", "pipe"],
    timeout: 120_000,
  });
  const config = join(dir, "avd", `${name}.avd`, "config.ini");
  const setKey = (key, value) => {
    const text = readFileSync(config, "utf8");
    const line = new RegExp(`^${key.replace(/\./g, "\\.")}=.*$`, "m");
    writeFileSync(config, line.test(text) ? text.replace(line, `${key}=${value}`) : `${text}\n${key}=${value}\n`);
  };
  if (opts.keyboard !== false) setKey("hw.keyboard", "yes");
  // Task 5: a Play image as Android Studio makes it (the owner's hk_test on the same image): GPU on
  // and 4 GB. avdmanager's bare defaults leave the GPU off, and Android 16 then never finished a
  // cold boot in 10 minutes here (software rendering).
  if (opts.secure === true) {
    setKey("hw.gpu.enabled", "yes");
    setKey("hw.gpu.mode", "auto");
    setKey("hw.ramSize", "4096");
  }
  return { name, api: Number(image.api.replace(/^android-/, "").split(".")[0]) };
}

/** The emulators whose discovery file lies in this dir's `home/` and that are still running. */
export function emulatorsOf(dir) {
  const running = join(dir, "home", DISCOVERY_SUBPATH);
  if (!existsSync(running)) return [];
  const born = lstatSync(dir).birthtimeMs;
  const found = [];
  for (const entry of readdirSync(running)) {
    const m = /^pid_(\d+)\.ini$/.exec(entry);
    if (m === null) continue;
    const pid = Number(m[1]);
    const started = startedAt(pid);
    if (started === null || started + START_TOLERANCE_MS < born) continue;
    let text;
    try {
      text = readFileSync(join(running, entry), "utf8");
    } catch {
      continue; // removed by its emulator between the listing and the read: it is gone
    }
    const ini = Object.fromEntries(
      text
        .split("\n")
        .filter((l) => l.includes("="))
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
    );
    found.push({ pid, startedAt: started, avd: ini["avd.name"] ?? "", grpcPort: Number(ini["grpc.port"] ?? 0) || null });
  }
  return found;
}

/** SIGTERM the dir's emulators, SIGKILL what is still the same process after the grace. */
export function stopEmulatorsOf(dir) {
  const found = emulatorsOf(dir);
  for (const e of found) {
    try {
      process.kill(e.pid, "SIGTERM");
    } catch {}
  }
  const deadline = Date.now() + STOP_GRACE_MS;
  while (found.some((e) => startedAt(e.pid) === e.startedAt) && Date.now() < deadline) sleepSync(POLL_MS);
  for (const e of found) {
    if (startedAt(e.pid) !== e.startedAt) continue;
    try {
      process.kill(e.pid, "SIGKILL");
    } catch {}
  }
  return found.length;
}

/** Stops the dir's emulators, deletes its AVDs with avdmanager, removes the dir. Refuses anything else. */
export function destroyAvdHome(dir) {
  if (!isOwnedAvdHome(dir)) throw new Error(`refusing to touch ${basename(dir)}: not a phase 12 AVD dir (or a symlink)`);
  stopEmulatorsOf(dir);
  const avd = join(dir, "avd");
  if (existsSync(AVDMANAGER) && existsSync(avd)) {
    for (const entry of readdirSync(avd)) {
      if (!entry.endsWith(".ini") || !entry.startsWith(AVD_NAME_PREFIX)) continue;
      spawnSync(AVDMANAGER, ["delete", "avd", "-n", entry.slice(0, -".ini".length)], { env: avdEnv(dir), stdio: "ignore", timeout: 60_000 });
    }
  }
  rmSync(dir, { recursive: true, force: true });
}

/** Sweeps stale fixture dirs; returns how many were swept, kept (live creator) and refused. */
export function sweepStaleAvdHomes() {
  const result = { swept: 0, kept: 0, refused: 0 };
  if (process.platform !== "darwin") return result;
  for (const entry of readdirSync(tmpdir())) {
    if (!entry.startsWith(AVD_HOME_PREFIX)) continue;
    const dir = join(tmpdir(), entry);
    if (!isOwnedAvdHome(dir)) {
      result.refused += 1;
      continue;
    }
    const ownerFile = join(dir, OWNER_FILE);
    let stale;
    if (existsSync(ownerFile) && !lstatSync(ownerFile).isSymbolicLink()) {
      const pid = Number(readFileSync(ownerFile, "utf8").trim());
      stale = !(Number.isInteger(pid) && pid > 0 && pidAlive(pid));
    } else {
      stale = Date.now() - lstatSync(dir).mtimeMs > OWNERLESS_GRACE_MS;
    }
    if (stale) {
      destroyAvdHome(dir);
      result.swept += 1;
    } else {
      result.kept += 1;
    }
  }
  return result;
}
