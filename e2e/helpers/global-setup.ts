import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { extractFile } from "@electron/asar";
import { assertCaptureBrowserInstalled } from "./auth-browser";
import { ensureProbe } from "./probe";
import { proveProbeHiding } from "./probe-proof";
import { resetPhase } from "./report";
import { resetSharedAppRecords } from "./shared-app-records";
import { checkDistFresh } from "../../scripts/package.mjs";
import { currentDistHashes, repoRoot, SHIPPED_ASAR, target, type BuildStamp } from "./target";

/** The list is shared with `e2e/report-index.mjs`, which cannot import TypeScript. */
const phasesFile = join(dirname(fileURLToPath(import.meta.url)), "phases.json");
const { phases, live: LIVE_PHASE } = JSON.parse(readFileSync(phasesFile, "utf8")) as { phases: string[]; live: string };
export const PHASES: readonly string[] = phases;

/** HEAD as `assertPackageFresh` saw it at the start of the run (read by phase 8's bundle-layout). */
export const SETUP_HEAD_ENV = "E2E_SETUP_HEAD";
const STALE_MESSAGE = "package is stale: run vp run package";
/**
 * Where global-setup records the HEAD the stale guard accepted, for `report-index.mjs` (which runs
 * in another process after Playwright): the index's `run.commit` is that HEAD, never a later one.
 * `run.mjs` names one file per run in this env var, so two runs never share it; a bare Playwright
 * invocation (no run.mjs) writes nowhere, since no index follows it.
 */
export const SETUP_HEAD_FILE_ENV = "AFTERMATH_E2E_SETUP_HEAD_FILE";
/** A spec launches the probe when its source names the packaged target or the probe binary. */
const PROBE_LAUNCH = /target:\s*"packaged"|PROBE_BINARY|launchProbe/;
const SPEC_DIR = join(repoRoot, "e2e");
/** Every spec file that launches the probe, read from the specs themselves (B-I4): never a hand list. */
const probeSpecs = (): string[] =>
  readdirSync(SPEC_DIR).filter((f) => f.endsWith(".spec.ts") && PROBE_LAUNCH.test(readFileSync(join(SPEC_DIR, f), "utf8")));

/** The `aftermathBuild` stamp inside the shipped asar's root `package.json`. */
function shippedStamp(): BuildStamp {
  if (!existsSync(SHIPPED_ASAR)) throw new Error(`${STALE_MESSAGE} (no package at ${SHIPPED_ASAR})`);
  const manifest = JSON.parse(extractFile(SHIPPED_ASAR, "package.json").toString("utf8")) as {
    aftermathBuild?: BuildStamp;
  };
  if (manifest.aftermathBuild === undefined) throw new Error(`${STALE_MESSAGE} (no build stamp)`);
  return manifest.aftermathBuild;
}

/** Fails the whole run unless the shipped package was built from this commit and today's build output. */
export function assertPackageFresh(): void {
  const stamp = shippedStamp();
  // One definition of dirty (package.mjs `worktreeDirty`): a package built from uncommitted source
  // never stands for a commit.
  if (stamp.dirty) throw new Error(`${STALE_MESSAGE} (the package was built from a dirty work tree; commit, then package)`);
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
  if (stamp.commit !== head) throw new Error(`${STALE_MESSAGE} (stamped commit ${stamp.commit} is not HEAD ${head})`);
  // One definition of fresh (package.mjs `checkDistFresh`): the workspace dist is the last package
  // build's output from today's inputs, so an edited source without a rebuild fails here too.
  try {
    checkDistFresh();
  } catch (error) {
    throw new Error(`${STALE_MESSAGE} (${error instanceof Error ? error.message : String(error)})`);
  }
  // The commit the guard accepted, for tests that compare against it: HEAD may move mid-run
  // (other agents commit), the package under test does not. Workers inherit this env.
  process.env[SETUP_HEAD_ENV] = head;
  const setupHeadFile = process.env[SETUP_HEAD_FILE_ENV];
  if (setupHeadFile !== undefined && setupHeadFile !== "") {
    mkdirSync(dirname(setupHeadFile), { recursive: true });
    writeFileSync(setupHeadFile, `${head}\n`);
  }
  const now = currentDistHashes();
  for (const part of ["main", "preload", "server", "web", "deviceHelper"] as const) {
    if (stamp.distSha256[part] !== now[part]) throw new Error(`${STALE_MESSAGE} (${part} differs from the build output)`);
  }
}

/**
 * True when this invocation can launch the probe: the run's target is the probe, no file filter
 * selects every spec, or a filter matches a spec that launches it. (`appEntry("packaged")` also
 * refuses a probe built from another package, so a miss here fails loudly, never silently.)
 */
function runIncludesProbeSpecs(): boolean {
  if (target() === "packaged") return true;
  const filters = process.argv.slice(2).filter((a) => /spec/.test(a));
  if (filters.length === 0) return true;
  const specs = probeSpecs();
  return filters.some((a) => specs.some((spec) => spec.includes(a.replace(/^.*\//, "")) || a.includes(spec.replace(/\.ts$/, ""))));
}

/**
 * `run.mjs` names one marker file per run here: the first lane's setup resets every phase and
 * creates it, a later lane of the same run finds it and keeps what the earlier lane wrote, so both
 * lanes land in one artifact tree. Without the variable (a bare Playwright run) every setup resets.
 */
/** A spec drives the capture browser (phase 14 sign-in) when its source imports it. */
const CAPTURE_BROWSER_USE = /helpers\/auth-browser/;

/** Whether this run includes a spec that drives the capture browser (every spec when unfiltered). */
function runIncludesCaptureBrowserSpecs(): boolean {
  const filters = process.argv.slice(2).filter((a) => /spec/.test(a));
  const specs = readdirSync(SPEC_DIR).filter((f) => f.endsWith(".spec.ts") && CAPTURE_BROWSER_USE.test(readFileSync(join(SPEC_DIR, f), "utf8")));
  if (filters.length === 0) return specs.length > 0;
  return filters.some((a) => specs.some((spec) => spec.includes(a.replace(/^.*\//, "")) || a.includes(spec.replace(/\.ts$/, ""))));
}

export const RESET_MARKER_ENV = "AFTERMATH_E2E_RESET_MARKER";
/** `1`: this run leaves e2e/artifacts as they are (a harness test that selects no test). */
export const NO_ARTIFACT_RESET_ENV = "AFTERMATH_E2E_NO_ARTIFACT_RESET";

export const LIVE_PHASES = (): string[] => (process.env.AFTERMATH_LIVE_CLAUDE === "1" ? [...PHASES, LIVE_PHASE] : [...PHASES]);

export default async function globalSetup(): Promise<void> {
  // No test reaches the live auth Worker: unset, the app defaults to https://auth.getaftermath.co.
  // Every launch inherits `none` (no account sign-in) unless its spec sets its fake Worker's URL.
  // Workers inherit this env.
  process.env.AFTERMATH_AUTH_URL = "none";
  const marker = process.env[RESET_MARKER_ENV];
  // 2026-12-23: a harness test that drives run.mjs in the real checkout (scripts/board-e2e/
  // json-dir-env.test.mjs, no test selected) wiped the committed e2e/artifacts (717 files): such a
  // run keeps them (`NO_ARTIFACT_RESET_ENV`).
  const keep = process.env[NO_ARTIFACT_RESET_ENV] === "1";
  if (!keep && (marker === undefined || marker === "" || !existsSync(marker))) {
    for (const phase of LIVE_PHASES()) resetPhase(phase);
    resetSharedAppRecords();
    if (marker !== undefined && marker !== "") {
      mkdirSync(dirname(marker), { recursive: true });
      writeFileSync(marker, `${new Date().toISOString()}\n`);
    }
  }
  // Up front, not mid-spec: the capture browser is the repo's own install.
  if (runIncludesCaptureBrowserSpecs()) assertCaptureBrowserInstalled();
  const probe = runIncludesProbeSpecs();
  if (target() !== "dev" || probe) assertPackageFresh();
  if (probe) {
    await ensureProbe();
    // The packaged target stays refused unless this proves the probe's windows are hidden.
    await proveProbeHiding();
  }
}
