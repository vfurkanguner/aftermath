import { defineConfig } from "@playwright/test";
import { PERF_TAG_GREP } from "./helpers/report";

const TEST_TIMEOUT_MS = 30_000;

/**
 * `run.mjs` runs the suite in two lanes (P10-R28), one Playwright invocation each:
 * - `functional`: every test without the `@perf` tag, fully parallel on FUNCTIONAL_WORKERS workers
 *   (each test owns its temp HOME, data dir, server port, repos and scratch dirs);
 * - `perf`: every `@perf` test, serially on one worker, after the functional lane has exited and
 *   behind the load gate.
 * A bare `playwright test` (no lane) runs everything serially on one worker, as before the lanes.
 */
const LANE_ENV = "AFTERMATH_E2E_LANE";
const FUNCTIONAL = "functional";
const PERF = "perf";
/** Measured on the 10-core M4 (see the e2e-lanes report). `AFTERMATH_E2E_WORKERS` overrides it for a measurement. */
const FUNCTIONAL_WORKERS = 4;

/**
 * Telemetry switches the caller's shell may carry (an owner who keeps `E2E_TELEMETRY_DISABLED=1`
 * exported, say). The suite never inherits them: an app launched from a runner that has one would
 * pass it to every child, so a test proving that Aftermath's own spawn turns telemetry off
 * (`test-run-telemetry-off`) would prove nothing. Dropped here, before any worker or app starts.
 */
const CALLER_TELEMETRY_ENV = ["E2E_TELEMETRY_DISABLED", "DO_NOT_TRACK"] as const;
for (const name of CALLER_TELEMETRY_ENV) delete process.env[name];

const lane = process.env[LANE_ENV];
if (lane !== undefined && lane !== FUNCTIONAL && lane !== PERF) {
  throw new Error(`${LANE_ENV} must be "${FUNCTIONAL}" or "${PERF}", got "${lane}"`);
}
const functional = lane === FUNCTIONAL;
const workersOverride = Number(process.env.AFTERMATH_E2E_WORKERS ?? "");
const functionalWorkers = Number.isInteger(workersOverride) && workersOverride > 0 ? workersOverride : FUNCTIONAL_WORKERS;

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  // The live spec spends real money on the owner's Claude login: opt-in only.
  testIgnore: process.env.AFTERMATH_LIVE_CLAUDE === "1" ? [] : ["live-*.spec.ts"],
  globalSetup: "./helpers/global-setup.ts",
  globalTeardown: "./helpers/global-teardown.ts",
  ...(lane === PERF ? { grep: PERF_TAG_GREP } : {}),
  ...(functional ? { grepInvert: PERF_TAG_GREP } : {}),
  // The perf lane and a bare run stay on one worker: a perf number is only valid alone.
  workers: functional ? functionalWorkers : 1,
  fullyParallel: functional,
  // Never: a retried test is a hidden failure, and a retried perf test a relaxed budget.
  retries: 0,
  timeout: TEST_TIMEOUT_MS,
  // One output dir per lane: Playwright clears its output dir at start, so the perf lane must not
  // clear the functional lane's (the records directly under test-results/ survive both).
  outputDir: `./test-results/${lane ?? "serial"}`,
  reporter: [["list"]],
});
