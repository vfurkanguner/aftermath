import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
// The build stamp is defined by the package script: its path, hashing and chunk filter are reused, never copied.
// (Importing it is safe: its `main` only runs when it is the entry script. Types: scripts/package.d.mts.)
import { APP_PATH as APP_REL_PATH, hashTree, serverRuntimeChunks } from "../../scripts/package.mjs";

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

export { APP_REL_PATH };
export const APP_PATH = join(repoRoot, APP_REL_PATH);
export const ASAR_REL = "Contents/Resources/app.asar";
export const SHIPPED_ASAR = join(APP_PATH, ASAR_REL);
/** `ensureProbe`'s output; git-ignored. */
export const PROBE_DIR = join(repoRoot, "e2e/.packaged");
export const PROBE_APP = join(PROBE_DIR, "Aftermath-probe.app");
/** The probe's executable, as the bundle names it. */
export const PROBE_BINARY = join(PROBE_APP, "Contents/MacOS/Aftermath");
/** The harness's window hider (test instrumentation, not an app switch), loaded by the probe-only bootstrap entry. */
export const HIDE_WINDOW_SOURCE = join(here, "hide-window.cjs");
/** The probe-only bootstrap entry (`ensureProbe` makes it the probe's `main`). */
export const PROBE_BOOTSTRAP_SOURCE = join(here, "probe-bootstrap.cjs");
/** `ensureProbe`'s record of which shipped asar and which instrumentation the probe was built from. */
export const PROBE_SOURCE_FILE = join(PROBE_DIR, "probe-source.json");
export const PROBE_STALE =
  "packaged target refused: the probe was built from another shipped asar or other instrumentation than the current ones; run the suite with a probe spec (global-setup rebuilds and proves it)";
/**
 * Written only by the hiding proof (`e2e/helpers/probe-proof.ts`): the probe asar sha256 for which
 * a guarded launch showed the window hidden (not visible, no on-screen window of the pid).
 * `global-setup` runs the proof after building the probe.
 */
export const PROBE_HIDING_PROOF = join(PROBE_DIR, "hiding-proof.json");
export const PROBE_UNPROVEN =
  "packaged target refused: the probe's window hiding is not proven for this probe (E2E windows are never visible); run the hiding proof first";

export type HidingProof = { probeAsarSha256: string; provenAt: string; visible: boolean; onscreen: number; requested: number };

/** The proof on disk when it is a passing proof for the probe as it is now, else undefined. */
export function probeHidingProof(): HidingProof | undefined {
  try {
    const proof = JSON.parse(readFileSync(PROBE_HIDING_PROOF, "utf8")) as HidingProof;
    const ok = proof.visible === false && proof.onscreen === 0 && proof.requested > 0;
    return ok && proof.probeAsarSha256 === probeAsarSha256() ? proof : undefined;
  } catch {
    return undefined;
  }
}

/** A file's sha256, hashed again only when its identity (inode, size, mtime) changes. */
const hashCache = new Map<string, { key: string; sha256: string }>();
function cachedSha256(path: string): string {
  const st = statSync(path);
  const key = `${st.ino}:${st.size}:${st.mtimeMs}`;
  const hit = hashCache.get(path);
  if (hit?.key === key) return hit.sha256;
  const sha256 = sha256File(path);
  hashCache.set(path, { key, sha256 });
  return sha256;
}

/**
 * B-I4: the probe on disk was built from TODAY's shipped asar, hider and bootstrap. A run that skips
 * `ensureProbe` (a file filter global-setup did not see as a probe spec) must not drive a probe
 * built from an older package under its own, still valid, hiding proof.
 */
export function probeIsCurrent(): boolean {
  try {
    const have = JSON.parse(readFileSync(PROBE_SOURCE_FILE, "utf8")) as {
      shippedAsarSha256?: string;
      hiderSha256?: string;
      bootstrapSha256?: string;
    };
    return (
      have.shippedAsarSha256 === cachedSha256(SHIPPED_ASAR) &&
      have.hiderSha256 === sha256File(HIDE_WINDOW_SOURCE) &&
      have.bootstrapSha256 === sha256File(PROBE_BOOTSTRAP_SOURCE)
    );
  } catch {
    return false;
  }
}

let probeAsarHash: { key: string; sha256: string } | undefined;
/**
 * The probe asar's sha256, hashed again only when its identity (inode, size, mtime) changes: a
 * rebuild writes a new file, so a cached hash never outlives the asar it was taken from.
 */
export function probeAsarSha256(): string {
  const asar = join(PROBE_APP, ASAR_REL);
  const st = statSync(asar);
  const key = `${st.ino}:${st.size}:${st.mtimeMs}`;
  if (probeAsarHash?.key !== key) probeAsarHash = { key, sha256: sha256File(asar) };
  return probeAsarHash.sha256;
}
/** Where macOS puts a packaged app's data below `HOME`. */
export const PACKAGED_DATA_SUBPATH = join("Library", "Application Support", "Aftermath");
/** The packaged app's Electron profile dir inside its data dir (profile.ts `ELECTRON_PROFILE_DIR`): its userData and single-instance lock. */
export const PACKAGED_ELECTRON_PROFILE_DIR = "electron";

const WEB_DIST = join(repoRoot, "apps/web/dist");
const MAIN_DIST = join(repoRoot, "apps/desktop/dist/main.js");
const PRELOAD_DIST = join(repoRoot, "apps/desktop/dist/preload.cjs");
const SERVER_DIST_DIR = join(repoRoot, "packages/server/dist");
/** Device panel Task 5: the iOS device helper the package ships in Contents/Resources (its unsigned build). */
const DEVICE_HELPER_BUILD = join(repoRoot, "apps/device-helper/.build/release/aftermath-device-helper");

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

/** `t` defaults to the run's target; a spec may drive another one (phase 8 drives the probe from any run). */
export function appEntry(t: Target = target()): AppEntry {
  switch (t) {
    case "payload":
      return { executablePath: stockElectron(), args: [SHIPPED_ASAR] };
    case "dev":
      return { executablePath: stockElectron(), args: [join(repoRoot, "apps/desktop/dist/main.js")] };
    case "packaged":
      // The owner's rule is absolute: no packaged launch until hiding is proven for this probe.
      if (!probeIsCurrent()) throw new Error(PROBE_STALE);
      if (probeHidingProof() === undefined) throw new Error(PROBE_UNPROVEN);
      // No args: the probe's own bootstrap entry loads hide-window.cjs (a packaged app ignores -r).
      return { executablePath: PROBE_BINARY, args: [] };
  }
}

/**
 * The `file:` URL of the page the app loads. Shipped targets load it from inside the asar;
 * `dev` loads the workspace build.
 */
export function webIndexUrl(t: Target = target()): string {
  if (t === "dev") return pathToFileURL(join(WEB_DIST, "index.html")).href;
  // The probe loads the web bundle from its own asar (byte-identical to the shipped one's).
  const asar = t === "packaged" ? join(PROBE_APP, ASAR_REL) : SHIPPED_ASAR;
  return pathToFileURL(join(asar, "apps/web/dist/index.html")).href;
}

/**
 * A directory the test process can `readdirSync` for the web bundle's assets. Node cannot read
 * inside an asar, so every target reads the workspace build; the stale guard has already proven
 * that the shipped web bundle is byte-identical to it.
 */
export const webAssetsDir = (): string => join(WEB_DIST, "assets");

// ---- build stamp ---------------------------------------------------------------------------

export type DistHashes = { main: string; preload: string; server: string; web: string; deviceHelper: string };
export type BuildStamp = { commit: string; dirty: boolean; builtAt: string; distSha256: DistHashes };

export const sha256File = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

/** The sha256 of the repo's current build output, in the shape `aftermathBuild.distSha256` has. */
export function currentDistHashes(): DistHashes {
  const serverChunks = serverRuntimeChunks(SERVER_DIST_DIR);
  return {
    main: sha256File(MAIN_DIST),
    preload: sha256File(PRELOAD_DIST),
    server: hashTree(SERVER_DIST_DIR, serverChunks),
    web: hashTree(WEB_DIST),
    deviceHelper: sha256File(DEVICE_HELPER_BUILD),
  };
}
