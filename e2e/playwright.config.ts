import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type ReporterDescription } from "@playwright/test";
import { specsNotFor } from "./helpers/platforms.mjs";
import { PERF_TAG_GREP } from "./helpers/report";
import { globalTimeoutOf, stopAtFromEnv } from "./helpers/stop-at.mjs";

const TEST_TIMEOUT_MS = 30_000;

/**
 * `run.mjs` runs the suite in three lanes (P10-R28), one Playwright invocation each, one after the
 * other:
 * - `functional`: every test without the `@perf` tag outside the device specs, fully parallel on
 *   FUNCTIONAL_WORKERS workers (each test owns its temp HOME, data dir, server port, repos and
 *   scratch dirs);
 * - `device`: every test without the `@perf` tag in the device specs, serially on one worker,
 *   after the functional lane has exited;
 * - `perf`: every `@perf` test, serially on one worker, after the device lane has exited and
 *   behind the load gate.
 * A bare `playwright test` (no lane) runs everything serially on one worker, as before the lanes.
 */
const LANE_ENV = "AFTERMATH_E2E_LANE";
const FUNCTIONAL = "functional";
const DEVICE = "device";
const PERF = "perf";
const LANES = [FUNCTIONAL, DEVICE, PERF];
/** Measured on the 10-core M4 (see the e2e-lanes report). `AFTERMATH_E2E_WORKERS` overrides it for a measurement. */
const FUNCTIONAL_WORKERS = 4;
/**
 * The specs that boot a real simulator or emulator. Owner rule (2026-12-01): only one device test
 * runs at a time, and iOS and Android never run side by side. In the 4-worker functional lane
 * they did (full run 3, 2026-12-02: up to four 4 GB emulators and three simulators booting at
 * once on a 24 GB Mac, two Android boots that never finished in 10 min, a Safari `openurl` that
 * timed out), so they run in their own lane, one test at a time, with nothing else running.
 * `ios/*.spec.ts`: the iPhone app's own e2e on the simulator (iPhone M6).
 */
const DEVICE_SPECS = ["phase-12-*.spec.ts", "phase-14-owner-only.spec.ts", "ios/*.spec.ts"];

/**
 * Telemetry switches the caller's shell may carry (an owner who keeps `E2E_TELEMETRY_DISABLED=1`
 * exported, say). The suite never inherits them: an app launched from a runner that has one would
 * pass it to every child, so a test proving that Aftermath's own spawn turns telemetry off
 * (`test-run-telemetry-off`) would prove nothing. Dropped here, before any worker or app starts.
 */
const CALLER_TELEMETRY_ENV = ["E2E_TELEMETRY_DISABLED", "DO_NOT_TRACK"] as const;
for (const name of CALLER_TELEMETRY_ENV) delete process.env[name];

/**
 * `scripts/board-e2e.mjs` (the board's Test column) sets this to a directory: every lane then also
 * writes Playwright's JSON report there, one file per lane (`<lane>.json`), which the adapter
 * turns into the board's `report.json`. Unset: the list reporter only, as before.
 */
const JSON_DIR_ENV = "AFTERMATH_E2E_JSON_DIR";

const lane = process.env[LANE_ENV];
if (lane !== undefined && !LANES.includes(lane)) {
  throw new Error(`${LANE_ENV} must be one of ${LANES.join(", ")}, got "${lane}"`);
}
const functional = lane === FUNCTIONAL;
const workersOverride = Number(process.env.AFTERMATH_E2E_WORKERS ?? "");
const functionalWorkers = Number.isInteger(workersOverride) && workersOverride > 0 ? workersOverride : FUNCTIONAL_WORKERS;
// The live specs spend the owner's own Claude, Codex and Antigravity logins: each is opt-in only.
const liveIgnore = [
  ...(process.env.AFTERMATH_LIVE_CLAUDE === "1" ? [] : ["live-claude.spec.ts"]),
  ...(process.env.AFTERMATH_LIVE_AGENTS === "1" ? [] : ["live-other-agents.spec.ts"]),
];

/**
 * AFT-631: the specs this OS cannot prove anything on (`helpers/platforms.mjs`, the one place the
 * suite states platform needs): on Linux, every spec that launches the Electron app or needs a Mac
 * tool. On macOS, none.
 */
const E2E_DIR = dirname(fileURLToPath(import.meta.url));
const allSpecs = (dir: string, prefix = ""): string[] =>
  readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() && e.name === "ios"
      ? allSpecs(dir, `${prefix}${e.name}/`)
      : e.isFile() && e.name.endsWith(".spec.ts")
        ? [`${prefix}${e.name}`]
        : [],
  );
const platformIgnore = specsNotFor(allSpecs(E2E_DIR), process.platform);

function jsonReporter(): ReporterDescription[] {
  const dir = process.env[JSON_DIR_ENV];
  if (dir === undefined || dir === "") return [];
  // Playwright lets PLAYWRIGHT_JSON_OUTPUT_* override `outputFile` in config; drop them so
  // per-lane reports always land under AFTERMATH_E2E_JSON_DIR (AFT-591 sets them for other repos).
  delete process.env.PLAYWRIGHT_JSON_OUTPUT_FILE;
  delete process.env.PLAYWRIGHT_JSON_OUTPUT_DIR;
  delete process.env.PLAYWRIGHT_JSON_OUTPUT_NAME;
  return [["json", { outputFile: join(dir, `${lane ?? "serial"}.json`) }]];
}

/**
 * `scripts/board-e2e.mjs` sets this to when the run must stop starting tests (epoch ms, its time
 * budget; scripts/board-e2e/budget.mjs): each lane gets what is left as Playwright's
 * `globalTimeout`, so near the board's deadline it starts no more tests and still writes its
 * report, instead of being killed mid-run. At least 1 ms (0 would mean no limit). Unset: none.
 * Never for a `--list` (run.mjs's "how many tests does this lane select"): past the stop time a
 * 1 ms limit failed the listing, so the perf lane read "unknown" and waited at its load gate until
 * the board killed the run (2026-12-09).
 */
const globalTimeout = globalTimeoutOf(stopAtFromEnv(process.env), Date.now(), process.argv);

export default defineConfig({
  ...(globalTimeout === undefined ? {} : { globalTimeout }),
  testDir: ".",
  testMatch: lane === DEVICE ? DEVICE_SPECS : "*.spec.ts",
  testIgnore: functional ? [...liveIgnore, ...DEVICE_SPECS, ...platformIgnore] : [...liveIgnore, ...platformIgnore],
  globalSetup: "./helpers/global-setup.ts",
  globalTeardown: "./helpers/global-teardown.ts",
  ...(lane === PERF ? { grep: PERF_TAG_GREP } : {}),
  ...(functional || lane === DEVICE ? { grepInvert: PERF_TAG_GREP } : {}),
  // The device and perf lanes and a bare run stay on one worker: one device at a time, and a perf
  // number is only valid alone.
  workers: functional ? functionalWorkers : 1,
  fullyParallel: functional,
  // Never: a retried test is a hidden failure, and a retried perf test a relaxed budget.
  retries: 0,
  timeout: TEST_TIMEOUT_MS,
  // One output dir per lane: Playwright clears its output dir at start, so a later lane must not
  // clear an earlier one's (the records directly under test-results/ survive every lane).
  outputDir: `./test-results/${lane ?? "serial"}`,
  // The run-id reporter prints nothing: it names each run (helpers/run-id-reporter.ts).
  reporter: [["list"], ["./helpers/run-id-reporter.ts"], ...jsonReporter()],
});
