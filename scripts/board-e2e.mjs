// node scripts/board-e2e.mjs --output <dir> [--base <ref>] [--max <n>] [--no-build] [--dry-run]
//   [--no-main-check] [--no-retry] [--nightly [--quarantine-state <file>]] [--core <why>]
//
// Quarantine (owner 2026-12-09, scripts/board-e2e/quarantine.mjs): the known-flaky tests listed in
// e2e/quarantine.json, plus the board's automatic list (`E2E_QUARANTINE_AUTO`, 2026-12-13), run in
// every run but are reported apart: they never fail a card or the night. `--nightly` runs the whole
// suite; one that passed 5 nightly runs in a row leaves the list (the
// file is rewritten; the counts live in `--quarantine-state`, by default in the repo's git dir).
//
// Flaky-test policy (owner 2026-12-09, scripts/board-e2e/retry.mjs): when a run fails, its failed
// tests are first re-run once on this branch (same worktree, slot and settings, a fresh Playwright
// process). One that passes then is flaky: listed apart, it does not fail the run. Only those that
// fail twice go on to the main check below (`--no-retry`: off).
//
// When a whole-suite run fails, its failed tests are run again at the base's head (a clean
// detached worktree; scripts/board-e2e/main-check.mjs). Those that fail there too are "pre-existing
// on main": the report lists them apart and they do not fail the card (`--no-main-check`: off).
//
// Aftermath's own suite for Aftermath's board: the "E2E command" of the aftermath project, run by
// the Test (e2e) column in a card's worktree. It
// 1. picks the e2e tests the card's change can affect: the worktree (committed or not, untracked
//    files too) against its merge-base with `--base` (default `main`), mapped to single tests (or
//    whole specs) by scripts/board-e2e/select.mjs, capped at `--max` specs. Nothing maps: a smoke
//    set. The whole suite only for a reason the selection states (the change touches the e2e
//    harness or the app's boot path), shown first in the report. Every board test run takes this
//    path, the "suite only" one (no test-writing turn) included: it is the same command;
// 2. installs the dependencies when the worktree has none, builds (`npx vp run -r build`), and runs
//    `AFTERMATH_E2E_TARGET=dev node e2e/run.mjs --all <specs…> [--grep <the selected tests>]`
//    with every lane also writing
//    Playwright's JSON report (`AFTERMATH_E2E_JSON_DIR`, e2e/playwright.config.ts). `@perf` tests
//    are left out (they need a quiet machine);
// 3. writes `<output>/report.json` (the board's `report-1` shape, scripts/board-e2e/report.mjs),
//    `<output>/report.html`, and the failure screenshots under `<output>/results/`;
// 4. puts e2e/artifacts back as they were before the run (the run rewrites them): the committed
//    ones, or, when the card had changed them, a copy taken first (scripts/board-e2e/artifacts.mjs:
//    the record lives in the worktree's git dir, the restore is staged then swapped in, and the
//    record goes only once the tree is checked). Also when the board stops the run (SIGTERM: the
//    record stays, the suite's children may still write), and at the start of every next run
//    while a record is left (a SIGKILL, a failed restore).
//
// A card that touches a package.json, the lockfile, a Vite config or the externals checks also gets
// the packaging externals check after the build (scripts/board-e2e/packaging.mjs): one more result
// of the report, so a bundle that `npm run package` would refuse fails the card here (exit 1).
//
// A card that touches what its own sandbox cannot check gets that check here, outside it
// (scripts/board-e2e/outside-checks.mjs): the iPhone app's simulator build and AftermathKit's
// `swift test` (`apps/ios/**`), the cloud host's Docker smoke (`infra/cloud-host/**`, the CLI, the
// headless server). One result each; not run (listed with the reason) when Docker or Xcode is
// missing here. Their time limits are reserved with the board up front, so the tests keep theirs.
//
// Before the specs, phase 13's fixture web project gets its dependencies and WebKit once
// (scripts/board-e2e/web-fixture.mjs): copied from the main checkout, else installed, else ERROR.
//
// A run takes 15–25 min (build included): set the board's "Test run timeout (min)" to 40.
//
// The board's slot (owner 2026-12-08, scripts/board-e2e/slot.mjs): right after the selection, the
// run writes its plan (whole suite or not, its size, the main check's reserve) and waits for the
// board's go. At most one whole-suite run goes at a time; the go names this run's workers and its
// deadline, which starts at the go (a slot wait never counts against the run's time).
//
// Exit: 0 every selected test passed; 1 tests failed (the report says which); 2 the suite could
// not run (no report; the `ERROR board-e2e:` line says why). Specs the dev build cannot run
// (packaged app, devices, perf, live Claude) are never run; the report lists each with its reason.
//
// Electron cannot start inside the macOS sandbox (Mach `bootstrap_check_in` is denied): the
// project's "Run the test suite outside the sandbox" setting must be on for the board to run this.
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  allScreenshotsOf,
  KEEP_ALL_SCREENSHOTS,
  KEEP_SCREENSHOTS_ENV,
  listedScreenshotName,
  noLaneReportCopy,
  RESULTS_DIR,
  toHtml,
  stashScreenshots,
  toReportDocument,
  withoutLaneReports,
} from "./board-e2e/report.mjs";
import {
  abandonMainCheck,
  failuresOnMain,
  MAIN_CHECK_MIN_MS,
  mainCheckApplies,
  mainCheckStep,
  rerunPlan,
  sweepMainChecks,
} from "./board-e2e/main-check.mjs";
import { artifactGuard } from "./board-e2e/artifacts.mjs";
import { judgeFailures } from "./board-e2e/judge.mjs";
import { signalPids, treeOf } from "./board-e2e/tree.mjs";
import { RETRY_RESERVE_MS, retriedOutcomes, suiteCommand } from "./board-e2e/retry.mjs";
import { ensureElectron } from "./board-e2e/electron.mjs";
import {
  budgetNote,
  cardTestBudgetOf,
  grepOf,
  isRelevantPath,
  isSerialSpec,
  isUiComponentPath,
  MAX_SPECS,
  overShare,
  selectionNotes,
  selectSpecs,
  SMOKE_SPECS,
  suiteShare,
  testBlocksOf,
  testCount,
  unrunnableReason,
  wholeSuiteSlotReasons,
  wrongOsResult,
} from "./board-e2e/select.mjs";
import {
  formatQuarantine,
  markQuarantined,
  mergeQuarantine,
  nightlyRelease,
  parseAutoQuarantine,
  parseQuarantine,
  QUARANTINE_AUTO_ENV,
  QUARANTINE_FILE,
  quarantinedInSelection,
  quarantineRunNote,
} from "./board-e2e/quarantine.mjs";
import {
  applyInstructions,
  readInstructions,
  repeatArgs,
  repeatsCutNote,
  repeatsWithinTime,
  repeatTestsArgs,
  repeatTestsGrep,
  splitRepeatTests,
} from "./board-e2e/instructions.mjs";
import { readRerun, rerunNote, rerunSelection, specNameOf } from "./board-e2e/rerun.mjs";
import { awaitSlot, slotNote } from "./board-e2e/slot.mjs";
import {
  budgetSkippedLanes,
  budgetStopped,
  incompleteNote,
  markIncomplete,
  STOP_AT_ENV,
  stopAtOf,
  timeUsedNote,
} from "./board-e2e/budget.mjs";
import { needsWebFixture, prepareWebFixture } from "./board-e2e/web-fixture.mjs";
import { prepareCaptureBrowser } from "./board-e2e/capture-browser.mjs";
import { LONE_RUN_WORKERS, PARALLEL_RUNS_ENV, WORKERS_ENV, workersEnvOf } from "./board-e2e/workers.mjs";
import { packagingResult, packagingTriggers, runPackagingCheck } from "./board-e2e/packaging.mjs";
import {
  SMOKE_RUNS_ENV,
  newRunId,
  notRunNote,
  OUTSIDE_CHECKS_ENV,
  outsideCheckResult,
  outsideChecksFor,
  runsSandboxed,
  outsideChecksReserveMs,
  runOutsideCheck,
  NEEDS,
  SEATBELT_REFUSED,
  toolAvailable,
} from "./board-e2e/outside-checks.mjs";
import { ensureSwiftPackages } from "./board-e2e/swiftpm-cache.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const E2E_DIR = join(root, "e2e");
const EXIT_PASSED = 0;
const EXIT_FAILED = 1;
const EXIT_ERROR = 2;
const SIGNAL_EXIT = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

/** Set once the run is under way: what a failure or a stop must undo before exiting. */
let cleanUp = () => {};

/** Ends the run with no report: the board shows this line (it looks for `ERROR`). */
function fail(message) {
  console.error(`ERROR board-e2e: ${message}`);
  cleanUp();
  process.exit(EXIT_ERROR);
}

function parseArgs(argv) {
  const opts = {
    output: null,
    base: "main",
    max: MAX_SPECS,
    build: true,
    dryRun: false,
    mainCheck: true,
    retry: true,
    nightly: false,
    quarantineState: null,
    probe: false,
    core: null,
  };
  // The board's nightly on main tells its suite `E2E_NIGHTLY=1` (it appends only `--output`).
  if (process.env.E2E_NIGHTLY === "1") opts.nightly = true;
  // 2026-12-13: the main batch's bisection runs a merge commit's affected tests against its first
  // parent (`E2E_BASE=<sha>`), plus the batch's failing specs (`E2E_TEST_INSTRUCTIONS`).
  // Such a probe runs every asked spec (no --max cap) and the quarantined tests too, as the batch
  // did: a failure the batch saw must be able to show up in it.
  if (typeof process.env.E2E_BASE === "string" && /^[0-9a-f]{40}$/.test(process.env.E2E_BASE)) {
    opts.base = process.env.E2E_BASE;
    opts.probe = true;
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--output") opts.output = argv[++i] ?? null;
    else if (a === "--nightly") opts.nightly = true;
    else if (a === "--quarantine-state") opts.quarantineState = argv[++i] ?? null;
    else if (a === "--base") opts.base = argv[++i] ?? opts.base;
    else if (a === "--max") opts.max = Number.parseInt(argv[++i] ?? "", 10);
    else if (a === "--no-build") opts.build = false;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--no-main-check") opts.mainCheck = false;
    else if (a === "--no-retry") opts.retry = false;
    // Harness 2026-12-23: main has no recent whole-suite result (the board says why): the core set runs too.
    else if (a === "--core") opts.core = argv[++i] ?? "main is not verified";
    else fail(`unknown argument ${a}`);
  }
  if (!Number.isInteger(opts.max) || opts.max < 1) fail("--max must be a positive integer");
  if (opts.output === null && !opts.dryRun) fail("--output <dir> is required");
  return opts;
}

const git = (args) => {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
};

// ---------------------------------------------------------------- e2e/artifacts

/** The e2e/artifacts guard (scripts/board-e2e/artifacts.mjs): state in the worktree's git dir. */
const artifacts = artifactGuard({ root });

/** A run that never finished (or was stopped) left its marker: repair the tree before anything. */
function recoverUnfinishedRun() {
  if (!artifacts.pending()) return;
  console.log(
    "board-e2e: an earlier run did not finish its restore; restoring e2e/artifacts as they were before it",
  );
  const r = artifacts.restore();
  if (!r.ok)
    fail(
      `could not restore e2e/artifacts from an earlier run (${r.error}); its record in ${artifacts.stateDir} is kept`,
    );
}

/** Before the run: what to put back (the commit, or a copy when the card changed the tree). */
function guardArtifacts() {
  if (artifacts.guard())
    console.log(
      "board-e2e: e2e/artifacts has uncommitted changes; they are kept and put back after the run",
    );
}

/**
 * After the run: the tree as it was. `stopped`: the suite's children may still write after this,
 * so the record stays and the next run restores again first.
 */
function releaseArtifacts({ stopped = false } = {}) {
  const r = artifacts.restore({ keepMarker: stopped });
  if (!r.ok)
    console.error(
      `ERROR board-e2e: could not restore e2e/artifacts (${r.error}); its record in ${artifacts.stateDir} is kept so the next run repairs it`,
    );
}

// ---------------------------------------------------------------- selection

/**
 * The worktree's changes against its merge-base with `base` (or `origin/<base>`). Only paths the
 * selection can use are read (or diffed); the rest are passed by name and ignored there.
 */
function changedFiles(base) {
  const mergeBase = (
    git(["merge-base", "HEAD", base]) ?? git(["merge-base", "HEAD", `origin/${base}`])
  )?.trim();
  if (mergeBase === undefined || mergeBase === "") return { mergeBase: null, changed: [] };
  const tracked = (git(["diff", "--name-only", mergeBase]) ?? "").split("\n");
  const untracked = (git(["ls-files", "--others", "--exclude-standard"]) ?? "").split("\n");
  const paths = [
    ...new Set([...tracked, ...untracked].map((p) => p.trim()).filter((p) => p !== "")),
  ];
  const changed = paths.map((path) => {
    if (!isRelevantPath(path)) return { path, source: null, patch: null };
    const abs = join(root, path);
    // Not a regular file (deleted, a submodule's dir): known by its diff only.
    const source =
      statSync(abs, { throwIfNoEntry: false })?.isFile() === true
        ? readFileSync(abs, "utf8")
        : null;
    // Untracked: no diff (a new spec runs whole; a new source file has no changed copy to read).
    const patch = git(["diff", "-U0", mergeBase, "--", path]) || null;
    return { path, source, patch };
  });
  return { mergeBase, changed };
}

/** The files main's commits changed between two of its commits (`from`..`to`), as `changedFiles` lists them. */
function changedBetween(from, to) {
  const paths = (git(["diff", "--name-only", from, to]) ?? "").split("\n").map((p) => p.trim()).filter((p) => p !== "");
  return [...new Set(paths)].map((path) => {
    if (!isRelevantPath(path)) return { path, source: null, patch: null };
    const abs = join(root, path);
    const source = statSync(abs, { throwIfNoEntry: false })?.isFile() === true ? readFileSync(abs, "utf8") : null;
    const patch = git(["diff", "-U0", from, to, "--", path]) || null;
    return { path, source, patch };
  });
}

const specFiles = () =>
  readdirSync(E2E_DIR)
    .filter((f) => f.endsWith(".spec.ts"))
    .sort()
    .map((name) => ({ name, source: readFileSync(join(E2E_DIR, name), "utf8") }));

/** The iPhone app's specs (`e2e/ios/*.spec.ts`), named `ios/<file>` (select.mjs `IOS_APP_SPEC`). */
const iosSpecFiles = () =>
  existsSync(join(E2E_DIR, "ios"))
    ? readdirSync(join(E2E_DIR, "ios"))
        .filter((f) => f.endsWith(".spec.ts"))
        .sort()
        .map((f) => ({ name: `ios/${f}`, source: readFileSync(join(E2E_DIR, "ios", f), "utf8") }))
    : [];

/** The shared e2e helpers (`e2e/helpers/*`): a name one of them uses is too common to select by. */
const helperFiles = () =>
  readdirSync(join(E2E_DIR, "helpers"))
    .filter((f) => /\.(ts|mts|mjs|js|cjs)$/.test(f) && !f.endsWith(".d.mts"))
    .sort()
    .map((name) => ({ name, source: readFileSync(join(E2E_DIR, "helpers", name), "utf8") }));

/** The web app's sources (`apps/web/src/**`): where a changed shared UI component is rendered. */
function webSources() {
  const out = [];
  const walk = (rel) => {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
      const path = `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (e.name !== "node_modules" && e.name !== "dist") walk(path);
      } else if (/\.(tsx?|mts)$/.test(e.name) && !/\.(test|spec)\.[cm]?[jt]sx?$/.test(e.name)) {
        out.push({ path, source: readFileSync(join(root, path), "utf8") });
      }
    }
  };
  if (existsSync(join(root, "apps/web/src"))) walk("apps/web/src");
  return out;
}

/** e2e/quarantine.json (none: nothing quarantined); a malformed list stops the run. */
function readQuarantineFile() {
  const file = join(root, QUARANTINE_FILE);
  if (!existsSync(file)) return { doc: { tests: [] }, tests: [], releaseAfter: undefined };
  try {
    return parseQuarantine(readFileSync(file, "utf8"));
  } catch (e) {
    fail(`could not read ${QUARANTINE_FILE}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Where the nightly keeps each quarantined test's clean-run count: the repo's git dir (every worktree's). */
function quarantineStateFile(opt) {
  if (opt !== null) return resolve(process.cwd(), opt);
  const common = git(["rev-parse", "--git-common-dir"])?.trim();
  return join(common ? resolve(root, common) : join(root, ".git"), "board-e2e-quarantine-runs.json");
}

// ---------------------------------------------------------------- run

/**
 * Runs a command with the output streamed (the board keeps its tail); its exit status, null when
 * it could not start or died by a signal. Asynchronous, so a SIGTERM to this process is handled
 * while it runs. `onTimeUp`: called when `limitMs` ran out and the step's tree was signalled.
 */
function run(command, args, env = {}, { limitMs = null, onTimeUp = () => {} } = {}) {
  console.log(`\n$ ${[command, ...args].join(" ")}`);
  return new Promise((done) => {
    // Every step stays in this run's process group, so the board's stop (SIGTERM, then SIGKILL, to
    // the group) reaches its whole tree even if this script is killed first. A limited step (the
    // retry) whose time is up has its tree (e2e/run.mjs, Playwright, Electron) stopped by pid.
    const limited = limitMs !== null;
    const child = spawn(command, args, {
      cwd: root,
      stdio: "inherit",
      env: { ...process.env, ...env },
    });
    const closed = new Promise((settle) => child.on("close", settle));
    current = closed;
    const timer = limited
      ? setTimeout(() => {
          console.log(`board-e2e: the step ran out of its ${Math.round(limitMs / 60_000)} min; stopping it`);
          // One snapshot: the SIGKILL goes to the same pids, re-parented or not.
          const tree = treeOf(child.pid);
          signalPids(tree, "SIGTERM");
          setTimeout(() => signalPids(tree, "SIGKILL"), STOP_WAIT_MS).unref();
          onTimeUp();
        }, Math.max(0, limitMs))
      : null;
    child.on("error", () => done(null));
    child.on("close", (code) => done(code));
    void closed.then(() => {
      if (timer !== null) clearTimeout(timer);
      if (current === closed) current = null;
    });
  });
}

/** The running child's close, while one runs: a stop waits for it before restoring the artifacts. */
let current = null;
/** How long a stop waits for the child's own teardown (well inside the board's 5 s kill grace). */
const STOP_WAIT_MS = 2_000;

function readLaneReports(dir) {
  if (!existsSync(dir)) return [];
  const lanes = [];
  for (const f of readdirSync(dir)
    .filter((n) => n.endsWith(".json"))
    .sort()) {
    try {
      lanes.push({
        lane: f.slice(0, -".json".length),
        report: JSON.parse(readFileSync(join(dir, f), "utf8")),
      });
    } catch {
      // A lane killed mid-write leaves no readable report; the others still count.
    }
  }
  return lanes;
}

/**
 * The last screenshot each test saved itself (`e2e/artifacts/<phase>/…`), keyed by spec file and
 * test title, from the records the suite's reporter writes (`e2e/test-results/<phase>-records.jsonl`).
 */
function ownScreenshots(records) {
  const shots = new Map();
  for (const r of records) {
    const last = Array.isArray(r.screenshots) ? r.screenshots.at(-1) : undefined;
    if (typeof r.test === "string" && typeof r.orderFile === "string" && typeof last === "string") {
      shots.set(`${r.orderFile}\u0000${r.test}`, join(E2E_DIR, last));
    }
  }
  return shots;
}

/** Every record the suite's reporter wrote this run (`e2e/test-results/<phase>-records.jsonl`), in file order. */
function readRecords() {
  const dir = join(E2E_DIR, "test-results");
  const records = [];
  if (!existsSync(dir)) return records;
  for (const f of readdirSync(dir)
    .filter((n) => n.endsWith("-records.jsonl"))
    .sort()) {
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
      try {
        const r = JSON.parse(line);
        if (r !== null && typeof r === "object") records.push(r);
      } catch {
        // A torn line is not a record.
      }
    }
  }
  return records;
}

/**
 * A pre-review run (`E2E_KEEP_SCREENSHOTS=all`): every screenshot the tests saved, passing ones
 * included, copied under results/ (before the artifact guard restores e2e/artifacts) and listed in
 * the report's `screenshots`; one that cannot be copied is left out. The board checks each again.
 */
function listAllScreenshots(doc, records, output) {
  const { shots, omitted } = allScreenshotsOf(records);
  const listed = [];
  for (const shot of shots) {
    const to = listedScreenshotName(listed.length, shot.from);
    try {
      copyFileSync(join(E2E_DIR, shot.from), join(output, RESULTS_DIR, to));
      listed.push({ name: shot.name, path: to });
    } catch {
      // Gone or unreadable: not listed.
    }
  }
  doc.screenshots = listed;
  if (omitted > 0) doc.screenshotsOmitted = omitted;
}

/** e2e/run.mjs's lane record (`e2e/test-results/lanes.json`) when this run wrote it, else null. */
function readRunLanes(since) {
  const path = join(E2E_DIR, "test-results", "lanes.json");
  try {
    if (statSync(path).mtimeMs < since) return null;
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** Translates the lanes' reports, copies the screenshots and writes report.json and report.html. */
function writeReport(
  lanes,
  output,
  selection,
  notes,
  runExit,
  checks,
  { budgetCut = false, records: earlier = [], stashed = new Map(), outsideChecksMs = 0 } = {},
) {
  // No lane report: a harness error, unless a check beside the suite failed (follow-ups B): then
  // the report keeps that failure (the packaging externals check), with the missing report as one.
  // A run the time budget cut before any lane started reports what it has (marked incomplete).
  // A flaky card runs the suite twice (its selection, then its test repeated): both runs' records.
  const records = [...earlier, ...readRecords()];
  // AFT-624: a lane that died before Playwright's end left no report, but its tests' own records
  // still say which failed; and run.mjs's lanes.json says how each lane ended.
  const runLanes = lanes.length === 0 ? readRunLanes(suiteStartedAt) : null;
  const laneless =
    budgetCut && lanes.length === 0 ? checks : withoutLaneReports(lanes, checks, runExit, { records, runLanes });
  if (laneless === null) fail(noLaneReportCopy(runExit, runLanes));
  const own = ownScreenshots(records);
  const translated = toReportDocument(lanes, {
    skipped: selection.skipped,
    quarantined: selection.quarantined ?? [],
    notes,
    checks: laneless,
    screenshotOf: (file, title) => own.get(`${file.split("/").pop()}\u0000${title}`) ?? null,
  });
  // Screenshots the board can keep: copied under results/; one that cannot be copied is left out.
  for (const c of translated.copies) {
    try {
      // A flaky card's first run's screenshots: from their stash (the repeat run wiped the originals).
      copyFileSync(stashed.get(c.from) ?? c.from, join(output, RESULTS_DIR, c.to));
    } catch {
      for (const r of translated.doc.run.results) {
        for (const a of r.attempts) if (a.artifacts?.[0]?.path === c.to) delete a.artifacts;
      }
    }
  }
  if (process.env[KEEP_SCREENSHOTS_ENV] === KEEP_ALL_SCREENSHOTS) listAllScreenshots(translated.doc, records, output);
  // Review: the outside checks' time is part of the run's but not the suite's; the board's
  // whole-suite history takes it out (test-slots `suiteRunSampleOf`).
  if (outsideChecksMs > 0) translated.doc.run.outsideChecksMs = outsideChecksMs;
  writeFileSync(join(output, "report.json"), `${JSON.stringify(translated.doc, null, 2)}\n`);
  writeFileSync(join(output, "report.html"), toHtml(translated.doc, { selected: selection.run }));
  return translated.doc;
}

// Shared with the other board test runs (scripts/board-e2e/workers.mjs).
const shared = workersEnvOf(process.env);
const sharedWorkers = shared.workers;
let workersEnv = shared.env;
const parallelRuns = process.env[PARALLEL_RUNS_ENV];

const opts = parseArgs(process.argv.slice(2));
// The nightly runs everything: what changed does not matter.
const cardChange = opts.nightly ? { mergeBase: null, changed: [] } : changedFiles(opts.base);
const { mergeBase } = cardChange;
// Harness 2026-12-13 (scripts/board-e2e/rerun.mjs): a catch-up after main moved re-runs only the
// failed tests, plus what main's new commits (since the merge base they failed on) select.
const rerun = opts.nightly ? null : readRerun(process.env);
const changed =
  rerun === null
    ? cardChange.changed
    : rerun.sinceSha === null || mergeBase === null || rerun.sinceSha === mergeBase
      ? []
      : changedBetween(rerun.sinceSha, mergeBase);
const specs = specFiles();
const iosSpecs = iosSpecFiles();
/** Every spec a run can name: the suite's and the iPhone app's (`ios/<file>`). */
const allSpecs = [...specs, ...iosSpecs];
const specSources = new Map(allSpecs.map((s) => [s.name, s.source]));
// A card worktree has no e2e/.browsers (git-ignored): copied from the main checkout, else the
// phase 14 sign-in specs are skipped.
const captureBrowserInstalled = prepareCaptureBrowser({ root });
/** Every test the dev build can run here: the plan's suite size, and the repeat's budget. */
const suiteTests = specs
  .filter((s) => unrunnableReason(s.name, s.source, { captureBrowserInstalled }) === null)
  .reduce((n, s) => n + testBlocksOf(s.source).blocks.length, 0);
// The approving review's extra specs and repeat count (scripts/board-e2e/instructions.mjs), the
// repeat kept within the owner's time budget.
const selected = selectSpecs({
  changed,
  specs,
  iosSpecs,
  helpers: helperFiles(),
  // Only read when a shared UI component changed: its screens are found through the web app.
  sources: changed.some((c) => isUiComponentPath(c.path)) ? webSources() : [],
  captureBrowserInstalled,
  max: opts.max,
  // Two tiers (2026-12-15): a card's run stays within its budget (about 15 min); main's batch runs
  // the rest. A main batch's bisection probe is main's tier, not a card's: never capped.
  budget: opts.probe ? Number.POSITIVE_INFINITY : cardTestBudgetOf(process.env),
  nightly: opts.nightly,
  core: opts.core,
});
const instructions = readInstructions(process.env);
const asked = applyInstructions(
  rerun === null
    ? selected
    : rerunSelection(selected, rerun.tests, {
        known: new Set(allSpecs.map((s) => s.name)),
        // A report names a test's spec by its file name (`iphone-sim.spec.ts`): mapped back to the
        // selection's name (`ios/iphone-sim.spec.ts`), which the grep and main's selection use.
        specOf: specNameOf(allSpecs.map((s) => s.name)),
        countOf: (name, tests) => (tests === null ? testBlocksOf(specSources.get(name) ?? "").blocks.length : tests.length),
      }),
  instructions,
  { specs: allSpecs, captureBrowserInstalled, suiteTests, uncapped: opts.probe },
);
const { notes: askedNotes, repeatEach } = asked;
// Known-flaky tests (e2e/quarantine.json, plus the board's automatic list): every run runs them
// and reports them apart (never blocking a card); the nightly's clean runs release the file's.
const quarantine = readQuarantineFile();
const autoQuarantine = parseAutoQuarantine(process.env[QUARANTINE_AUTO_ENV]);
const quarantined = mergeQuarantine(quarantine.tests, autoQuarantine.tests);
const titlesOf = (name) => testBlocksOf(specSources.get(name) ?? "").blocks.map((b) => b.title);
// Harness 2026-12-15: a "Flaky: <spec › test>" card's test runs alone, repeated (`repeatTests`):
// the selection runs once, less that test, and is never multiplied (instructions.mjs).
const flaky = opts.nightly || opts.probe ? null : splitRepeatTests(asked.selection, instructions, { specs, titlesOf, captureBrowserInstalled });
const repeated = flaky === null || flaky.tests.length === 0 ? null : flaky;
const repeatedKeys = new Set((repeated?.tests ?? []).map((t) => `${t.spec}\u0000${t.title}`));
const grepInvert = repeated?.grepInvert ?? null;
const selection =
  opts.nightly || opts.probe
    ? { ...asked.selection, quarantined: [] }
    : quarantinedInSelection(flaky?.selection ?? asked.selection, quarantined, { titlesOf });
const grep = grepOf(selection);
const notes = [...selectionNotes(selection), ...askedNotes, ...(flaky?.notes ?? [])];
// The card's own flaky test counts there, whatever a quarantine list says of it.
const quarantinedHere = quarantined.filter((q) => !repeatedKeys.has(`${q.spec}\u0000${q.title}`));
if (autoQuarantine.error !== null) notes.push(`The board's quarantine list was not read: ${autoQuarantine.error}.`);
const qNote = quarantineRunNote(selection.quarantined);
if (qNote !== null) notes.push(qNote);
if (rerun !== null) notes.unshift(rerunNote(rerun.tests.length, rerun.sinceSha));
if (mergeBase === null && !opts.nightly) notes.unshift(`No merge-base with ${opts.base}: the change is unknown.`);
// Flaky-test policy: a failure is retried once on this branch, unless the run repeats its tests
// on request ("run X 5×"): that run is the flakiness check itself, so a failed repeat counts.
const retryFailures = opts.retry && repeatEach === 1 && repeated === null;
if (opts.retry && !retryFailures && repeated === null)
  notes.push(`Failures are not retried on this branch: the tests run ${repeatEach} times on request, so any failed repeat counts.`);
if (sharedWorkers !== null && process.env.E2E_PLAN_FILE === undefined)
  notes.push(
    `Ran on ${sharedWorkers} worker(s) (of ${LONE_RUN_WORKERS}): ${parallelRuns} board test runs were running when it started.`,
  );
const packagingBecause = packagingTriggers(cardChange.changed.map((c) => c.path));
if (packagingBecause.length > 0)
  console.log(`  check packaging externals  (changed: ${packagingBecause.join(", ")})`);
// What the card's own sandbox could not check (scripts/board-e2e/outside-checks.mjs); not on a
// probe (it runs asked specs only).
const outsideChecks = opts.probe ? [] : outsideChecksFor(cardChange.changed.map((c) => c.path));
for (const { check, because } of outsideChecks)
  console.log(`  check ${check.title}, within ${Math.round(check.limitMs / 60_000)} min  (changed: ${because.join(", ")})`);
const outsideReserveMs = outsideChecksReserveMs(outsideChecks);

const share = suiteShare(selection);
/** The flaky card's own tests, repeated alone: tests × repeats (none: 0). */
const repeatedTests = repeated === null ? 0 : repeated.tests.length * repeated.each;
console.log(
  `board-e2e: ${opts.nightly ? "nightly run" : `${changed.length} changed file(s) since ${mergeBase?.slice(0, 10) ?? "(no merge-base)"}`}; ${testCount(selection)} test(s) in ${selection.run.length} spec(s)${share === null ? "" : ` of the suite's ${selection.suite.tests} (${Math.round(share * 100)} %)`}${repeatEach > 1 ? `, each run ${repeatEach} times` : ""}`,
);
if (selection.budget) console.log(`  over the card's budget: ${budgetNote(selection)}`);
if (overShare(selection)) console.log("  over 60 % of the suite: runs as selected, in a test slot (a card never takes the whole-suite slot)");
for (const q of selection.quarantined) console.log(`  quarantined (runs, never blocks)  ${q.spec} › ${q.title}  (${q.reason})`);
for (const n of askedNotes) console.log(`  asked ${n}`);
for (const s of selection.run) {
  if (s.tests === null) console.log(`  run   ${s.name} whole, ${s.count} test(s)  (${s.why.join("; ")})`);
  else {
    console.log(`  run   ${s.name}, ${s.count} test(s)`);
    for (const t of s.tests) console.log(`          › ${t.title}  (${t.why.join("; ")})`);
  }
}
for (const t of repeated?.tests ?? []) console.log(`  repeat ${t.spec} › ${t.title}, ${repeated.each} times on its own (the card's flaky test; no retry)`);
if (selection.whole.length > 0)
  console.log(`  whole suite: ${selection.whole.join("; ")}`);
for (const n of selection.narrowed ?? []) console.log(`  narrowed: ${n}`);
for (const s of selection.skipped) console.log(`  skip  ${s.name}  (${s.reason})`);
for (const s of selection.dropped) console.log(`  cap   ${s.name}  (${s.why.join("; ")})`);
if (selection.generic.length > 0)
  console.log(
    `  too common to select by: ${selection.generic.map((g) => `${g.token} (${g.why})`).join(", ")}`,
  );

if (opts.dryRun) {
  // Written, then flushed, before the exit: `process.exit` right after a large write to a pipe cut
  // the JSON at 64 KB (a merge's 300+ changed files).
  const json = `${JSON.stringify(
      {
        mergeBase,
        changed: changed.map((c) => c.path),
        tests: testCount(selection),
        repeatEach,
        ...(repeated === null ? {} : { repeatTests: repeated.tests, repeatTestsEach: repeated.each }),
        // What the board budgets for: the selection × its repeat, plus the flaky test's repeats.
        planned: testCount(selection) * repeatEach + repeatedTests,
        grep,
        grepInvert,
        packagingCheck: packagingBecause,
        outsideChecks: outsideChecks.map(({ check, because }) => ({ id: check.id, title: check.title, limitMs: check.limitMs, because })),
        ...selection,
        notes,
      },
      null,
      2,
    )}\n`;
  await new Promise((done) => process.stdout.write(json, done));
  process.exit(EXIT_PASSED);
}
if (selection.run.length === 0 && repeated === null) fail("no spec to run (not even the smoke set)");

// The board's slot (scripts/board-e2e/slot.mjs): a whole-suite run waits for the one whole-suite
// slot before it installs, builds or runs anything; the go says its workers and its deadline.
const wholeSuite = selection.whole.length > 0;
// The main check (main's failures): any card run's, affected or whole (2026-12-14: it feeds main's
// baseline); off for the nightly and a probe (they run at main). Two tiers (2026-12-15): a card's
// run never takes the whole-suite slot, however much it affects (it is capped to its budget).
const mainCheck = mainCheckApplies({ wholeSuite, enabled: opts.mainCheck, nightly: opts.nightly, probe: opts.probe });
// Reserved by the board up front: the retry of the failures on this branch (any run that retries),
// and the main check after it (a failed whole-suite run re-runs what failed twice at main's head).
// The tests stop starting before it (`stopAt`), so the checks after them keep their time.
const planReserveMs = (retryFailures ? RETRY_RESERVE_MS : 0) + (mainCheck ? MAIN_CHECK_MIN_MS : 0);
const go = await awaitSlot(
  process.env,
  {
    wholeSuite,
    // Why it takes the whole-suite slot (the nightly's; a card's run never does).
    reasons: wholeSuiteSlotReasons(selection),
    // Repeats count as tests: the board's budget grows with them, never past the whole suite's
    // (which is why `applyInstructions` keeps the repeat within `suiteTests`).
    // A flaky card's test counts once per repeat, its selection once (never multiplied).
    tests: testCount(selection) * repeatEach + repeatedTests,
    suiteTests,
    // Reserved by the board up front: the retry of the failures on this branch (any run that
    // retries), and the main check after it (a failed whole-suite run re-runs what failed twice
    // at main's head). Plus the checks beside the suite that the card's sandbox blocks: they run
    // before the tests, so they are not part of `stopAt`'s reserve (the tests stop as before).
    reserveMs: planReserveMs + outsideReserveMs,
  },
  { onWait: () => console.log("board-e2e: waiting for the whole-suite slot (another whole-suite run holds it)") },
);
if (go !== null) {
  if (go.workers !== null && !process.env[WORKERS_ENV]) workersEnv = { [WORKERS_ENV]: String(go.workers) };
  notes.push(slotNote(go));
  console.log(`board-e2e: ${slotNote(go)}`);
}
/** The run's deadline (epoch ms): the go's (it starts after any slot wait), else the board's env. */
const runDeadline = go?.deadlineMs ?? Number(process.env.E2E_DEADLINE_MS ?? "");
/**
 * When the tests stop starting (scripts/board-e2e/budget.mjs): the deadline less the plan's reserve
 * (the retry, and a whole-suite run's main check) and the report's margin. Null: no deadline (a
 * run by hand).
 */
const stopAt = stopAtOf({ deadline: runDeadline, reserveMs: planReserveMs });

const output = resolve(process.cwd(), opts.output);
const jsonDir = join(output, "playwright");
rmSync(jsonDir, { recursive: true, force: true });
mkdirSync(join(output, RESULTS_DIR), { recursive: true });

recoverUnfinishedRun();
// A killed run's main check left its worktree and its installed copy: removed before this run adds
// its own (a live run's is left alone: up to three runs share the Mac).
if (opts.mainCheck) {
  const swept = sweepMainChecks(root);
  if (swept.length > 0) console.log(`board-e2e: removed ${swept.length} leftover main-check worktree(s): ${swept.join(", ")}`);
}

/** AFT-559 / AFT-560: each step's time (`{ step, ms }`), persisted to `steps.json` as it runs so a hard kill still names the step. */
const steps = [];
const stepsFile = join(output, "steps.json");
let activeStep = null;
const persistSteps = () => {
  try {
    writeFileSync(stepsFile, `${JSON.stringify({ active: activeStep, steps })}\n`);
  } catch {
    // Best-effort diagnostics only.
  }
};
const beginStep = (step) => {
  activeStep = { step, startedAt: Date.now() };
  persistSteps();
};
const endStep = (step, startedAt = activeStep?.startedAt ?? Date.now()) => {
  steps.push({ step, ms: Math.max(0, Date.now() - startedAt) });
  activeStep = null;
  persistSteps();
};
const setupStartedAt = Date.now();
beginStep("install and build");
// A fresh card worktree has no node_modules.
if (!existsSync(join(root, "node_modules", ".bin", "playwright"))) {
  if ((await run("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"])) !== 0)
    fail("pnpm install failed");
}
if (opts.build && (await run("npx", ["vp", "run", "-r", "build"])) !== 0)
  fail("the build failed (npx vp run -r build)");
// After the build, before the suite: a refused bundle is the card's failure, reported with the tests.
const checks = [];
if (packagingBecause.length > 0) {
  console.log(`\n$ node scripts/check-packaging-externals.mjs${opts.build ? " --no-build" : ""}`);
  checks.push(packagingResult(runPackagingCheck({ root, built: opts.build })));
}
endStep("install and build", setupStartedAt);
const smokeRuns = [];
const outsideStartedAt = Date.now();
if (outsideChecks.length > 0) beginStep("the checks beside the suite");
/** Whether the suite runs in a sandbox: asked once, and only when a check failed. */
let suiteSandboxed = null;
/** Outside checks this machine's OS cannot run (AFT-631). */
const wrongOsChecks = [];
for (const { check } of outsideChecks) {
  const runId = newRunId();
  if (check.env !== undefined) smokeRuns.push(runId);
  const outcome = await runOutsideCheck(check, { root, runId });
  if (outcome.wrongOs === true) wrongOsChecks.push(check);
  // AFT-623: what the harness could not provide (the iPhone app's Swift packages, with no cache and
  // no network) is no failure of the card: a harness error, no round spent.
  if (outcome.harnessError !== undefined) fail(outcome.harnessError);
  if (outcome.skipped == null && outcome.exit !== 0 && suiteSandboxed === null) suiteSandboxed = runsSandboxed();
  const result = outsideCheckResult(check, { ...outcome, sandboxed: suiteSandboxed === true });
  checks.push(result);
  // A check not run is said in the report's notes too, never only in its result.
  const notRun = notRunNote(result);
  if (notRun !== null) {
    notes.push(notRun);
    console.log(`board-e2e: ${notRun}`);
  }
}
// AFT-631: work only another OS can prove (a Mac spec or Xcode check on a Linux machine) fails the
// run instead of leaving it green with that work skipped.
const wrongOs = wrongOsResult(selection, wrongOsChecks, process.platform);
if (wrongOs !== null) {
  checks.push(wrongOs);
  console.log(`board-e2e: ${wrongOs.attempts[0].error.message}`);
}
const outsideChecksMs = outsideChecks.length > 0 ? Date.now() - outsideStartedAt : 0;
if (outsideChecks.length > 0) endStep("the checks beside the suite", outsideStartedAt);
// The suite's leftovers test (e2e/board-outside-checks.spec.ts) looks at these runs' names only.
if (smokeRuns.length > 0) process.env[SMOKE_RUNS_ENV] = smokeRuns.join(",");
// Its iPhone build test runs only when this change called for the iPhone check.
process.env[OUTSIDE_CHECKS_ENV] = outsideChecks.map(({ check }) => check.id).join(",");
// AFT-623: the iOS specs build the app from the shared Swift package cache too. Filled here, before
// them, so a missing cache with no network is a harness error, not their failure.
if (selection.run.some((s) => s.name.startsWith("ios/")) && toolAvailable(NEEDS.xcode)) {
  const cache = ensureSwiftPackages({ root });
  if (cache.error !== undefined && !SEATBELT_REFUSED.test(cache.output ?? ""))
    fail(`the iOS specs' build: ${cache.error}`);
}
// Electron fetches its binary on first use: once, here, not in every parallel lane at once.
const electronMissing = ensureElectron({ root });
if (electronMissing !== null) fail(electronMissing);
// Phase 13's test-run specs need the fixture web project and its WebKit: once, here, or not at all.
if (needsWebFixture([...selection.run.map((s) => s.name), ...(repeated?.tests ?? []).map((t) => t.spec)].map((n) => specSources.get(n) ?? ""))) {
  const missing = prepareWebFixture({ root });
  if (missing !== null) fail(`the e2e-web fixture is not ready: ${missing}`);
}

/**
 * Guards e2e/artifacts for one run of the suite (the first, or the retry) writing its lanes'
 * reports to `dir`: what a stop or the run's end undoes.
 */
function guardFor(dir) {
  guardArtifacts();
  cleanUp = ({ stopped = false } = {}) => {
    cleanUp = () => {};
    releaseArtifacts({ stopped });
    rmSync(dir, { recursive: true, force: true });
  };
}

/**
 * Runs the suite on `specs` (narrowed by `testGrep`), its lanes' reports in `dir`: the first
 * attempt and the retry share `suiteCommand`, so the retry never runs with other settings.
 */
const runSuite = (specs, testGrep, dir, limits, extraEnv = {}, { extraArgs = repeatArgs(repeatEach), invert = grepInvert } = {}) => {
  const { args, env } = suiteCommand({
    runMjs: join(E2E_DIR, "run.mjs"),
    specs,
    grep: testGrep,
    jsonDir: dir,
    workersEnv,
    extraArgs,
    grepInvert: invert,
  });
  return run(process.execPath, args, { ...env, ...extraEnv }, limits);
};

guardFor(jsonDir);
let stopping = false;
// The board stops a run with SIGTERM to its process group (then SIGKILL after a grace period).
for (const [signal, code] of Object.entries(SIGNAL_EXIT)) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    // AFT-560: print the running step and step times on SIGTERM so a hard timeout still names the step.
    const stepSummary = [
      activeStep === null ? null : `during "${activeStep.step}" after ${Math.max(1, Math.round((Date.now() - activeStep.startedAt) / 60_000))} min`,
      timeUsedNote(steps),
    ]
      .filter((s) => s !== null)
      .join("; ");
    console.error(
      `board-e2e: ${signal}${stepSummary === "" ? "" : ` (${stepSummary})`}; waiting briefly for the suite to stop, then restoring e2e/artifacts`,
    );
    // The same signal reached run.mjs, Playwright and Electron (one process group): their teardown
    // may still write into e2e/artifacts, so restore once the child closed (or the wait ran out),
    // and keep the record: the next run restores again before it starts. A SIGKILL mid-restore
    // loses nothing either (the restore is staged, then swapped in; the record stays until checked).
    // The suite's child, or the main check's running step (its install, build or re-run).
    const child = current ?? mainCheckStep();
    const wait =
      child === null
        ? Promise.resolve()
        : Promise.race([child, new Promise((r) => setTimeout(r, STOP_WAIT_MS))]);
    void wait.then(() => {
      cleanUp({ stopped: true });
      // A main check under way: its worktree and its installed, built copy go too.
      abandonMainCheck();
      process.exit(code);
    });
  });
}

/** When e2e/run.mjs starts: an older lanes.json is not this run's. */
const suiteStartedAt = Date.now();
// Only the first run stops at the stop time: the retry runs inside the reserve after it.
const stopEnv = stopAt === null ? {} : { [STOP_AT_ENV]: String(stopAt) };
let runExit = 0;
let lanes = [];
let budgetSkipped = [];
let earlierRecords = [];
/** A flaky card's earlier runs' screenshots, stashed before the next repeat run wipes e2e/artifacts. */
const stashed = new Map();
const stashedDirs = [];
const stashCurrentRun = (subdir) => {
  if (lanes.length === 0) return;
  const records = readRecords();
  earlierRecords = [...earlierRecords, ...records];
  const own = ownScreenshots(records);
  const { copies } = toReportDocument(lanes, { screenshotOf: (file, title) => own.get(`${file.split("/").pop()}\u0000${title}`) ?? null });
  const dir = join(output, subdir);
  const next = stashScreenshots(copies, dir, {
    copy: copyFileSync,
    mkdir: (d) => mkdirSync(d, { recursive: true }),
  });
  if (next.size > 0) {
    stashedDirs.push(dir);
    for (const [src, dest] of next) stashed.set(src, dest);
  }
};
if (selection.run.length > 0) {
  const selectedLabel = `the selected tests (${testCount(selection)})`;
  beginStep(selectedLabel);
  runExit = await runSuite(
    selection.run.map((s) => s.name),
    grep,
    jsonDir,
    {},
    stopEnv,
  );
  endStep(selectedLabel, suiteStartedAt);
  lanes = readLaneReports(jsonDir);
  // The lanes e2e/run.mjs did not start past the stop time (its lanes.json, written by this run).
  budgetSkipped = stopAt === null ? [] : budgetSkippedLanes(readRunLanes(suiteStartedAt));
}
// Harness 2026-12-15: a flaky card's test, alone, `each` times, no retry (its own Playwright run, so
// the repeat never reaches the selection). Last, so its screenshots are the ones e2e/artifacts keeps.
let repeatsCut = null;
if (repeated !== null) {
  // The repeat run's setup wipes e2e/artifacts and test-results: keep the selection run's screenshots.
  stashCurrentRun("first-run-screenshots");
  const repeatSpecs = [...new Set(repeated.tests.map((t) => t.spec))];
  const repeatGrep = repeatTestsGrep(repeated.tests);
  const repeatName = repeated.tests.map((t) => `${t.spec} › ${t.title}`).join("; ");
  /** One Playwright run of the flaky test, `each` times (stopped at its first failure): its exit. */
  const repeatRun = async (dir, each, label) => {
    const startedAt = Date.now();
    beginStep(label);
    const exit = await runSuite(repeatSpecs, repeatGrep, dir, {}, stopEnv, { extraArgs: repeatTestsArgs(each), invert: null });
    endStep(label, startedAt);
    lanes = [...lanes, ...readLaneReports(dir).map((l) => ({ ...l, lane: `${l.lane} (flaky test repeated)` }))];
    if (stopAt !== null) budgetSkipped = [...budgetSkipped, ...budgetSkippedLanes(readRunLanes(startedAt))];
    return exit;
  };
  // AFT-559: with a stop time, the test runs once first, timed; then only as many more times as fit
  // before the stop time (a 30-min test's 20 repeats never fit, and the run always ran out of time).
  // A failed or cut first run decides: nothing more runs.
  const timed = stopAt !== null && repeated.each > 1;
  const firstEach = timed ? 1 : repeated.each;
  const firstStartedAt = Date.now();
  let repeatExit = await repeatRun(join(jsonDir, "repeat"), firstEach, timed ? `${repeatName} once (timed)` : `${repeatName} ×${firstEach}`);
  const firstMs = Date.now() - firstStartedAt;
  let ran = firstEach;
  if (timed && repeatExit === 0 && !budgetStopped(lanes) && budgetSkipped.length === 0) {
    const more = repeatsWithinTime({ asked: repeated.each - 1, firstMs, leftMs: stopAt - Date.now() });
    if (more > 0) {
      // AFT-560: stash the timed first repeat run's records and screenshots before repeat-more wipes e2e/artifacts.
      stashCurrentRun("repeat-first-screenshots");
      repeatExit = await repeatRun(join(jsonDir, "repeat-more"), more, `${repeatName} ×${more} more`);
      ran += more;
    }
    const cut = repeatsCutNote({ name: repeatName, asked: repeated.each, ran, firstMs });
    if (cut !== null) {
      repeatsCut = { name: repeatName, asked: repeated.each, ran, firstMs };
      notes.push(cut);
      console.log(`board-e2e: ${cut}`);
    }
  }
  if (runExit === 0) runExit = repeatExit;
}
const budgetCut = stopAt !== null && (budgetStopped(lanes) || budgetSkipped.length > 0);
let doc;
try {
  doc = writeReport(lanes, output, selection, notes, runExit, checks, { budgetCut, records: earlierRecords, stashed, outsideChecksMs });
  if (repeatsCut !== null) {
    doc = { ...doc, run: { ...doc.run, repeatsCut } };
    writeFileSync(join(output, "report.json"), `${JSON.stringify(doc, null, 2)}\n`);
  }
} finally {
  // After the screenshots are copied out of the artifacts.
  cleanUp();
  // Stashed screenshots were copied under results/ (or are not needed).
  for (const dir of stashedDirs) rmSync(dir, { recursive: true, force: true });
}

// Stopped near the deadline (Playwright's globalTimeout, or a lane run.mjs did not start): the
// report it has, marked incomplete. No main check (there is no time for it, and an incomplete run
// is the harness's, not the card's).
if (budgetCut) {
  doc = markIncomplete(doc, lanes, budgetSkipped, steps);
  writeFileSync(join(output, "report.json"), `${JSON.stringify(doc, null, 2)}\n`);
  writeFileSync(join(output, "report.html"), toHtml(doc, { selected: selection.run }));
  const { summary } = doc.run;
  console.log(
    `\nboard-e2e: ${summary.passed} passed, ${summary.failed} failed, ${summary.flaky} flaky before the time budget ran out; report in ${output}`,
  );
  // Exit 2 with the report: this board keeps it as incomplete; an older one shows a test error.
  console.error(`ERROR board-e2e: ${incompleteNote(doc.run.incomplete.notRun, budgetSkipped)}`);
  process.exit(EXIT_ERROR);
}

/** Writes the report (json and html) as it stands. */
const writeDoc = (next) => {
  writeFileSync(join(output, "report.json"), `${JSON.stringify(next, null, 2)}\n`);
  writeFileSync(join(output, "report.html"), toHtml(next, { selected: selection.run }));
};
// Quarantined tests are reported apart, before the retry or the main check: their failures never
// count, so they are neither retried nor blamed (quarantine.mjs). A card run's too (2026-12-13).
if (quarantinedHere.length > 0) {
  doc = markQuarantined(doc, quarantinedHere);
  writeDoc(doc);
}
const quarantinedFailed = doc.run.summary.quarantined?.failed ?? 0;
const failedBefore = doc.run.summary.failed;

/**
 * Re-runs `tests` once on this branch (retry.mjs): their `retriedOutcomes`, or `{ why }` when the
 * retry produced nothing to judge by. Its own lanes' dir; e2e/artifacts guarded as for the first run.
 */
async function retryOnBranch(tests, limitMs) {
  const plan = rerunPlan(
    tests,
    (file) => existsSync(join(E2E_DIR, file)),
    (file) => isSerialSpec(readFileSync(join(E2E_DIR, file), "utf8")),
  );
  if (plan.specs.length === 0) return { why: "no failed test's spec is in the tree" };
  const retryDir = join(output, "playwright-retry");
  rmSync(retryDir, { recursive: true, force: true });
  guardFor(retryDir);
  // Stopped at its time limit: a child that ignored the SIGTERM may still write into e2e/artifacts
  // until the SIGKILL, so the record stays and the next run restores again first.
  let timedOut = false;
  try {
    await runSuite(plan.specs, plan.grep, retryDir, { limitMs, onTimeUp: () => (timedOut = true) });
    const lanes = readLaneReports(retryDir);
    if (lanes.length === 0) return { why: "the retry wrote no report" };
    return { outcomes: retriedOutcomes(lanes) };
  } finally {
    cleanUp({ stopped: timedOut });
  }
}

// Flaky-test policy, then the main check (scripts/board-e2e/judge.mjs): a failure that passes on
// its retry here is flaky; only one that fails twice, on a whole-suite run, is checked at main.
const judgeStartedAt = Date.now();
if (failedBefore > 0) beginStep("retry and main check");
const judged = await judgeFailures(doc, {
  retry: retryFailures,
  mainCheck,
  base: opts.base,
  sha: git(["rev-parse", "HEAD"])?.trim() || null,
  remainingMs: () => (Number.isFinite(runDeadline) && runDeadline > 0 ? runDeadline - Date.now() : null),
  rerun: retryOnBranch,
  onMain: (tests) =>
    failuresOnMain({
      root,
      base: opts.base,
      tests,
      env: workersEnv,
      remainingMs: () => (Number.isFinite(runDeadline) && runDeadline > 0 ? runDeadline - Date.now() : null),
    }),
  log: (line) => console.log(`\nboard-e2e: ${line}`),
  write: writeDoc,
});
doc = judged.doc;
if (failedBefore > 0) endStep("retry and main check", judgeStartedAt);
// The checks after the tests (the flaky retry and the main check): the board takes them out of the
// run's time when it learns a whole-suite run's duration. Stored as `mainCheckMs` (its contract
// says so): the retry's time is in it too, not the main check's alone.
if (failedBefore > 0) {
  doc = { ...doc, run: { ...doc.run, mainCheckMs: Date.now() - judgeStartedAt } };
  writeFileSync(join(output, "report.json"), `${JSON.stringify(doc, null, 2)}\n`);
}

// The nightly: each quarantined test's clean-run count, and the tests that leave the list.
if (opts.nightly && quarantine.tests.length > 0) {
  const stateFile = quarantineStateFile(opts.quarantineState);
  let state = {};
  try {
    state = JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    // No counts yet (the first night), or a torn file: every test starts at 0.
  }
  const released = nightlyRelease(quarantine.tests, state, doc.run.results, { releaseAfter: quarantine.releaseAfter });
  writeFileSync(stateFile, `${JSON.stringify(released.state, null, 2)}\n`);
  if (released.released.length > 0)
    writeFileSync(join(root, QUARANTINE_FILE), formatQuarantine(quarantine.doc, released.tests));
  const counts = released.tests.map((t) => `${t.spec} › ${t.title} ${released.state[`${t.spec} › ${t.title}`]?.clean ?? 0}/${quarantine.releaseAfter}`);
  doc = {
    ...doc,
    notes: [
      ...(doc.notes ?? []),
      ...released.notes,
      ...(counts.length > 0 ? [`Clean nightly runs in a row (released at ${quarantine.releaseAfter}): ${counts.join("; ")}.`] : []),
    ],
  };
  writeDoc(doc);
}

const { summary } = doc.run;
console.log(
  `\nboard-e2e: ${summary.passed} passed, ${summary.failed} failed, ${summary.flaky} flaky; report in ${output}`,
);
for (const n of doc.notes ?? notes) console.log(`  note: ${n}`);
if (judged.exit === EXIT_FAILED) process.exit(EXIT_FAILED);
// Every failure was flaky (passed on retry) or main's: run.mjs's failing exit is theirs, not this change's.
// So were the nightly's quarantined failures (reported apart).
if (failedBefore > 0 || quarantinedFailed > 0) process.exit(EXIT_PASSED);
// Every test passed, yet run.mjs failed: the host slept, the index failed, or a worker's teardown
// ran out of time (noted by report.mjs; Playwright fails the run for it). Not evidence either way.
if (runExit !== 0) {
  const teardown = (doc.notes ?? []).some((n) => / lane: Worker teardown timeout of \d+ms exceeded\./.test(n));
  fail(
    `e2e/run.mjs exited ${runExit ?? "by signal"} though no test failed (${teardown ? "a worker's teardown timed out, see the report's notes" : "see its output above"})`,
  );
}
process.exit(EXIT_PASSED);
