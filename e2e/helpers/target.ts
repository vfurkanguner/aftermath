import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
// The build stamp is defined by the package script: its hashing and chunk filter are reused, never copied.
// @ts-expect-error TS7016: a plain .mjs without declarations
import { hashTree, SERVER_CHUNK } from "../../scripts/package.mjs";

/**
 * The one place that knows which app a run drives:
 * - `payload`: the stock Electron running the shipped `app.asar` (the real payload, unsigned host);
 * - `packaged`: the probe copy of the shipped `.app` (only the inspect-arguments fuse differs);
 * - `dev`: the stock Electron running the workspace build, as the earlier phases always did.
 */
export const TARGETS = ["payload", "packaged", "dev"] as const;
export type Target = (typeof TARGETS)[number];
export const DEFAULT_TARGET: Target = "payload";

const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = resolve(here, "../..");

/** `scripts/package.mjs`'s `APP_PATH`, repeated here because that script runs a build when imported. */
export const APP_REL_PATH = "apps/desktop/release/mac-arm64/Aftermath.app";
export const APP_PATH = join(repoRoot, APP_REL_PATH);
export const ASAR_REL = "Contents/Resources/app.asar";
export const SHIPPED_ASAR = join(APP_PATH, ASAR_REL);
/** `ensureProbe`'s output; git-ignored. */
export const PROBE_DIR = join(repoRoot, "e2e/.packaged");
export const PROBE_APP = join(PROBE_DIR, "Aftermath-probe.app");
/** The probe's executable, as the bundle names it. */
export const PROBE_BINARY = join(PROBE_APP, "Contents/MacOS/Aftermath");
/** Loaded with `-r` into the probe only: the harness hides the window (test instrumentation, not an app switch). */
export const HIDE_WINDOW_PRELOAD = join(here, "hide-window.cjs");
/** Where macOS puts a packaged app's data below `HOME`. */
export const PACKAGED_DATA_SUBPATH = join("Library", "Application Support", "Aftermath");

const WEB_DIST = join(repoRoot, "apps/web/dist");
const MAIN_DIST = join(repoRoot, "apps/desktop/dist/main.js");
const PRELOAD_DIST = join(repoRoot, "apps/desktop/dist/preload.cjs");
const SERVER_DIST_DIR = join(repoRoot, "packages/server/dist");

export function target(): Target {
  const raw = process.env.AFTERMATH_E2E_TARGET ?? DEFAULT_TARGET;
  if (!(TARGETS as readonly string[]).includes(raw)) {
    throw new Error(`AFTERMATH_E2E_TARGET must be one of ${TARGETS.join(", ")}, got "${raw}"`);
  }
  return raw as Target;
}

/** Absolute path of the stock Electron binary installed for apps/desktop. */
export const stockElectron = (): string =>
  createRequire(join(repoRoot, "apps/desktop/package.json"))("electron") as string;

export type AppEntry = { executablePath: string; args: string[] };

export function appEntry(): AppEntry {
  switch (target()) {
    case "payload":
      return { executablePath: stockElectron(), args: [SHIPPED_ASAR] };
    case "dev":
      return { executablePath: stockElectron(), args: [join(repoRoot, "apps/desktop/dist/main.js")] };
    case "packaged":
      return { executablePath: PROBE_BINARY, args: ["-r", HIDE_WINDOW_PRELOAD] };
  }
}

/**
 * The `file:` URL of the page the app loads. Shipped targets load it from inside the asar;
 * `dev` loads the workspace build.
 */
export function webIndexUrl(): string {
  if (target() === "dev") return pathToFileURL(join(WEB_DIST, "index.html")).href;
  return pathToFileURL(join(SHIPPED_ASAR, "apps/web/dist/index.html")).href;
}

/**
 * A directory the test process can `readdirSync` for the web bundle's assets. Node cannot read
 * inside an asar, so every target reads the workspace build; the stale guard has already proven
 * that the shipped web bundle is byte-identical to it.
 */
export const webAssetsDir = (): string => join(WEB_DIST, "assets");

// ---- build stamp ---------------------------------------------------------------------------

export type DistHashes = { main: string; preload: string; server: string; web: string };
export type BuildStamp = { commit: string; dirty: boolean; builtAt: string; distSha256: DistHashes };

export const sha256File = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

/** The sha256 of the repo's current build output, in the shape `aftermathBuild.distSha256` has. */
export function currentDistHashes(): DistHashes {
  const serverChunks = readdirSync(SERVER_DIST_DIR).filter((f) => (SERVER_CHUNK as RegExp).test(f)).sort();
  return {
    main: sha256File(MAIN_DIST),
    preload: sha256File(PRELOAD_DIST),
    server: (hashTree as (dir: string, files?: string[]) => string)(SERVER_DIST_DIR, serverChunks),
    web: (hashTree as (dir: string, files?: string[]) => string)(WEB_DIST),
  };
}
