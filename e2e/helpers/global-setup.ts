import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { extractFile } from "@electron/asar";
import { ensureProbe } from "./probe";
import { proveProbeHiding } from "./probe-proof";
import { resetPhase } from "./report";
import { currentDistHashes, repoRoot, SHIPPED_ASAR, target, type BuildStamp } from "./target";

/** The list is shared with `e2e/report-index.mjs`, which cannot import TypeScript. */
const phasesFile = join(dirname(fileURLToPath(import.meta.url)), "phases.json");
const { phases, live: LIVE_PHASE } = JSON.parse(readFileSync(phasesFile, "utf8")) as { phases: string[]; live: string };
export const PHASES: readonly string[] = phases;

/** HEAD as `assertPackageFresh` saw it at the start of the run (read by phase 8's bundle-layout). */
export const SETUP_HEAD_ENV = "E2E_SETUP_HEAD";
const STALE_MESSAGE = "package is stale: run vp run package";
/** Specs that launch the probe app. */
const PROBE_SPEC = /phase-8-packaged|live-/;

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
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
  if (stamp.commit !== head) throw new Error(`${STALE_MESSAGE} (stamped commit ${stamp.commit} is not HEAD ${head})`);
  // The commit the guard accepted, for tests that compare against it: HEAD may move mid-run
  // (other agents commit), the package under test does not. Workers inherit this env.
  process.env[SETUP_HEAD_ENV] = head;
  const now = currentDistHashes();
  for (const part of ["main", "preload", "server", "web"] as const) {
    if (stamp.distSha256[part] !== now[part]) throw new Error(`${STALE_MESSAGE} (${part} differs from the build output)`);
  }
}

/** True when this invocation can run a spec that launches the probe (no file filter selects every spec). */
function runIncludesProbeSpecs(): boolean {
  const filters = process.argv.slice(2).filter((a) => /\.spec\.ts$|\.spec$/.test(a) || /spec/.test(a));
  return filters.length === 0 || filters.some((a) => PROBE_SPEC.test(a));
}

export default async function globalSetup(): Promise<void> {
  const live = process.env.AFTERMATH_LIVE_CLAUDE === "1";
  for (const phase of live ? [...PHASES, LIVE_PHASE] : PHASES) resetPhase(phase);
  const probe = runIncludesProbeSpecs();
  if (target() !== "dev" || probe) assertPackageFresh();
  if (probe) {
    await ensureProbe();
    // The packaged target stays refused unless this proves the probe's windows are hidden.
    await proveProbeHiding();
  }
}
