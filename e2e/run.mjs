// node e2e/run.mjs [--failed] [--all] [playwright args...]
//
// Runs the E2E suite in three lanes (P10-R28), then indexes the artifacts once:
// 1. functional: every test without the `@perf` tag outside the device specs, fully parallel
//    (playwright.config.ts);
// 2. device: every test without the `@perf` tag in the device specs (real simulators and
//    emulators), serially on one worker, after the functional lane has exited: one device test at
//    a time, iOS and Android never side by side (owner rule 2026-12-01);
// 3. perf: every `@perf` test, serially on one worker, after the device lane has exited and once
//    the load gate opens. It never overlaps anything.
// Every lane writes into one e2e/artifacts tree (the first lane's global setup resets it; the
// later ones keep it) and one index.
//
// - default: each lane stops at its first failure (`--max-failures=1`); a failed functional lane
//   skips the perf lane. The failed tests are printed with the command that reruns only them.
// - `--failed` (`vp run e2e:failed`): reruns, lane by lane, only the last run's failed tests (and
//   the tests that never ran because the lane stopped early); a lane that never started runs in
//   full; a lane that passed is skipped. This is a partial run: it resets the artifacts.
// - `--all` or AFTERMATH_E2E_ALL=1 (`vp run e2e:all`): no stop at the first failure, and the perf
//   lane runs even after a functional failure (full reports).
// - a selection with no `@perf` test (a spec or `--grep` without one): the perf lane is listed
//   first (`playwright test --list`, no setup, no app) and, when it would run nothing, is marked
//   `skipped` without waiting on the load gate, so a caller's E2E lock is never held through it.
//   A skipped lane counts as a success, takes no part in the HEAD agreement, and `--failed`
//   treats it as a lane that never ran.
// A partial run wipes e2e/artifacts like before; restore the committed ones with
//   git checkout -- e2e/artifacts && git clean -fdq e2e/artifacts
//
// `vp run e2e -- --grep x` forwards its args with the literal `--`, and Playwright reads
// everything after a `--` as file filters: that one separator is dropped.
//
// Runs overlap (the board runs up to 3 at once, each in its own card worktree): every test owns
// its temp HOME, data dir, Electron user-data dir, ports and Bonjour type. The device lane is the
// one thing that cannot run twice on a machine (real simulators and emulators): it takes the named
// exclusive lock `device` (helpers/exclusive-lock.mjs) for as long as it runs, so another run's
// device lane waits for it while everything else goes on. A selection with no device test lists
// the lane first (as for perf, below) and skips it without the lock.
//
// On macOS the run holds a no-idle-sleep assertion (`caffeinate -w <this pid>`), and afterwards it
// reads the power log: a host that slept or dark-woke during the run freezes the app mid-test (a
// turn that "stays running", a click that never gets a frame) and wall-clock timeouts expire on
// wake. Such a run is not evidence of anything, so it says so loudly.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { loadavg } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sweepStaleAvdHomes } from "./helpers/avd-fixtures.mjs";
import { acquireSync, LockTimeout, lockTimeoutMs, release } from "./helpers/exclusive-lock.mjs";
import { powerEventsSince } from "./helpers/power-log.mjs";
import { pastStop, stopAtFromEnv, TIME_BUDGET_REASON } from "./helpers/stop-at.mjs";
import { sweepStaleDeviceSets } from "./helpers/device-sets.mjs";
import { sweepStaleIosDevices, sweepStaleIosLogs } from "./helpers/ios-devices.mjs";

const SEPARATOR = "--";
const FAILED_FLAG = "--failed";
const ALL_FLAG = "--all";
const ALL_ENV = "AFTERMATH_E2E_ALL";
const CAFFEINATE = "/usr/bin/caffeinate";
/** -i: no idle sleep, -m: no disk idle sleep, -s: no system sleep on AC. Lid-close on battery still sleeps. */
const CAFFEINATE_FLAGS = "-ims";

/** The perf lane's load gate: the 1-minute load under 8 and the 5-minute load under 12. */
const LOAD_GATE_1MIN = 8;
const LOAD_GATE_5MIN = 12;
const LOAD_GATE_POLL_MS = 60_000;
const MS_PER_MIN = 60_000;

const LANES = ["functional", "device", "perf"];
/**
 * A lane split out of another since a recorded run (device out of functional, 2026-12-02): until
 * it has a record of its own, `--failed` reruns its tests that failed or never ran in the lane
 * that ran them, from that lane's last-run file, instead of the whole new lane.
 */
const SPLIT_FROM = { device: "functional" };
const LANE_ENV = "AFTERMATH_E2E_LANE";
const PASSED = "passed";
const FAILED = "failed";
const NOT_RUN = "not-run";
/** The perf lane when the selection holds no `@perf` test: not run, no load gate, not a failure. */
const SKIPPED = "skipped";

const TARGETS = ["payload", "packaged", "dev"];
const DEFAULT_TARGET = "payload";
const target = process.env.AFTERMATH_E2E_TARGET ?? DEFAULT_TARGET;
if (!TARGETS.includes(target)) {
  console.error(`AFTERMATH_E2E_TARGET must be one of ${TARGETS.join(", ")}, got "${target}"`);
  process.exit(1);
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const e2e = join(root, "e2e");
const TEST_RESULTS = join(e2e, "test-results");
/** The last run's lane outcomes, read by `--failed`. */
const LANES_FILE = join(TEST_RESULTS, "lanes.json");
const lastRunFileOf = (lane) => join(TEST_RESULTS, `last-run-${lane}.json`);

const rawArgs = process.argv.slice(2);
if (rawArgs[0] === SEPARATOR) rawArgs.shift();
const rerunFailed = rawArgs.includes(FAILED_FLAG);
const runAll = rawArgs.includes(ALL_FLAG) || process.env[ALL_ENV] === "1";
/** The caller's Playwright args (filters, reporters): passed to every lane and recorded in the index. */
const args = rawArgs.filter((a) => a !== FAILED_FLAG && a !== ALL_FLAG);
const userSetsMaxFailures = args.some((a) => a.startsWith("--max-failures") || a === "-x");

const playwright = join(root, "node_modules", ".bin", "playwright");
const config = join(e2e, "playwright.config.ts");
/** A board run's stop time (scripts/board-e2e/budget.mjs), or null. */
const stopAt = stopAtFromEnv(process.env);
const onMac = process.platform === "darwin";

/** The previous run's lane outcomes, or null. */
const readLanes = () => {
  try {
    return JSON.parse(readFileSync(LANES_FILE, "utf8"));
  } catch {
    return null;
  }
};
const previous = readLanes();
if (rerunFailed && previous === null) {
  console.error(`${FAILED_FLAG}: no previous lane run is recorded (${LANES_FILE}); run vp run e2e first`);
  process.exit(1);
}

// A full run starts from an empty test-results/ (Playwright used to clear it as its one output
// dir); a rerun keeps it, for the last-run files.
if (!rerunFailed) rmSync(TEST_RESULTS, { recursive: true, force: true });
mkdirSync(TEST_RESULTS, { recursive: true });

/**
 * global-setup writes the HEAD its stale guard accepted into the file this env var names (one per
 * run and lane, by this process's pid): a previous run's must never count, and a second run
 * started meanwhile must never overwrite or delete it.
 */
const SETUP_HEAD_FILE_ENV = "AFTERMATH_E2E_SETUP_HEAD_FILE";
const setupHeadFileOf = (lane) => join(e2e, ".packaged", `setup-head-${process.pid}-${lane}`);
/** global-setup's reset marker: the first lane of this run resets the artifacts, a later one keeps them. */
const RESET_MARKER_ENV = "AFTERMATH_E2E_RESET_MARKER";
const RESET_MARKER = join(TEST_RESULTS, `.reset-${process.pid}`);
rmSync(RESET_MARKER, { force: true });
for (const lane of LANES) rmSync(setupHeadFileOf(lane), { force: true });

// Phase 12's fixture simulators live in private device sets under the temp dir; a run killed by
// SIGKILL leaves its set (and a booted simulator) behind. Sweep those whose creator is gone first.
const deviceSets = sweepStaleDeviceSets();
if (deviceSets.swept > 0 || deviceSets.refused > 0) {
  console.log(`device sets: swept ${deviceSets.swept} stale, kept ${deviceSets.kept} live, refused ${deviceSets.refused} (not a set)`);
}
// iPhone M6's run-owned simulators are swept by the device lane only (below): its `simctl` calls
// would hold up every other run whenever CoreSimulatorService is slow to answer.
// Its fixture AVDs likewise (a private AVD home and HOME each, with any emulator started there).
const avdHomes = sweepStaleAvdHomes();
if (avdHomes.swept > 0 || avdHomes.refused > 0) {
  console.log(`AVD homes: swept ${avdHomes.swept} stale, kept ${avdHomes.kept} live, refused ${avdHomes.refused} (not ours)`);
}

// One no-sleep assertion for the whole run, every lane and the load gate between them.
if (onMac && existsSync(CAFFEINATE)) {
  spawn(CAFFEINATE, [CAFFEINATE_FLAGS, "-w", String(process.pid)], { stdio: "ignore", detached: true }).unref();
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const minutes = (ms) => (ms / MS_PER_MIN).toFixed(1);

/**
 * Blocks until the machine is quiet enough for perf numbers; returns how long it waited, or null
 * when the run's stop time came first (a board run: `AFTERMATH_E2E_STOP_AT`).
 */
function loadGate() {
  const started = Date.now();
  for (;;) {
    const [one, five] = loadavg();
    if (one < LOAD_GATE_1MIN && five < LOAD_GATE_5MIN) {
      console.log(`load gate open: loadavg ${one.toFixed(2)} / ${five.toFixed(2)} (after ${minutes(Date.now() - started)} min)`);
      return Date.now() - started;
    }
    if (pastStop(stopAt)) {
      console.log(`load gate: the run's stop time came first (loadavg ${one.toFixed(2)} / ${five.toFixed(2)})`);
      return null;
    }
    console.log(`load gate closed: loadavg ${one.toFixed(2)} / ${five.toFixed(2)} (needs < ${LOAD_GATE_1MIN} / < ${LOAD_GATE_5MIN}); waiting ${LOAD_GATE_POLL_MS / 1000} s`);
    sleepSync(LOAD_GATE_POLL_MS);
  }
}

/** Reads a lane's setup-head file once and removes it: it belongs to no later run. */
function readSetupHead(lane) {
  const file = setupHeadFileOf(lane);
  if (!existsSync(file)) return null;
  const head = readFileSync(file, "utf8").trim();
  rmSync(file, { force: true });
  return head === "" ? null : head;
}

/** Runs one lane as its own Playwright invocation. */
function runLane(lane, laneArgs) {
  const playwrightArgs = [
    "test",
    "-c",
    config,
    ...args,
    ...laneArgs,
    `--last-failed-file=${lastRunFileOf(lane)}`,
    "--pass-with-no-tests",
    ...(runAll || userSetsMaxFailures ? [] : ["--max-failures=1"]),
  ];
  console.log(`\n=== ${lane} lane${laneArgs.length > 0 ? ` (${laneArgs.join(" ")})` : ""} ===`);
  const startedAt = Date.now();
  const laneEnv = {
    ...process.env,
    AFTERMATH_E2E_TARGET: target,
    [LANE_ENV]: lane,
    [SETUP_HEAD_FILE_ENV]: setupHeadFileOf(lane),
    [RESET_MARKER_ENV]: RESET_MARKER,
  };
  // Playwright gives PLAYWRIGHT_JSON_OUTPUT_* precedence over the config's `outputFile`: when
  // board-e2e expects per-lane JSON files in AFTERMATH_E2E_JSON_DIR, drop the board's generic
  // projectReportEnv (AFT-591) so each lane writes `<jsonDir>/<lane>.json`.
  if (laneEnv.AFTERMATH_E2E_JSON_DIR) {
    delete laneEnv.PLAYWRIGHT_JSON_OUTPUT_FILE;
    delete laneEnv.PLAYWRIGHT_JSON_OUTPUT_DIR;
    delete laneEnv.PLAYWRIGHT_JSON_OUTPUT_NAME;
  }
  const result = spawnSync(playwright, playwrightArgs, {
    cwd: root,
    stdio: "inherit",
    env: laneEnv,
  });
  const finishedAt = Date.now();
  const exitCode = result.status ?? 1;
  return {
    status: exitCode === 0 ? PASSED : FAILED,
    exitCode,
    // AFT-624: a lane killed by a signal writes no Playwright report; the board names the signal.
    ...(result.signal ? { signal: result.signal } : {}),
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date(finishedAt).toISOString(),
    wallMs: finishedAt - startedAt,
    setupHead: readSetupHead(lane),
    args: laneArgs,
  };
}

// Copied before any lane runs: the parent lane's run rewrites its last-run file.
const splitPlans = {};
if (rerunFailed) {
  for (const [lane, parent] of Object.entries(SPLIT_FROM)) {
    if (previous?.lanes?.[lane] !== undefined || previous?.lanes?.[parent]?.status !== FAILED) continue;
    if (!existsSync(lastRunFileOf(parent))) continue;
    writeFileSync(lastRunFileOf(lane), readFileSync(lastRunFileOf(parent)));
    splitPlans[lane] = ["--last-failed"];
  }
}

/** What each lane does in this invocation: `null` = skip, else its extra args. */
function planOf(lane) {
  if (!rerunFailed) return [];
  if (splitPlans[lane] !== undefined) return splitPlans[lane];
  const before = previous?.lanes?.[lane]?.status;
  if (before === FAILED) return ["--last-failed"];
  if (before === NOT_RUN || before === SKIPPED || before === undefined) return [];
  return null;
}

/** `Total: N tests` in `playwright test --list` output. */
const LIST_TOTAL = /Total: (\d+) tests?/;

/**
 * How many tests a lane would run with the caller's filters, listed under the lane's env (its
 * config: the perf lane's `@perf` grep, the device lane's specs) without running anything; null
 * when unknown (the perf gate, or the device lock, stays).
 */
function laneSelection(lane, laneArgs) {
  const listed = spawnSync(
    playwright,
    ["test", "-c", config, ...args, ...laneArgs, `--last-failed-file=${lastRunFileOf(lane)}`, "--list", "--pass-with-no-tests"],
    { cwd: root, encoding: "utf8", env: { ...process.env, AFTERMATH_E2E_TARGET: target, [LANE_ENV]: lane } },
  );
  if (listed.status !== 0) return null;
  const m = LIST_TOTAL.exec(listed.stdout ?? "");
  // `--pass-with-no-tests` with nothing selected prints no total line at all.
  return m === null ? (/No tests found/.test(`${listed.stdout ?? ""}${listed.stderr ?? ""}`) ? 0 : null) : Number(m[1]);
}

/** Seconds-resolution log: start one second early so an event in the first second counts. */
const startedAtMs = Date.now() - 1000;
const startedIso = new Date().toISOString();
const loadavgStart = loadavg();
const lanes = {};
let loadGateWaitMs = null;
for (const lane of LANES) {
  const plan = planOf(lane);
  if (plan === null) {
    console.log(`\n=== ${lane} lane: passed last time, skipped ===`);
    continue;
  }
  // A board run's stop time has passed: no lane starts (nor its load gate or device-lock wait).
  // The board then gets the report it has instead of killing the run at its deadline.
  if (pastStop(stopAt)) {
    lanes[lane] = { status: NOT_RUN, exitCode: null, reason: TIME_BUDGET_REASON };
    console.log(`\n=== ${lane} lane: not run, ${TIME_BUDGET_REASON} ===`);
    continue;
  }
  const earlierFailed = Object.values(lanes).some((l) => l.status !== PASSED);
  if (earlierFailed && !runAll) {
    lanes[lane] = { status: NOT_RUN, exitCode: null, reason: "an earlier lane failed (fail-fast)" };
    console.log(`\n=== ${lane} lane: not run, an earlier lane failed ===`);
    continue;
  }
  if (lane === "perf") {
    if (laneSelection("perf", plan) === 0) {
      lanes[lane] = { status: SKIPPED, exitCode: 0, reason: "no @perf test selected" };
      console.log(`\n=== perf lane: no @perf test selected, skipped (no load gate) ===`);
      continue;
    }
    loadGateWaitMs = loadGate();
    if (loadGateWaitMs === null) {
      lanes[lane] = { status: NOT_RUN, exitCode: null, reason: TIME_BUDGET_REASON };
      console.log(`\n=== perf lane: not run, ${TIME_BUDGET_REASON} ===`);
      continue;
    }
  }
  if (lane === "device") {
    if (laneSelection("device", plan) === 0) {
      lanes[lane] = { status: SKIPPED, exitCode: 0, reason: "no device test selected" };
      console.log(`\n=== device lane: no device test selected, skipped (no device lock) ===`);
      continue;
    }
    let waited;
    try {
      waited = acquireSync("device", {
        onWait: (owner) => console.log(`\n=== device lane: waiting for the device lock (held by pid ${owner?.pid ?? "?"}) ===`),
        // Harness 2026-12-16: a silent wait read as a hung runner (no output, no CPU use) and was
        // stopped by the board; one line a minute keeps it alive. `writeSync`: the wait blocks the
        // event loop, and stdout to a pipe is asynchronous on macOS.
        onStillWaiting: (owner, waitedMs) =>
          writeSync(1, `device lane: still waiting for the device lock (held by pid ${owner?.pid ?? "?"}, ${minutes(waitedMs)} min)\n`),
        // A board run waits no longer than its stop time.
        ...(stopAt === null ? {} : { timeoutMs: Math.min(lockTimeoutMs(), Math.max(0, stopAt - Date.now())) }),
      });
    } catch (e) {
      // A lock that never frees fails the lane (saying who holds it), never hangs the run.
      if (!(e instanceof LockTimeout)) throw e;
      if (pastStop(stopAt)) {
        lanes[lane] = { status: NOT_RUN, exitCode: null, reason: TIME_BUDGET_REASON };
        console.log(`\n=== device lane: not run, ${TIME_BUDGET_REASON} (waiting for the device lock) ===`);
        continue;
      }
      lanes[lane] = { status: FAILED, exitCode: 1, wallMs: 0, setupHead: null, args: plan, reason: e.message };
      console.error(`\n=== device lane: not run, ${e.message} ===`);
      continue;
    }
    if (waited > 1000) console.log(`device lock taken after ${minutes(waited)} min`);
    // iPhone M6's run-owned simulators (`aftermath-e2e-ios-<pid>-…`, in the default set: xcodebuild
    // sees no other) and logs whose creator is gone, swept like the device sets above.
    const iosDevices = sweepStaleIosDevices();
    if (iosDevices.swept > 0) console.log(`iOS e2e simulators: swept ${iosDevices.swept} stale, kept ${iosDevices.kept} live`);
    const iosLogs = sweepStaleIosLogs();
    if (iosLogs > 0) console.log(`iOS e2e logs: swept ${iosLogs} stale`);
    try {
      lanes[lane] = { ...runLane(lane, plan), loadavgStart: loadavg(), deviceLockWaitMs: waited };
    } finally {
      release("device");
    }
    continue;
  }
  lanes[lane] = { ...runLane(lane, plan), loadavgStart: loadavg() };
}
const finishedIso = new Date().toISOString();
const loadavgEnd = loadavg();
rmSync(RESET_MARKER, { force: true });

// The lane outcomes `--failed` reads next time: a rerun updates only the lanes it ran. A lane a
// rerun stopped before (fail-fast) keeps its earlier record, so its failures are still rerun next
// time rather than the whole lane.
const ranLanes = Object.fromEntries(
  Object.entries(lanes).filter(([lane, l]) => !(rerunFailed && l.status === NOT_RUN && previous?.lanes?.[lane] !== undefined)),
);
const laneRecord = { ...(rerunFailed ? (previous?.lanes ?? {}) : {}), ...ranLanes };
writeFileSync(LANES_FILE, JSON.stringify({ finishedAt: finishedIso, lanes: laneRecord }, null, 2) + "\n");

// The power log's sleep and wake events since the run started (e2e/helpers/power-log.mjs, read as
// a stream: the log outgrew any buffer). `sleepCheck` is "unavailable" when it could not be read on
// macOS: the run cannot show it did not sleep.
const { check: sleepCheck, events: slept } = await powerEventsSince(startedAtMs);
if (slept.length > 0) {
  console.error(
    [
      "",
      "!!! The host slept or dark-woke during this E2E run. Every result above is invalid:",
      "!!! the app froze mid-test and timeouts expired on wake. Re-run with the machine awake",
      "!!! (lid open, or on AC power).",
      ...slept.map((line) => `!!!   ${line}`),
      "",
    ].join("\n"),
  );
}

const ran = Object.values(lanes).filter((l) => l.status !== NOT_RUN && l.status !== SKIPPED);
// Every lane that ran must agree on the HEAD its stale guard accepted, or none stands for the run.
const heads = [...new Set(ran.map((l) => l.setupHead).filter((h) => h !== null))];
const setupHead = heads.length === 1 && ran.every((l) => l.setupHead === heads[0]) ? heads[0] : null;
// A rerun with nothing left to rerun ran no lane and failed nothing.
const exitCode = Object.values(lanes).every((l) => l.status === PASSED || l.status === SKIPPED) ? 0 : (ran.find((l) => l.exitCode !== 0)?.exitCode ?? 1);

// Always index what the run left behind, even after a failure: the index says whether it is valid.
const indexRun = {
  startedAt: startedIso,
  finishedAt: finishedIso,
  target,
  // A rerun of failures is a partial run, whatever filters the caller gave.
  args: rerunFailed ? [...args, "--last-failed"] : args,
  slept,
  sleepCheck,
  setupHead,
  exitCode,
  loadavgStart,
  loadavgEnd,
  lanes: { ...lanes, loadGateWaitMs },
};
const index = spawnSync(process.execPath, [join(e2e, "report-index.mjs"), JSON.stringify(indexRun)], {
  cwd: root,
  stdio: "inherit",
});

// ---- summary ---------------------------------------------------------------------------------

/** This invocation's failed tests, from the records every test writes (`<phase>-records.jsonl`). */
function failedTests() {
  if (!existsSync(TEST_RESULTS)) return [];
  const out = [];
  for (const f of readdirSync(TEST_RESULTS).filter((n) => n.endsWith("-records.jsonl"))) {
    const phase = f.slice(0, -"-records.jsonl".length);
    for (const line of readFileSync(join(TEST_RESULTS, f), "utf8").split("\n").filter(Boolean)) {
      try {
        const r = JSON.parse(line);
        if (r.status !== PASSED && r.status !== "skipped") out.push(`${phase}/${r.test} (${r.status})`);
      } catch {
        // a torn line is not a test result
      }
    }
  }
  return out;
}

/**
 * Remote final wave (Task 13 minor): checks a test left to the owner (`owner-check` annotations,
 * carried in each record's `ownerChecks`), so a run that passed says what it could not judge.
 */
function ownerChecks() {
  if (!existsSync(TEST_RESULTS)) return [];
  const out = [];
  for (const f of readdirSync(TEST_RESULTS).filter((n) => n.endsWith("-records.jsonl"))) {
    const phase = f.slice(0, -"-records.jsonl".length);
    for (const line of readFileSync(join(TEST_RESULTS, f), "utf8").split("\n").filter(Boolean)) {
      try {
        const r = JSON.parse(line);
        for (const d of Array.isArray(r.ownerChecks) ? r.ownerChecks : []) if (typeof d === "string") out.push(`${phase}/${r.test}: ${d}`);
      } catch {
        // a torn line is not a test result
      }
    }
  }
  return out;
}

console.log("\n=== lanes ===");
for (const lane of LANES) {
  const l = lanes[lane];
  if (l === undefined) console.log(`${lane}: skipped (passed last time)`);
  else if (l.status === NOT_RUN || l.status === SKIPPED) console.log(`${lane}: ${l.status === SKIPPED ? "skipped" : "not run"} (${l.reason})`);
  else console.log(`${lane}: ${l.status}, ${minutes(l.wallMs)} min wall clock${l.reason === undefined ? "" : ` (${l.reason})`}`);
}
if (loadGateWaitMs !== null) console.log(`load gate before the perf lane: ${minutes(loadGateWaitMs)} min`);
const owed = ownerChecks();
if (owed.length > 0) {
  console.log("\n=== owner checks (not judged by this run) ===");
  for (const line of owed) console.log(`OWNER-CHECK ${line}`);
}
const failures = failedTests();
if (failures.length > 0 || exitCode !== 0) {
  for (const f of failures) console.error(`FAILED ${f}`);
  console.error(`Rerun only the failures: vp run e2e:failed`);
}

if (exitCode !== 0) process.exit(exitCode);
if (sleepCheck === "unavailable") console.error("!!! The power log could not be read: this run cannot show the host stayed awake (invalid).");
process.exit(slept.length > 0 || sleepCheck === "unavailable" || index.status !== 0 ? 1 : 0);
