// node scripts/board-e2e.mjs --output <dir> [--base <ref>] [--max <n>] [--no-build] [--dry-run]
//
// Aftermath's own suite for Aftermath's board: the "E2E command" of the aftermath project, run by
// the Test (e2e) column in a card's worktree. It
// 1. picks the e2e specs the card's change can affect: the worktree (committed or not, untracked
//    files too) against its merge-base with `--base` (default `main`), mapped to specs by
//    scripts/board-e2e/select.mjs. Nothing maps: a smoke set. Never the whole suite;
// 2. installs the dependencies when the worktree has none, builds (`npx vp run -r build`), and runs
//    `AFTERMATH_E2E_TARGET=dev node e2e/run.mjs --all <specs…>` with every lane also writing
//    Playwright's JSON report (`AFTERMATH_E2E_JSON_DIR`, e2e/playwright.config.ts). `@perf` tests
//    are left out (they need a quiet machine);
// 3. writes `<output>/report.json` (the board's `report-1` shape, scripts/board-e2e/report.mjs),
//    `<output>/report.html`, and the failure screenshots under `<output>/results/`;
// 4. puts e2e/artifacts back as they were before the run (the run rewrites them): the committed
//    ones, or, when the card had changed them, a copy taken first. Also when the board stops the
//    run (timeout, Stop, a move out of Test: SIGTERM), and, should even that not happen (SIGKILL),
//    at the start of the next run (a marker in e2e/.board-e2e/ says a run never finished).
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
  cpSync,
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
import { RESULTS_DIR, toHtml, toReportDocument } from "./board-e2e/report.mjs";
import { isRelevantPath, MAX_SPECS, selectionNotes, selectSpecs } from "./board-e2e/select.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const E2E_DIR = join(root, "e2e");
const ARTIFACTS = "e2e/artifacts";
const ARTIFACTS_DIR = join(root, ARTIFACTS);
/** Git-ignored: the unfinished-run marker and the pre-run copy of dirty artifacts. */
const GUARD_DIR = join(E2E_DIR, ".board-e2e");
const MARKER = join(GUARD_DIR, "running.json");
const SNAPSHOT = join(GUARD_DIR, "artifacts");
const PERF_GREP_INVERT = "@perf(?![\\w-])";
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
  const opts = { output: null, base: "main", max: MAX_SPECS, build: true, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--output") opts.output = argv[++i] ?? null;
    else if (a === "--base") opts.base = argv[++i] ?? opts.base;
    else if (a === "--max") opts.max = Number.parseInt(argv[++i] ?? "", 10);
    else if (a === "--no-build") opts.build = false;
    else if (a === "--dry-run") opts.dryRun = true;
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

/**
 * Puts e2e/artifacts back from the marker's record: the pre-run copy, else the committed tree.
 * False when the restore failed (e.g. an index.lock held by another git process): the caller then
 * keeps the marker, so the next run repairs it.
 */
function restoreArtifacts() {
  let snapshot = false;
  try {
    snapshot = JSON.parse(readFileSync(MARKER, "utf8")).snapshot === true;
  } catch {
    // No readable marker: the committed tree.
  }
  try {
    if (snapshot && existsSync(SNAPSHOT)) {
      rmSync(ARTIFACTS_DIR, { recursive: true, force: true });
      cpSync(SNAPSHOT, ARTIFACTS_DIR, { recursive: true });
      return true;
    }
    return git(["checkout", "--", ARTIFACTS]) !== null && git(["clean", "-fdq", ARTIFACTS]) !== null;
  } catch {
    return false;
  }
}

/** A run that never finished (killed outright) left its marker: undo what it did first. */
function recoverUnfinishedRun() {
  if (!existsSync(MARKER)) return;
  console.log("board-e2e: an earlier run never finished; restoring e2e/artifacts as they were before it");
  if (!restoreArtifacts()) fail("could not restore e2e/artifacts from an earlier unfinished run; the marker in e2e/.board-e2e is kept");
  rmSync(GUARD_DIR, { recursive: true, force: true });
}

/** Before the run: a copy of the artifacts when the card changed them, and the marker. */
function guardArtifacts() {
  mkdirSync(GUARD_DIR, { recursive: true });
  const dirty = (git(["status", "--porcelain", "--", ARTIFACTS]) ?? "").trim() !== "";
  if (dirty) cpSync(ARTIFACTS_DIR, SNAPSHOT, { recursive: true });
  writeFileSync(MARKER, `${JSON.stringify({ pid: process.pid, snapshot: dirty })}\n`);
  if (dirty) console.log("board-e2e: e2e/artifacts has uncommitted changes; they are kept and put back after the run");
}

/** After the run: the artifacts as they were, and no marker (kept when the restore failed). */
function releaseArtifacts() {
  if (!restoreArtifacts()) {
    console.error("ERROR board-e2e: could not restore e2e/artifacts; the marker in e2e/.board-e2e is kept so the next run repairs it");
    return;
  }
  rmSync(GUARD_DIR, { recursive: true, force: true });
}

// ---------------------------------------------------------------- selection

/**
 * The worktree's changes against its merge-base with `base` (or `origin/<base>`). Only paths the
 * selection can use are read (or diffed); the rest are passed by name and ignored there.
 */
function changedFiles(base) {
  const mergeBase = (git(["merge-base", "HEAD", base]) ?? git(["merge-base", "HEAD", `origin/${base}`]))?.trim();
  if (mergeBase === undefined || mergeBase === "") return { mergeBase: null, changed: [] };
  const tracked = (git(["diff", "--name-only", mergeBase]) ?? "").split("\n");
  const untracked = (git(["ls-files", "--others", "--exclude-standard"]) ?? "").split("\n");
  const paths = [...new Set([...tracked, ...untracked].map((p) => p.trim()).filter((p) => p !== ""))];
  const changed = paths.map((path) => {
    if (!isRelevantPath(path)) return { path, source: null, patch: null };
    const abs = join(root, path);
    // Not a regular file (deleted, a submodule's dir): known by its diff only.
    const source = statSync(abs, { throwIfNoEntry: false })?.isFile() === true ? readFileSync(abs, "utf8") : null;
    const patch = path.endsWith(".css") || source === null ? (git(["diff", mergeBase, "--", path]) ?? "") : null;
    return { path, source, patch };
  });
  return { mergeBase, changed };
}

const specFiles = () =>
  readdirSync(E2E_DIR)
    .filter((f) => f.endsWith(".spec.ts"))
    .sort()
    .map((name) => ({ name, source: readFileSync(join(E2E_DIR, name), "utf8") }));

// ---------------------------------------------------------------- run

/**
 * Runs a command with the output streamed (the board keeps its tail); its exit status, null when
 * it could not start or died by a signal. Asynchronous, so a SIGTERM to this process is handled
 * while it runs.
 */
function run(command, args, env = {}) {
  console.log(`\n$ ${[command, ...args].join(" ")}`);
  return new Promise((done) => {
    const child = spawn(command, args, { cwd: root, stdio: "inherit", env: { ...process.env, ...env } });
    const closed = new Promise((settle) => child.on("close", settle));
    current = closed;
    child.on("error", () => done(null));
    child.on("close", (code) => done(code));
    void closed.then(() => {
      if (current === closed) current = null;
    });
  });
}

/** The running child's close, while one runs: a stop waits for it before restoring the artifacts. */
let current = null;
/** How long a stop waits for the child's own teardown (inside the board's kill grace). */
const STOP_WAIT_MS = 5_000;

function readLaneReports(dir) {
  if (!existsSync(dir)) return [];
  const lanes = [];
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
    try {
      lanes.push({ lane: f.slice(0, -".json".length), report: JSON.parse(readFileSync(join(dir, f), "utf8")) });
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
function ownScreenshots() {
  const dir = join(E2E_DIR, "test-results");
  const shots = new Map();
  if (!existsSync(dir)) return shots;
  for (const f of readdirSync(dir).filter((n) => n.endsWith("-records.jsonl"))) {
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
      try {
        const r = JSON.parse(line);
        const last = Array.isArray(r.screenshots) ? r.screenshots.at(-1) : undefined;
        if (typeof r.test === "string" && typeof r.orderFile === "string" && typeof last === "string") {
          shots.set(`${r.orderFile}\u0000${r.test}`, join(E2E_DIR, last));
        }
      } catch {
        // A torn line is not a record.
      }
    }
  }
  return shots;
}

/** Translates the lanes' reports, copies the screenshots and writes report.json and report.html. */
function writeReport(jsonDir, output, selection, notes, runExit) {
  const lanes = readLaneReports(jsonDir);
  if (lanes.length === 0) fail(`e2e/run.mjs wrote no Playwright report (exit ${runExit ?? "signal"})`);
  const own = ownScreenshots();
  const translated = toReportDocument(lanes, {
    skipped: selection.skipped,
    notes,
    screenshotOf: (file, title) => own.get(`${file.split("/").pop()}\u0000${title}`) ?? null,
  });
  // Screenshots the board can keep: copied under results/; one that cannot be copied is left out.
  for (const c of translated.copies) {
    try {
      copyFileSync(c.from, join(output, RESULTS_DIR, c.to));
    } catch {
      for (const r of translated.doc.run.results) {
        for (const a of r.attempts) if (a.artifacts?.[0]?.path === c.to) delete a.artifacts;
      }
    }
  }
  writeFileSync(join(output, "report.json"), `${JSON.stringify(translated.doc, null, 2)}\n`);
  writeFileSync(join(output, "report.html"), toHtml(translated.doc, { selected: selection.run }));
  return translated.doc;
}

const opts = parseArgs(process.argv.slice(2));
const { mergeBase, changed } = changedFiles(opts.base);
const selection = selectSpecs({
  changed,
  specs: specFiles(),
  captureBrowserInstalled: existsSync(join(E2E_DIR, ".browsers")),
  max: opts.max,
});
const notes = selectionNotes(selection);
if (mergeBase === null) notes.unshift(`No merge-base with ${opts.base}: the change is unknown.`);

console.log(`board-e2e: ${changed.length} changed file(s) since ${mergeBase?.slice(0, 10) ?? "(no merge-base)"}`);
for (const s of selection.run) console.log(`  run   ${s.name}  (${s.why.join("; ")})`);
for (const s of selection.skipped) console.log(`  skip  ${s.name}  (${s.reason})`);
for (const s of selection.dropped) console.log(`  cap   ${s.name}  (${s.why.join("; ")})`);
if (selection.generic.length > 0) console.log(`  too common to select by: ${selection.generic.join(", ")}`);

if (opts.dryRun) {
  console.log(JSON.stringify({ mergeBase, changed: changed.map((c) => c.path), ...selection, notes }, null, 2));
  process.exit(EXIT_PASSED);
}
if (selection.run.length === 0) fail("no spec to run (not even the smoke set)");

const output = resolve(process.cwd(), opts.output);
const jsonDir = join(output, "playwright");
rmSync(jsonDir, { recursive: true, force: true });
mkdirSync(join(output, RESULTS_DIR), { recursive: true });

recoverUnfinishedRun();
guardArtifacts();
cleanUp = () => {
  cleanUp = () => {};
  releaseArtifacts();
  rmSync(jsonDir, { recursive: true, force: true });
};
// The board stops a run with SIGTERM to its process group (then SIGKILL after a grace period).
for (const [signal, code] of Object.entries(SIGNAL_EXIT)) {
  process.on(signal, () => {
    console.error(`board-e2e: ${signal}; waiting for the suite to stop, then restoring e2e/artifacts`);
    // The same signal reached run.mjs, Playwright and Electron (one process group): their teardown
    // may still write into e2e/artifacts, so restore only once the child closed (or the wait ran out).
    const wait = current === null ? Promise.resolve() : Promise.race([current, new Promise((r) => setTimeout(r, STOP_WAIT_MS))]);
    void wait.then(() => {
      cleanUp();
      process.exit(code);
    });
  });
}

// A fresh card worktree has no node_modules.
if (!existsSync(join(root, "node_modules", ".bin", "playwright"))) {
  if ((await run("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"])) !== 0) fail("pnpm install failed");
}
if (opts.build && (await run("npx", ["vp", "run", "-r", "build"])) !== 0) fail("the build failed (npx vp run -r build)");

const runExit = await run(
  process.execPath,
  [join(E2E_DIR, "run.mjs"), "--all", ...selection.run.map((s) => s.name), "--grep-invert", PERF_GREP_INVERT],
  { AFTERMATH_E2E_TARGET: "dev", AFTERMATH_E2E_JSON_DIR: jsonDir },
);
let doc;
try {
  doc = writeReport(jsonDir, output, selection, notes, runExit);
} finally {
  // After the screenshots are copied out of the artifacts.
  cleanUp();
}

const { summary } = doc.run;
console.log(`\nboard-e2e: ${summary.passed} passed, ${summary.failed} failed, ${summary.flaky} flaky; report in ${output}`);
for (const n of notes) console.log(`  note: ${n}`);
if (summary.failed > 0) process.exit(EXIT_FAILED);
// Every test passed, yet run.mjs failed: the host slept, or the index failed. Not evidence.
if (runExit !== 0) fail(`e2e/run.mjs exited ${runExit ?? "by signal"} though no test failed (see its output above)`);
process.exit(EXIT_PASSED);
