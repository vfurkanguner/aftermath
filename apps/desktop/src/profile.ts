import { existsSync, readFileSync, readlinkSync, realpathSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { canonicalDir, DB_FILE, PROFILE_MARKER, type Profile } from "@aftermath/contracts";
import { app } from "electron";

/** The packaged app's data dir under `~/Library/Application Support` (spec §7.3). */
export const DATA_DIR_NAME = "Aftermath";
/** An unpackaged build's default data dir, next to the packaged one and never inside it. */
export const DEV_DATA_DIR_NAME = "Aftermath Dev";
/** Electron's `userData`, `sessionData` and crash dumps, inside the data dir. */
export const ELECTRON_PROFILE_DIR = "electron";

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
  path.join(home, "Library", "Application Support");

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

/**
 * Dev only, with `AFTERMATH_DATA_DIR` unset: before phase 8 a dev build kept its data in
 * `Aftermath`, which is now the packaged app's. When `Aftermath Dev` does not exist yet and
 * `Aftermath` holds a dev database (no marker, or a `dev` one), it is moved into place with one
 * `rename` (atomic on one volume; a move, never a copy). Nothing is ever deleted. A racing
 * launch's EEXIST/ENOENT counts as `kept`. Logs the outcome, never a path.
 */
export const adoptLegacyDevDir = (home: string): "moved" | "kept" | "none" => {
  const support = applicationSupport(home);
  const legacy = path.join(support, DATA_DIR_NAME);
  const target = path.join(support, DEV_DATA_DIR_NAME);
  const outcome = ((): "moved" | "kept" | "none" => {
    if (!existsSync(path.join(legacy, DB_FILE))) return "none";
    if (existsSync(target) || !legacyIsDev(legacy)) return "kept";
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
