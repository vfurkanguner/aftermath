import { existsSync, readFileSync, readlinkSync, realpathSync, renameSync } from "node:fs";
import { homedir, hostname } from "node:os";
import path from "node:path";
import {
  appFolders,
  canonicalDir,
  DATA_DIR_NAME,
  DB_FILE,
  DEV_DATA_DIR_NAME,
  ELECTRON_PROFILE_DIR,
  PROFILE_MARKER,
  type Profile,
} from "@aftermath/contracts";
import { app } from "electron";

// The data-dir names are defined once, in contracts (the server reads the same ones).
export { DATA_DIR_NAME, DEV_DATA_DIR_NAME, ELECTRON_PROFILE_DIR };

const DATA_DIR_ENV = "AFTERMATH_DATA_DIR";
const CRASH_DUMPS_DIR = "Crashpad";
const DEV_PROFILE: Profile = "dev";
const PACKAGED_PROFILE: Profile = "packaged";
const EXIT_REFUSED = 1;
const PATHS = {
  resolve: path.resolve,
  dirname: path.dirname,
  join: path.join,
  realpath: (p: string) => realpathSync.native(p),
  readlink: (p: string) => readlinkSync(p),
};
/** A racing launch already moved it, or something now sits at the destination. */
const RACE_ERRNOS = new Set(["EEXIST", "ENOENT", "ENOTEMPTY"]);

const applicationSupport = (home: string): string =>
  appFolders(process.platform, process.env, home, path.join).data;

const errnoOf = (cause: unknown): string | undefined =>
  typeof cause === "object" && cause !== null && "code" in cause
    ? String((cause as { code: unknown }).code)
    : undefined;

/**
 * Whether the legacy dir's marker allows a dev build to take it: no marker (pre-phase-8 dev data)
 * or one that reads `dev`. A packaged marker, an unknown one or an unreadable one keeps it put.
 */
const legacyIsDev = (legacy: string): boolean => {
  try {
    return readFileSync(path.join(legacy, PROFILE_MARKER), "utf8").trim() === DEV_PROFILE;
  } catch (cause) {
    return errnoOf(cause) === "ENOENT";
  }
};

/** Chromium's single-instance lock in a profile dir: a symlink to `<host>-<pid>`. */
const SINGLETON_LOCK = "SingletonLock";
const LOCK_TARGET = /^(.*)-(\d+)$/;

/**
 * True when an app holds `dir/electron` right now: its SingletonLock names this host and a pid
 * that is alive. A packaged app that has just opened an unmarked legacy `Aftermath` (and is about
 * to refuse it) holds its Electron profile and lock there; moving the folder under it would move
 * the running app's profile (A-M10).
 */
const profileInUse = (dir: string): boolean => {
  let target: string;
  try {
    target = readlinkSync(path.join(dir, ELECTRON_PROFILE_DIR, SINGLETON_LOCK));
  } catch {
    return false;
  }
  const m = LOCK_TARGET.exec(target);
  if (m === null) return true; // unreadable shape: assume held, never move it
  if (m[1] !== hostname()) return false;
  try {
    process.kill(Number(m[2]), 0);
    return true;
  } catch (cause) {
    // EPERM: alive but not ours to signal, still in use.
    return errnoOf(cause) === "EPERM";
  }
};

/**
 * Dev only, with `AFTERMATH_DATA_DIR` unset: before phase 8 a dev build kept its data in
 * `Aftermath`, which is now the packaged app's. When `Aftermath Dev` does not exist yet and
 * `Aftermath` holds a dev database (no marker, or a `dev` one), it is moved into place with one
 * `rename` (atomic on one volume; a move, never a copy). Nothing is ever deleted. A racing
 * launch's EEXIST/ENOENT counts as `kept`, and so does a folder whose Electron profile a running
 * app holds (`profileInUse`). Logs the outcome, never a path.
 */
export const adoptLegacyDevDir = (home: string): "moved" | "kept" | "none" => {
  const support = applicationSupport(home);
  const legacy = path.join(support, DATA_DIR_NAME);
  const target = path.join(support, DEV_DATA_DIR_NAME);
  const outcome = ((): "moved" | "kept" | "none" => {
    if (!existsSync(path.join(legacy, DB_FILE))) return "none";
    if (existsSync(target) || !legacyIsDev(legacy) || profileInUse(legacy)) return "kept";
    try {
      renameSync(legacy, target);
      return "moved";
    } catch (cause) {
      const code = errnoOf(cause);
      if (code !== undefined && RACE_ERRNOS.has(code)) return "kept";
      console.error(`[desktop] dev data dir: rename failed (${code ?? "unknown"})`);
      return "kept";
    }
  })();
  console.error(`[desktop] dev data dir: ${outcome}`);
  return outcome;
};

/** The marker's profile, or undefined when there is none or it cannot be read. */
const markerOf = (dir: string): string | undefined => {
  try {
    return readFileSync(path.join(dir, PROFILE_MARKER), "utf8").trim();
  } catch {
    return undefined;
  }
};

/**
 * Why a dev build must not use `dataDir`, or undefined when it may: the installed app's own
 * folder (however spelled: symlink, case, `..`), claimed or not yet, or any folder the
 * installed app has marked. Using either would put dev's Electron profile and single-instance
 * lock there and could mark and migrate the app's database.
 */
const devRefusal = (dataDir: string, home: string): string | undefined => {
  const packagedDir = path.join(applicationSupport(home), DATA_DIR_NAME);
  if (canonicalDir(dataDir, PATHS) === canonicalDir(packagedDir, PATHS)) {
    return "the data dir is the installed Aftermath app's folder";
  }
  if (markerOf(dataDir) === PACKAGED_PROFILE) {
    return "the data dir belongs to the installed Aftermath app";
  }
  return undefined;
};

/**
 * Picks the profile and data dir, then points every Electron path into it. Called once at the
 * top of `main.ts`, before the single-instance lock and before anything can make Electron
 * create its default `~/Library/Application Support/<name>` folder.
 *
 * Packaged: `~/Library/Application Support/Aftermath`, always; `AFTERMATH_DATA_DIR` is ignored
 * (`homedir()` reads `HOME`, which is how the E2E isolates the packaged app).
 * Dev: `AFTERMATH_DATA_DIR`, else `Aftermath Dev` (adopting the old dev data first); the
 * installed app's folder, or any folder it marked, is refused before anything is written.
 */
export const resolveProfile = (): { profile: Profile; dataDir: string } => {
  const home = homedir();
  let profile: Profile;
  let dataDir: string;
  if (app.isPackaged) {
    profile = "packaged";
    dataDir = path.join(applicationSupport(home), DATA_DIR_NAME);
  } else {
    profile = "dev";
    const override = process.env[DATA_DIR_ENV];
    if (override) {
      dataDir = override;
    } else {
      adoptLegacyDevDir(home);
      dataDir = path.join(applicationSupport(home), DEV_DATA_DIR_NAME);
    }
    const refusal = devRefusal(dataDir, home);
    if (refusal !== undefined) {
      // Before any setPath or the single-instance lock: nothing is created anywhere. A window
      // would need an Electron profile somewhere, so the refusal is a log line and an exit.
      console.error(`[desktop] dev data dir refused: ${refusal}; set AFTERMATH_DATA_DIR elsewhere`);
      process.exit(EXIT_REFUSED);
    }
  }
  const electronDir = path.join(dataDir, ELECTRON_PROFILE_DIR);
  app.setPath("userData", electronDir);
  app.setPath("sessionData", electronDir);
  app.setPath("crashDumps", path.join(electronDir, CRASH_DUMPS_DIR));
  return { profile, dataDir };
};
