import { accessSync, constants, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, normalize } from "node:path";

/*
 * Card 2026-12-11 (owner): "Lightweight mode" for iOS simulators, through simslim
 * (https://github.com/MobAI-App/simslim, MIT, `brew install mobai-app/tap/simslim`). simslim turns
 * off the background daemons a simulator does not need (Siri, Spotlight, photo analysis, iCloud…):
 * ~4 GB → ~0.9 GB per simulator, so card tests and agents can run more of them.
 *
 * - Optional: found on PATH or in Homebrew's dirs, never bundled or installed by Aftermath. Not
 *   installed → the feature is hidden (the Device settings show how to install it).
 * - Aftermath's own set only: every call names it with `--set` (simslim then also scans the
 *   default set to resolve a UDID, but only ever acts on the UDID given: one of Aftermath's).
 * - Before boot where the runtime keeps it (iOS 18.5+: `on --preserve-boot-state`, persistent in the
 *   simulator's own launchd store); after boot on older runtimes (`on --no-reboot`, this boot only).
 *   Off is `off --preserve-boot-state` before the next boot. A failure never blocks a boot.
 * - simslim never touches the Mac (only the simulator's launchd overrides).
 */

/**
 * The daemons a slim simulator always keeps (simslim's `--keep`, launchd labels), because our iPhone
 * app and its tests need them:
 * - `com.apple.apsd`: remote push notifications (APNs).
 * - `com.apple.swcd`: universal links (associated domains).
 * - `com.apple.searchd`: the document picker's and Files' Recents (simslim's `search` category).
 * - `com.apple.storekitd`: StoreKit testing (in-app purchases).
 */
export const SIMSLIM_KEEP = ["com.apple.apsd", "com.apple.swcd", "com.apple.searchd", "com.apple.storekitd"] as const;

/** Where Homebrew links it (Apple silicon, Intel), looked at after PATH (a GUI app's PATH is short). */
const BREW_PATHS = ["/opt/homebrew/bin/simslim", "/usr/local/bin/simslim"];

/** The first runtime where a slim profile written before boot persists (simslim's README). */
const PERSISTENT_FROM: readonly [number, number] = [18, 5];

/** `on --preserve-boot-state` boots, reconfigures and shuts down: minutes on a busy Mac. */
export const SIMSLIM_PRE_BOOT_MS = 5 * 60_000;
/** simslim's own limit, under ours, so it gives up (and says why) before it is killed. */
export const SIMSLIM_BOOT_TIMEOUT = "4m";
export const SIMSLIM_NO_REBOOT_MS = 2 * 60_000;
export const SIMSLIM_MEASURE_MS = 20_000;

const executable = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** The `simslim` binary: on PATH, else in Homebrew's dirs; null when not installed. */
export const findSimslim = (env: NodeJS.ProcessEnv, extra: ReadonlyArray<string> = BREW_PATHS): string | null => {
  const onPath = (env.PATH ?? "")
    .split(delimiter)
    .filter((dir) => dir !== "")
    .map((dir) => join(dir, "simslim"));
  return [...onPath, ...extra].find(executable) ?? null;
};

/** `AFTERMATH_TEST_SIMSLIM=none`: simslim counts as not installed. */
export const SIMSLIM_NONE = "none";
const SIMSLIM_ENV = "AFTERMATH_TEST_SIMSLIM";
/** Set on every app the e2e launcher starts (`e2e/helpers/launch.ts`). */
const E2E_ENV = "AFTERMATH_E2E_HIDDEN";

/**
 * E2E only, never in the packaged profile: `AFTERMATH_TEST_SIMSLIM`, the simslim Lightweight mode
 * runs (an absolute path: a fake) or `none`. An app the e2e launcher started without it (any
 * profile) gets `none`, so a host's real simslim never reconfigures a fixture simulator (the
 * device lane runs real simulators). Undefined otherwise: the installed one is found.
 */
export const simslimOverride = (profile: string, env: NodeJS.ProcessEnv): string | undefined => {
  const raw = profile === "packaged" ? undefined : env[SIMSLIM_ENV];
  if (raw === SIMSLIM_NONE) return SIMSLIM_NONE;
  if (raw !== undefined && isAbsolute(raw) && normalize(raw) === raw) return raw;
  return env[E2E_ENV] === "1" ? SIMSLIM_NONE : undefined;
};

/** `iOS 26.5` (a listed simulator's runtime) → whether a profile written before boot persists. */
export const slimPersistsBeforeBoot = (runtime: string): boolean => {
  const m = /(\d+)(?:\.(\d+))?/.exec(runtime);
  if (m === null) return false;
  const major = Number(m[1]);
  const minor = Number(m[2] ?? 0);
  return major > PERSISTENT_FROM[0] || (major === PERSISTENT_FROM[0] && minor >= PERSISTENT_FROM[1]);
};

/** `simslim on`: before boot (`pre-boot`, the device stays shut down) or on the running boot. */
export const simslimOnArgs = (set: string, udid: string, when: "pre-boot" | "no-reboot"): string[] => [
  "--set",
  set,
  "--boot-timeout",
  SIMSLIM_BOOT_TIMEOUT,
  "on",
  udid,
  "--keep",
  SIMSLIM_KEEP.join(","),
  when === "pre-boot" ? "--preserve-boot-state" : "--no-reboot",
];

/** `simslim off`: back to stock, the device left shut down. */
export const simslimOffArgs = (set: string, udid: string): string[] => [
  "--set",
  set,
  "--boot-timeout",
  SIMSLIM_BOOT_TIMEOUT,
  "off",
  udid,
  "--preserve-boot-state",
];

export const simslimMeasureArgs = (set: string, udid: string): string[] => ["--set", set, "measure", udid];

/** `<name>: 70 processes, 912 MB memory footprint (phys_footprint)` → `912 MB`; null otherwise. */
export const parseMeasure = (stdout: string): string | null => {
  const m = /:\s*\d+\s+processes,\s+(.+?)\s+memory footprint/.exec(stdout);
  return m === null ? null : (m[1] ?? "").trim() || null;
};

/** One simulator's choice: `on` the owner's (or the first boot's default); `applied`: slim persisted in it. */
export interface LightweightPref {
  readonly on: boolean;
  readonly applied: boolean;
}

/** The per-simulator choices, kept in one JSON file under the data dir (UDID → choice). */
export class LightweightPrefs {
  private readonly prefs = new Map<string, LightweightPref>();

  constructor(private readonly file: string | null) {
    if (file === null) return;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      for (const [udid, raw] of Object.entries(parsed)) {
        if (typeof raw !== "object" || raw === null) continue;
        const { on, applied } = raw as { on?: unknown; applied?: unknown };
        if (typeof on === "boolean") this.prefs.set(udid, { on, applied: applied === true });
      }
    } catch {
      // No file yet (or unreadable): no choices.
    }
  }

  get(udid: string): LightweightPref | undefined {
    return this.prefs.get(udid);
  }

  set(udid: string, pref: LightweightPref): void {
    this.prefs.set(udid, pref);
    this.save();
  }

  delete(udid: string): void {
    if (this.prefs.delete(udid)) this.save();
  }

  private save(): void {
    if (this.file === null) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.prefs), null, 2), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch {
      // A choice that could not be saved holds for this server's life.
    }
  }
}
