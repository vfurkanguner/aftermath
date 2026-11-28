// `vp run e2e -- --grep x` forwards its args with the literal `--`, and Playwright reads
// everything after a `--` as file filters. Drop that one separator, then run Playwright.
//
// On macOS the run holds a no-idle-sleep assertion (`caffeinate`), and afterwards it reads the
// power log: a host that slept or dark-woke during the run freezes the app mid-test (a turn
// that "stays running", a click that never gets a frame) and wall-clock timeouts expire on
// wake. Such a run is not evidence of anything, so it says so loudly.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { loadavg } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SEPARATOR = "--";
const CAFFEINATE = "/usr/bin/caffeinate";
/** -i: no idle sleep, -m: no disk idle sleep, -s: no system sleep on AC. Lid-close on battery still sleeps. */
const CAFFEINATE_FLAGS = "-ims";
const PMSET = "/usr/bin/pmset";
const PMSET_MAX_BUFFER = 256 * 1024 * 1024;
/** `2026-11-27 11:10:17 +0300 Sleep  ...` / `DarkWake` / `Wake` lines of `pmset -g log`. */
const POWER_EVENT = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2}) (Sleep|DarkWake|Wake)\s{2,}/;

const TARGETS = ["payload", "packaged", "dev"];
const DEFAULT_TARGET = "payload";
const target = process.env.AFTERMATH_E2E_TARGET ?? DEFAULT_TARGET;
if (!TARGETS.includes(target)) {
  console.error(`AFTERMATH_E2E_TARGET must be one of ${TARGETS.join(", ")}, got "${target}"`);
  process.exit(1);
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
if (args[0] === SEPARATOR) args.shift();

const playwright = join(root, "node_modules", ".bin", "playwright");
const playwrightArgs = ["test", "-c", join(root, "e2e", "playwright.config.ts"), ...args];
const onMac = process.platform === "darwin";
const [command, commandArgs] =
  onMac && existsSync(CAFFEINATE)
    ? [CAFFEINATE, [CAFFEINATE_FLAGS, playwright, ...playwrightArgs]]
    : [playwright, playwrightArgs];

/**
 * global-setup writes the HEAD its stale guard accepted here. The file is this run's own (named by
 * this process's pid, passed down in the env): a previous run's must never count, and a second run
 * started meanwhile must never overwrite or delete it.
 */
const SETUP_HEAD_FILE_ENV = "AFTERMATH_E2E_SETUP_HEAD_FILE";
const SETUP_HEAD_FILE = join(root, "e2e", ".packaged", `setup-head-${process.pid}`);
rmSync(SETUP_HEAD_FILE, { force: true });

/** Seconds-resolution log: start one second early so an event in the first second counts. */
const startedAt = Date.now() - 1000;
const startedIso = new Date().toISOString();
const loadavgStart = loadavg();
const result = spawnSync(command, commandArgs, {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, AFTERMATH_E2E_TARGET: target, [SETUP_HEAD_FILE_ENV]: SETUP_HEAD_FILE },
});
const finishedIso = new Date().toISOString();
const loadavgEnd = loadavg();

/** Set when the power log could not be read on macOS: the run cannot show it did not sleep. */
let sleepCheck = onMac ? "ok" : "not-mac";
/** Sleep and wake events the power log recorded since `since`; empty off macOS. */
function powerEventsSince(since) {
  if (!onMac) return [];
  if (!existsSync(PMSET)) {
    sleepCheck = "unavailable";
    return [];
  }
  const log = spawnSync(PMSET, ["-g", "log"], { encoding: "utf8", maxBuffer: PMSET_MAX_BUFFER });
  if (log.status !== 0 || typeof log.stdout !== "string") {
    sleepCheck = "unavailable";
    return [];
  }
  const events = [];
  for (const line of log.stdout.split("\n")) {
    const m = POWER_EVENT.exec(line);
    if (m === null) continue;
    const at = Date.parse(`${m[1]}T${m[2]}${m[3]}:${m[4]}`);
    if (at >= since) events.push(line.replace(/\s+/g, " ").trim());
  }
  return events;
}

const slept = powerEventsSince(startedAt);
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

/** Reads this run's setup-head file once and removes it: it belongs to no later run. */
function readSetupHead() {
  if (!existsSync(SETUP_HEAD_FILE)) return null;
  const head = readFileSync(SETUP_HEAD_FILE, "utf8").trim();
  rmSync(SETUP_HEAD_FILE, { force: true });
  return head;
}

// Always index what the run left behind, even after a failure: the index says whether it is valid.
const indexRun = {
  startedAt: startedIso,
  finishedAt: finishedIso,
  target,
  args,
  slept,
  sleepCheck,
  setupHead: readSetupHead(),
  exitCode: result.status ?? 1,
  loadavgStart,
  loadavgEnd,
};
const index = spawnSync(process.execPath, [join(root, "e2e", "report-index.mjs"), JSON.stringify(indexRun)], {
  cwd: root,
  stdio: "inherit",
});
const status = result.status ?? 1;
if (status !== 0) process.exit(status);
if (sleepCheck === "unavailable") console.error("!!! The power log could not be read: this run cannot show the host stayed awake (invalid).");
process.exit(slept.length > 0 || sleepCheck === "unavailable" || index.status !== 0 ? 1 : 0);
